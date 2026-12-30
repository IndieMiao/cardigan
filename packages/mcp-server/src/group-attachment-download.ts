import type { IncomingMessage, ServerResponse } from "node:http";
import { splitQualifiedInput } from "@cardigan/domain";
import { sendArtifact } from "./artifact-files.js";
import { sendFileRange } from "./attachment-stream.js";
import { openAttachmentFile } from "./attachments.js";
import { ToolError } from "./errors.js";
import { auditGroupRead, groupAttachment } from "./tools/group-read.js";
import type { ToolContext } from "./tools/types.js";

/**
 * C-1106: `?attachment_id=FNKA-attachment-3` from a standing PM whose
 * project is grouped with FNKA. A full number of another project's code
 * comes here instead of the own-project download; anything else stays on
 * `serveAttachmentDownload`.
 */
export function isGroupAttachmentRequest(
  id: string | undefined,
  ownCode: string | null | undefined,
): boolean {
  const split = id === undefined ? undefined : splitQualifiedInput(id);
  if (!split) return false;
  return split.id.startsWith("attachment-") && split.code !== ownCode;
}

/**
 * Bytes of a same-group attachment, authorized exactly like
 * `get_group_card` shows it (group, PM Office/Ops, non-sensitive card,
 * visible source) before any file IO and again right before sending, with
 * one `cross_card_read` audit row. No signed off-site URL is offered: the
 * helper falls back to these bytes and checks them against the SHA-256.
 */
export async function serveGroupAttachmentDownload(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  context: ToolContext,
  allowedHosts: readonly string[],
  dataDir?: string,
) {
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
  try {
    if (
      !allowedHosts.includes(req.headers.host ?? "") ||
      (req.headers.origin !== undefined && req.headers.origin !== url.origin)
    ) {
      res.writeHead(403).end();
      return;
    }
    const ids = url.searchParams.getAll("attachment_id");
    if (
      ids.length !== 1 ||
      !ids[0] ||
      [...url.searchParams.keys()].some((key) => key !== "attachment_id")
    )
      throw ToolError.validation("Provide only one attachment_id");
    const requested = ids[0];
    const resolve = () =>
      context.store.uow.read((tx) => groupAttachment(tx, context, requested));
    const first = resolve();
    const a = first.attachment;
    const current = () => {
      const again = resolve();
      if (
        again.attachment.sha256 !== a.sha256 ||
        again.attachment.size !== a.size ||
        again.attachment.card_id !== a.card_id
      )
        throw ToolError.notFound("Attachment not found");
      auditGroupRead(
        context,
        "get_group_card",
        {
          projects: [first.peer.id],
          card_id: `${first.peer.code}-${a.card_id}`,
          attachment_id: first.qualified,
        },
        (tx) => {
          groupAttachment(tx, context, requested);
        },
      );
    };
    const source = { "X-Source-Card-Id": `${first.peer.code}-${a.card_id}` };
    if (a.streamed_artifact) {
      res.setHeader("X-Source-Card-Id", source["X-Source-Card-Id"]);
      await sendArtifact(
        dataDir,
        { ...a, id: first.qualified as typeof a.id },
        res,
        false,
        current,
      );
      return;
    }
    const file = await openAttachmentFile(
      dataDir ?? process.env.CARDIGAN_DATA_DIR ?? ".data",
      a.sha256,
      a.size,
    );
    if (!file) throw ToolError.notFound("Attachment not found");
    try {
      current();
    } catch (error) {
      await file.close();
      throw error;
    }
    await sendFileRange(req, res, file, a.size, {
      "Content-Type": "application/octet-stream",
      "Content-Disposition": `attachment; filename="${first.qualified.replace(/[^A-Za-z0-9._-]/gu, "_")}.bin"`,
      "X-Attachment-Id": first.qualified,
      "X-Attachment-Sha256": a.sha256,
      "X-Attachment-Size": a.size,
      "X-Artifact-Size": a.size,
      ...source,
    });
  } catch (error) {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    const safe =
      error instanceof ToolError
        ? error
        : ToolError.validation("Attachment download failed");
    const status =
      safe.code === "unauthorized"
        ? 401
        : safe.code === "forbidden_tool"
          ? 403
          : safe.code === "not_found"
            ? 404
            : 400;
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: safe.toDomainError() }));
  }
}
