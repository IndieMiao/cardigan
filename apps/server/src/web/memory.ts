import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  activeOwner,
  type Clock,
  diffMemoryRevisions,
  employeeInProject,
  MEMORY_ASSET_MAX_BYTES,
  MEMORY_ENTRY_STATUSES,
  MEMORY_SCOPES,
  type MemoryEntryStatus,
  MemoryError,
  type MemoryPrincipal,
  type MemoryRevision,
  type MemoryScope,
  type MemorySpace,
  validateMemoryAssetInput,
} from "@cardigan/domain";
import { fileAttachmentStore } from "@cardigan/mcp-server";
import {
  addMemoryAsset,
  decideMemory,
  editMemoryEntry,
  getMemory,
  getMemoryAsset,
  listMemory,
  listMemoryEvents,
  listMemoryOwnerDelegations,
  listMemoryOwnerQueue,
  listMemoryProposals,
  memoryVersion,
  projectMemoryConflicts,
  projectMemorySpace,
  retireMemoryEntry,
  rollbackMemoryEntry,
  type Store,
  setMemoryEntryOwnerConfirm,
  setMemoryOwnerDelegation,
  type WebSession,
} from "@cardigan/store";
import {
  HttpRejection,
  methodNotAllowed,
  readJsonBody,
  sendJson,
} from "./http.js";

/**
 * C-880: `/api/projects/<p>/memory…`, the Workbench memory page's API. A
 * signed-in human reads everything of the project layer; only the active
 * owner writes, and the owner's writes take effect at once (an edit stales
 * the entry's open proposals). Any `Authorization` header — an Agent's MCP
 * Token — is refused with 403 before anything is read: Agents use the MCP
 * memory tools instead.
 *
 * GET    /memory?status=active|pending|retired|all   list (+ event `version`)
 * GET    /memory/confirmations                       owner queue (Needs You)
 * GET    /memory/proposals                           open + recently stale, with
 *                                                     the entry's images (C-885)
 * GET    /memory/events?since=<seq>                  memory event log
 * GET    /memory/entries/<key>                       detail with all revisions
 * GET    /memory/entries/<key>/diff?from=N&to=M      compare two revisions
 * PUT    /memory/entries/<key>                       create or edit; optional
 *        `base_revision` (number, null = new) refuses a changed entry (C-885)
 * POST   /memory/entries/<key>/retire | /restore     作废（带原因）/ 恢复
 * POST   /memory/entries/<key>/rollback              {target_revision_id}
 * POST   /memory/entries/<key>/owner-confirm         {owner_confirm}
 * POST   /memory/entries/<key>/assets                upload (optionally replace)
 *
 * Keys may contain `/` (`art/palette`); clients URL-encode it (`art%2Fpalette`).
 * POST   /memory/proposals/<revision_id>/decision    {verdict: confirm|reject}
 * GET    /memory/assets/<asset_id>                   image bytes
 * GET    /memory/delegations                         key groups whose owner
 *        confirmation is delegated to PM Office (C-882)
 * PUT    /memory/delegations/<group>                 {delegated} (owner only)
 *
 * C-882: list items carry `usage` (get_memory reads and injections).
 *
 * C-883 (M3): the list and every `/memory/entries/<key>…` route take
 * `?layer=project|role|global|employee&ref=<role id|employee id>` (default:
 * the project layer). Role and global entries are shared by every project;
 * employee notes belong to this project. The owner writes every layer.
 * GET    /memory/layers                              every layer's entries,
 *        the project's employees and the layer conflicts (role preview)
 */
interface Context {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly url: URL;
  readonly store: Store;
  readonly clock: Clock;
  readonly dataDir: string;
  readonly authorize: () => WebSession;
}

const STATUS: Record<string, number> = {
  unauthorized: 403,
  not_found: 404,
  validation_failed: 400,
  idempotency_conflict: 409,
  illegal_transition: 409,
  stale_target: 409,
  invariant_violation: 409,
};

/** base64 of the largest image plus JSON framing. */
const MAX_UPLOAD_BODY = Math.ceil(MEMORY_ASSET_MAX_BYTES / 3) * 4 + 64 * 1024;

