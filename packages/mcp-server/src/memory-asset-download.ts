import type { IncomingMessage, ServerResponse } from "node:http";
import type { AttachmentStore } from "@cardigan/domain";
import { ToolError } from "./errors.js";
import type { MemoryToolHost } from "./tools/memory.js";
import type { ToolContext } from "./tools/types.js";

/** `MA-<n>`: a memory asset id, accepted where an attachment id is. */
export const MEMORY_ASSET_ID = /^MA-[1-9]\d{0,15}$/u;

/**
 * C-880: memory reference images through the attachment download channel.
 * The existing helper (`download-attachment.mjs <endpoint> <id> <file>`)
 * sends `?attachment_id=MA-n`; the response is the same plain byte response
 * it already verifies (Content-Length, X-Attachment-Id, X-Attachment-Sha256),
 * so old helpers work unchanged. Access: the caller's token must hold
 * `get_memory`, and the asset must belong to the token's project. Bytes come
 * from the content-addressed attachment store, checked against the digest.
 */
export async function serveMemoryAssetDownload(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  id: string,
  memory: MemoryToolHost | undefined,
  attachments: Pick<AttachmentStore, "get">,
  context: Pick<ToolContext, "identity" | "revalidateToken">,
  allowedHosts: readonly string[],
) {
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
  try {
    // Same Host fence as attachment downloads (no cookie auth, no CORS).
    if (
      !allowedHosts.includes(req.headers.host ?? "") ||
      (req.headers.origin !== undefined && req.headers.origin !== url.origin)
    ) {
      res.writeHead(403).end();
      return;
    }
    if ([...url.searchParams.keys()].some((k) => k !== "attachment_id"))
      throw ToolError.validation("Provide only one attachment_id");
    if (!memory) throw ToolError.notFound("Attachment not found");
    if (!context.identity.actor.allowed_tools.includes("get_memory"))
      throw ToolError.forbiddenTool("get_memory");
    try {
      context.revalidateToken?.();
    } catch {
      throw new ToolError("unauthorized", "Token is no longer valid");
    }
    const asset = memory.asset(context.identity.actor.project_id, id);
    if (!asset) throw ToolError.notFound("Attachment not found");
    const content = await attachments.get(asset.sha256);
    if (!content || content.byteLength !== asset.size)
      throw ToolError.notFound("Attachment not found");
    res.writeHead(200, {
      "Content-Type": "application/octet-stream",
      "Content-Disposition": `attachment; filename="${asset.id}.bin"`,
      "Content-Length": content.byteLength,
      "X-Attachment-Id": asset.id,
      "X-Attachment-Sha256": asset.sha256,
    });
    res.end(Buffer.from(content));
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