/**
 * The active administrator behind this session as the memory principal;
 * C-987: it names the member, so revisions record `human:M-n`.
 */
function owner(c: Context): MemoryPrincipal {
  const member = c.authorize().member_id;
  if (
    !member ||
    activeOwner(c.store.uow.read((tx) => tx.members.list()))?.id !== member
  )
    throw new HttpRejection(403, "unauthorized", "需要有效的人成员身份");
  return { kind: "owner", member_id: member };
}

function only(body: Record<string, unknown>, allowed: readonly string[]) {
  if (Object.keys(body).some((k) => !allowed.includes(k)))
    throw new HttpRejection(400, "validation_failed", "无效参数");
}

const decode = (part: string) => {
  try {
    return decodeURIComponent(part);
  } catch {
    throw new HttpRejection(400, "validation_failed", "无效路径");
  }
};

function statuses(value: string | null): readonly MemoryEntryStatus[] {
  if (value === null) return ["active"];
  if (value === "all") return MEMORY_ENTRY_STATUSES;
  if ((MEMORY_ENTRY_STATUSES as readonly string[]).includes(value))
    return [value as MemoryEntryStatus];
  throw new HttpRejection(400, "validation_failed", "无效的 status");
}

const ROLE_REF = /^[a-z0-9][a-z0-9_.-]{0,63}$/u;
const EMPLOYEE_REF = /^E-[1-9]\d*$/u;

/** C-883: the layer a request addresses (`layer`, `ref`); the project's by default. */
function spaceOf(url: URL, project: string): MemorySpace {
  const layer = url.searchParams.get("layer") ?? "project";
  if (!(MEMORY_SCOPES as readonly string[]).includes(layer))
    throw new HttpRejection(400, "validation_failed", "无效的 layer");
  const scope = layer as MemoryScope;
  const ref = url.searchParams.get("ref") ?? "";
  if (scope === "project") return projectMemorySpace(project);
  if (scope === "global") return { scope, scope_ref: "" };
  if (!(scope === "role" ? ROLE_REF : EMPLOYEE_REF).test(ref))
    throw new HttpRejection(
      400,
      "validation_failed",
      scope === "role" ? "须指定角色（ref）" : "须指定员工（ref）",
    );
  return { scope, scope_ref: ref };
}

function revisionNumber(value: string | null, label: string): number {
  const n = Number(value);
  if (value === null || !Number.isSafeInteger(n) || n < 1)
    throw new HttpRejection(400, "validation_failed", `${label} 须为版本号`);
  return n;
}

/**
 * Three plain lines for each proposal waiting for the owner, with the old
 * and new image lists side by side when images are involved.
 */
export function memoryConfirmations(store: Store, project: string) {
  return listMemoryOwnerQueue(store, project).map((item) => ({
    revision_id: item.revision.id,
    key: item.entry.key,
    title: item.revision.title,
    revision: item.revision.number,
    current_revision: item.current?.number ?? null,
    lines: item.revision.owner_summary ?? [],
    change: item.revision.change,
    assets_before: item.current?.assets ?? [],
    assets_after: item.revision.assets,
    author: item.revision.author,
    created_at: item.revision.created_at,
  }));
}

/** C-885: stale proposals stay in the 待处理 view this long. */
export const MEMORY_STALE_SHOWN_DAYS = 14;

const EDIT_FIELDS = [
  "kind",
  "owner_confirm",
  "title",
  "summary",
  "body",
  "assets",
  "applies_to",
  "load",
  "sources",
  "review_after",
  "reason",
  "base_revision",
];

export async function serveMemory(c: Context, project: string, rest: string) {
  if (c.req.headers.authorization !== undefined)
    throw new HttpRejection(403, "unauthorized", "仅限人类登录会话");
  c.authorize();
  const now = c.clock.now();
  try {
    const space = spaceOf(c.url, project);
    const inSpace = { space };
    if (rest === "") {
      if (c.req.method !== "GET") methodNotAllowed(["GET"]);
      return sendJson(c.res, 200, {
        entries: listMemory(
          c.store,
          project,
          { statuses: statuses(c.url.searchParams.get("status")) },
          space,
        ),
        version: memoryVersion(c.store, project),
      });
    }
    if (rest === "/layers") {
      if (c.req.method !== "GET") methodNotAllowed(["GET"]);
      return sendJson(c.res, 200, memoryLayers(c, project));
    }
    if (rest === "/proposals") {
      if (c.req.method !== "GET") methodNotAllowed(["GET"]);
      const since = new Date(
        Date.parse(now) - MEMORY_STALE_SHOWN_DAYS * 86_400_000,
      ).toISOString();
      const assets = new Map<string, unknown>();
      return sendJson(c.res, 200, {
        // Each with its entry's images, for the old/new comparison.
        proposals: listMemoryProposals(c.store, project, since).map((item) => {
          if (!assets.has(item.entry.id))
            assets.set(
              item.entry.id,
              getMemory(c.store, project, item.entry.id)?.assets ?? [],
            );
          return { ...item, assets: assets.get(item.entry.id) };
        }),
      });
    }
    if (rest === "/confirmations") {
      if (c.req.method !== "GET") methodNotAllowed(["GET"]);
      return sendJson(c.res, 200, {
        confirmations: memoryConfirmations(c.store, project),
      });
    }
    if (rest === "/events") {
      if (c.req.method !== "GET") methodNotAllowed(["GET"]);
      const since = Number(c.url.searchParams.get("since") ?? "0");
      if (!Number.isSafeInteger(since) || since < 0)
        throw new HttpRejection(400, "validation_failed", "无效的 since");
      return sendJson(c.res, 200, {
        events: listMemoryEvents(c.store, project, since),
      });
    }
    if (rest === "/delegations") {
      if (c.req.method !== "GET") methodNotAllowed(["GET"]);
      return sendJson(c.res, 200, {
        groups: listMemoryOwnerDelegations(c.store, project),
      });
    }
    const delegation = /^\/delegations\/([^/]+)$/.exec(rest);
    if (delegation) {
      if (c.req.method !== "PUT") methodNotAllowed(["PUT"]);
      const body = await readJsonBody(c.req);
      only(body, ["delegated"]);
      const principal = owner(c);
      return sendJson(
        c.res,
        200,
        setMemoryOwnerDelegation(
          c.store,
          project,
          principal,
          decode(delegation[1] ?? ""),
          body.delegated,
          now,
        ),
      );
    }
    const asset = /^\/assets\/([^/]+)$/.exec(rest);
    if (asset) {
      if (c.req.method !== "GET") methodNotAllowed(["GET"]);
      return await serveAsset(c, project, decode(asset[1] ?? ""));
    }
    const decision = /^\/proposals\/([^/]+)\/decision$/.exec(rest);
    if (decision) {
      if (c.req.method !== "POST") methodNotAllowed(["POST"]);
      const body = await readJsonBody(c.req);
      only(body, ["verdict", "note"]);
      const principal = owner(c);
      if (body.verdict !== "confirm" && body.verdict !== "reject")
        throw new HttpRejection(
          400,
          "validation_failed",
          "verdict 只能是 confirm 或 reject",
        );
      return sendJson(
        c.res,
        200,
        decideMemory(
          c.store,
          project,
          principal,
          {
            revision_id: decode(decision[1] ?? ""),
            verdict: body.verdict,
            note: body.note,
          },
          now,
        ),
      );
    }
    const entry = /^\/entries\/([^/]+)(\/[a-z-]+)?$/.exec(rest);
    if (!entry) throw new HttpRejection(404, "not_found", "not found");
    const key = decode(entry[1] ?? "");
    const action = entry[2] ?? "";
    if (action === "") {
      if (c.req.method === "GET") {
        const detail = getMemory(c.store, project, key, space);
        if (!detail) throw new HttpRejection(404, "not_found", "没有这条记忆");
        return sendJson(c.res, 200, detail);
      }
      if (c.req.method !== "PUT") methodNotAllowed(["GET", "PUT"]);
      const body = await readJsonBody(c.req);
      only(body, EDIT_FIELDS);
      const principal = owner(c);
      const { base_revision: base, ...input } = body;
      if (
        base !== undefined &&
        base !== null &&
        !(Number.isSafeInteger(base) && (base as number) >= 1)
      )
        throw new HttpRejection(
          400,
          "validation_failed",
          "base_revision 须为版本号或 null",
        );
      return sendJson(
        c.res,
        200,
        editMemoryEntry(
          c.store,
          project,
          principal,
          { ...input, key },
          now,
          base === undefined
            ? inSpace
            : { ...inSpace, expected_revision: base as number | null },
        ),
      );
    }
    if (action === "/diff") {
      if (c.req.method !== "GET") methodNotAllowed(["GET"]);
      const detail = getMemory(c.store, project, key, space);
      if (!detail) throw new HttpRejection(404, "not_found", "没有这条记忆");
      const find = (n: number) => {
        const r = detail.revisions.find((x) => x.number === n);
        if (!r) throw new HttpRejection(404, "not_found", `没有 r${n}`);
        return r;
      };
      const from = find(revisionNumber(c.url.searchParams.get("from"), "from"));
      const to = find(revisionNumber(c.url.searchParams.get("to"), "to"));
      return sendJson(c.res, 200, diffMemoryRevisions(from, to));
    }
    if (c.req.method !== "POST") methodNotAllowed(["POST"]);
    if (action === "/assets") return await upload(c, project, key, now, space);
    const body = await readJsonBody(c.req);
    if (action === "/retire" || action === "/restore") {
      only(body, action === "/retire" ? ["reason"] : []);
      const principal = owner(c);
      return sendJson(
        c.res,
        200,
        retireMemoryEntry(
          c.store,
          project,
          principal,
          key,
          action === "/retire",
          body.reason,
          now,
          inSpace,
        ),
      );
    }
    if (action === "/rollback") {
      only(body, ["target_revision_id", "reason"]);
      const principal = owner(c);
      if (typeof body.target_revision_id !== "string")
        throw new HttpRejection(
          400,
          "validation_failed",
          "须指定要回退到的版本",
        );
      return sendJson(
        c.res,
        200,
        rollbackMemoryEntry(
          c.store,
          project,
          principal,
          key,
          { target_revision_id: body.target_revision_id, reason: body.reason },
          now,
          inSpace,
        ),
      );
    }
    if (action === "/owner-confirm") {
      only(body, ["owner_confirm"]);
      const principal = owner(c);
      if (typeof body.owner_confirm !== "boolean")
        throw new HttpRejection(
          400,
          "validation_failed",
          "owner_confirm 必须是布尔值",
        );
      return sendJson(
        c.res,
        200,
        setMemoryEntryOwnerConfirm(
          c.store,
          project,
          principal,
          key,
          body.owner_confirm,
          now,
          inSpace,
        ),
      );
    }
    throw new HttpRejection(404, "not_found", "not found");
  } catch (error) {
    if (error instanceof MemoryError)
      throw new HttpRejection(
        STATUS[error.code] ?? 409,
        error.code,
        error.message,
      );
    throw error;
  }
}

/**
 * Upload an image to an entry: `{filename, mime, file: base64}`. With
 * `replace_asset_id` the current revision's image is swapped for the new
 * one in a new revision (caption and polarity carry over unless given);
 * the old revision keeps the old image.
 */
async function upload(
  c: Context,
  project: string,
  key: string,
  now: string,
  space: MemorySpace,
) {
  const body = await readJsonBody(c.req, MAX_UPLOAD_BODY, "参考图最大 10 MiB");
  only(body, [
    "filename",
    "mime",
    "file",
    "replace_asset_id",
    "caption",
    "polarity",
    "reason",
  ]);
  const principal = owner(c);
  if (typeof body.file !== "string")
    throw new HttpRejection(400, "validation_failed", "file 须为 base64");
  const content = Buffer.from(body.file, "base64");
  if (content.toString("base64") !== body.file)
    throw new HttpRejection(400, "validation_failed", "file 须为规范的 base64");
  const parsed = validateMemoryAssetInput({
    sha256: createHash("sha256").update(content).digest("hex"),
    size: content.byteLength,
    mime: body.mime,
    filename: body.filename,
  });
  if (!parsed.ok)
    throw new HttpRejection(400, "validation_failed", parsed.error.message);
  if (!sniffImage(content, parsed.value.mime))
    throw new HttpRejection(400, "validation_failed", "文件内容与图片类型不符");
  const detail = getMemory(c.store, project, key, space);
  if (!detail) throw new HttpRejection(404, "not_found", "没有这条记忆");
  const replace = body.replace_asset_id;
  if (
    replace === undefined &&
    (body.caption !== undefined || body.polarity !== undefined)
  )
    throw new HttpRejection(
      400,
      "validation_failed",
      "说明和正反例标记在编辑记忆时随参考图列表一起写",
    );
  const current: MemoryRevision | null = detail.current;
  if (
    replace !== undefined &&
    (typeof replace !== "string" ||
      !current?.assets.some((a) => a.asset_id === replace))
  )
    throw new HttpRejection(
      400,
      "validation_failed",
      "要替换的参考图不在当前版本里",
    );
  await fileAttachmentStore(c.dataDir, MEMORY_ASSET_MAX_BYTES).put(
    parsed.value.sha256,
    content,
  );
  const asset = addMemoryAsset(
    c.store,
    project,
    principal,
    key,
    parsed.value,
    now,
    {
      space,
    },
  );
  if (typeof replace !== "string" || !current)
    return sendJson(c.res, 200, { asset, revision: null });
  const edited = editMemoryEntry(
    c.store,
    project,
    principal,
    {
      key,
      assets: current.assets.map((ref) =>
        ref.asset_id === replace
          ? {
              asset_id: asset.id,
              caption: body.caption ?? ref.caption,
              polarity: body.polarity ?? ref.polarity,
            }
          : ref,
      ),
      reason: body.reason ?? `替换参考图 ${replace}`,
    },
    now,
    { space },
  );
  return sendJson(c.res, 200, { asset, revision: edited.revision });
}

/**
 * C-883: everything the role preview merges, in one read: the project, every
 * role's layer, the global layer, every employee note of this project, the
 * project's active employees (name and role) and the current conflicts.
 */
function memoryLayers(c: Context, project: string) {
  const all = (scope: MemoryScope) =>
    listMemory(c.store, project, {}, { scope, scope_ref: null });
  const employees = c.store.uow.read((tx) =>
    tx.employees
      .list()
      .filter((e) => e.status === "active" && employeeInProject(e, project))
      .map((e) => ({ id: e.id, name: e.name, role_id: e.role_id })),
  );
  return {
    project: listMemory(c.store, project),
    role: all("role"),
    global: all("global"),
    employee: all("employee"),
    employees,
    conflicts: projectMemoryConflicts(c.store, project),
  };
}

const SIGNATURES: Readonly<Record<string, (b: Buffer) => boolean>> = {
  "image/png": (b) =>
    b.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])),
  "image/jpeg": (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  "image/gif": (b) => b.subarray(0, 4).toString("latin1") === "GIF8",
  "image/webp": (b) =>
    b.subarray(0, 4).toString("latin1") === "RIFF" &&
    b.subarray(8, 12).toString("latin1") === "WEBP",
};

function sniffImage(content: Buffer, mime: string): boolean {
  return SIGNATURES[mime]?.(content) ?? false;
}

/** Image bytes for the memory page; only bitmap types, always verified. */
async function serveAsset(c: Context, project: string, id: string) {
  const asset = getMemoryAsset(c.store, project, id);
  if (!asset) throw new HttpRejection(404, "not_found", "没有这张参考图");
  const content = await fileAttachmentStore(c.dataDir).get(asset.sha256);
  if (!content || content.byteLength !== asset.size)
    throw new HttpRejection(404, "not_found", "参考图内容缺失");
  c.res.writeHead(200, {
    "Content-Type": asset.mime,
    "Content-Length": content.byteLength,
    "Content-Disposition": `inline; filename="${asset.id}"`,
    "Cache-Control": "private, max-age=3600",
  });
  c.res.end(Buffer.from(content));
}
