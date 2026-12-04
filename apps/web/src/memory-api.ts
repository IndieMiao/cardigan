import type {
  MemoryAsset,
  MemoryAssetPolarity,
  MemoryAuthor,
  MemoryConflict,
  MemoryDetail,
  MemoryEntry,
  MemoryEventRecord,
  MemoryKind,
  MemoryListItem,
  MemoryLoad,
  MemoryOwnerQueueItem,
  MemoryRevision,
  MemoryScope,
  MemorySourceKind,
  MemorySpace,
  MemoryWriteResult,
} from "@cardigan/domain";
import { ApiError } from "./api.js";

/**
 * C-885: the Workbench memory page's view of the C-880 memory API
 * (`/api/projects/<p>/memory…`). Only the signed-in owner writes; every
 * write takes effect at once and answers with the new revision.
 */
export type {
  MemoryAsset,
  MemoryDetail,
  MemoryEntry,
  MemoryListItem,
  MemoryOwnerQueueItem,
  MemoryRevision,
};

/** The `entry` route value of the new-entry drawer. */
export const MEMORY_NEW_ENTRY = "__new__";

/** A proposal with its entry, the entry's current version and images. */
export interface MemoryProposalItem extends MemoryOwnerQueueItem {
  readonly assets: readonly MemoryAsset[];
}

export interface MemoryList {
  readonly entries: readonly MemoryListItem[];
  /** Last memory event seq: unchanged means nothing was written since. */
  readonly version: number;
}

/** What the edit form sends; `base_revision` makes a changed entry a conflict. */
export interface MemorySaveInput {
  readonly kind?: MemoryKind;
  readonly owner_confirm?: boolean;
  readonly title?: string;
  readonly summary?: string;
  readonly body?: string;
  readonly assets?: readonly {
    readonly asset_id: string;
    readonly caption: string;
    readonly polarity: MemoryAssetPolarity;
  }[];
  readonly applies_to?: {
    readonly roles: readonly string[];
    readonly capabilities: readonly string[];
    readonly tags: readonly string[];
    readonly paths: readonly string[];
  };
  readonly load?: MemoryLoad;
  readonly sources?: readonly {
    readonly kind: MemorySourceKind;
    readonly ref: string;
  }[];
  readonly review_after?: string | null;
  readonly reason?: string;
  /** Current revision number the edit started from; null for a new entry. */
  readonly base_revision: number | null;
}

export interface MemoryRole {
  readonly role_id: string;
  readonly display_name: string;
}

/** C-883: an active employee of the project, for the employee layer. */
export interface MemoryLayerEmployee {
  readonly id: string;
  readonly name: string;
  readonly role_id: string;
}

/** C-883: `GET /memory/layers`, everything the role preview merges. */
export interface MemoryLayers {
  readonly project: readonly MemoryListItem[];
  /** Every role's layer; `entry.scope_ref` is the role. */
  readonly role: readonly MemoryListItem[];
  readonly global: readonly MemoryListItem[];
  /** Every employee note of the project; `entry.scope_ref` is the employee. */
  readonly employee: readonly MemoryListItem[];
  readonly employees: readonly MemoryLayerEmployee[];
  readonly conflicts: readonly MemoryConflict[];
}

export type { MemoryScope, MemorySpace };

export const MEMORY_LAYER_OPTIONS: readonly {
  readonly value: MemoryScope;
  readonly label: string;
}[] = [
  { value: "project", label: "项目" },
  { value: "role", label: "角色" },
  { value: "global", label: "全局" },
  { value: "employee", label: "员工笔记" },
];

export interface MemoryClient {
  list(): Promise<MemoryList>;
  detail(key: string): Promise<MemoryDetail>;
  proposals(): Promise<{ readonly proposals: readonly MemoryProposalItem[] }>;
  events(
    since: number,
  ): Promise<{ readonly events: readonly MemoryEventRecord[] }>;
  save(key: string, input: MemorySaveInput): Promise<MemoryWriteResult>;
  retire(key: string, reason: string): Promise<MemoryWriteResult>;
  restore(key: string): Promise<MemoryWriteResult>;
  rollback(key: string, revisionId: string): Promise<MemoryWriteResult>;
  setOwnerConfirm(key: string, value: boolean): Promise<MemoryWriteResult>;
  /** C-882: delegate (or take back) a key group's owner confirmation to PM. */
  setDelegation(
    group: string,
    delegated: boolean,
  ): Promise<{ readonly groups: readonly string[] }>;
  decide(
    revisionId: string,
    verdict: "confirm" | "reject",
  ): Promise<MemoryWriteResult>;
  /** Stores an image for the entry; it shows only once a saved revision lists it. */
  upload(
    key: string,
    file: { filename: string; mime: string; base64: string },
  ): Promise<{ readonly asset: MemoryAsset }>;
  assetHref(assetId: string): string;
  roles(): Promise<readonly MemoryRole[]>;
  /** C-883: the same API bound to another layer (role, global, employee). */
  layer(space: MemorySpace): MemoryClient;
  /** C-883: every layer at once, for the role preview. */
  layers(): Promise<MemoryLayers>;
}

async function call<T>(
  path: string,
  method = "GET",
  body?: unknown,
): Promise<T> {
  const response = await fetch(path, {
    method,
    credentials: "same-origin",
    headers: {
      accept: "application/json",
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) {
    let error: { code?: string; message?: string } | undefined;
    try {
      error = ((await response.json()) as { error?: typeof error }).error;
    } catch {
      // A proxy error page still surfaces as a failure.
    }
    throw new ApiError(
      response.status,
      error?.code ?? `http_${response.status}`,
      error?.message ?? `请求失败（${response.status}）`,
    );
  }
  return (await response.json()) as T;
}

export function httpMemory(
  projectId: string,
  space?: MemorySpace,
): MemoryClient {
  const base = `/api/projects/${encodeURIComponent(projectId)}`;
  // C-883: entry routes and the list address one layer; the project's by default.
  const layer =
    !space || space.scope === "project"
      ? ""
      : `layer=${space.scope}${space.scope_ref ? `&ref=${encodeURIComponent(space.scope_ref)}` : ""}`;
  const q = (path: string) =>
    layer ? `${path}${path.includes("?") ? "&" : "?"}${layer}` : path;
  const entry = (key: string, action = "") =>
    q(`${base}/memory/entries/${encodeURIComponent(key)}${action}`);
  return {
    list: () => call(q(`${base}/memory?status=all`)),
    detail: (key) => call(entry(key)),
    proposals: () => call(`${base}/memory/proposals`),
    events: (since) => call(`${base}/memory/events?since=${since}`),
    save: (key, input) => call(entry(key), "PUT", input),
    retire: (key, reason) => call(entry(key, "/retire"), "POST", { reason }),
    restore: (key) => call(entry(key, "/restore"), "POST", {}),
    rollback: (key, revisionId) =>
      call(entry(key, "/rollback"), "POST", {
        target_revision_id: revisionId,
      }),
    setOwnerConfirm: (key, value) =>
      call(entry(key, "/owner-confirm"), "POST", { owner_confirm: value }),
    setDelegation: (group, delegated) =>
      call(`${base}/memory/delegations/${encodeURIComponent(group)}`, "PUT", {
        delegated,
      }),
    decide: (revisionId, verdict) =>
      call(
        `${base}/memory/proposals/${encodeURIComponent(revisionId)}/decision`,
        "POST",
        { verdict },
      ),
    upload: (key, file) =>
      call(entry(key, "/assets"), "POST", {
        filename: file.filename,
        mime: file.mime,
        file: file.base64,
      }),
    assetHref: (assetId) =>
      `${base}/memory/assets/${encodeURIComponent(assetId)}`,
    roles: async () =>
      (await call<{ roles: readonly MemoryRole[] }>(`${base}/roles`)).roles.map(
        ({ role_id, display_name }) => ({ role_id, display_name }),
      ),
    layer: (next) => httpMemory(projectId, next),
    layers: () => call(`${base}/memory/layers`),
  };
}

export const MEMORY_KIND_LABELS: Readonly<Record<MemoryKind, string>> = {
  rule: "规则",
  reference: "参考",
  fact: "台账",
};
export const MEMORY_LOAD_LABELS: Readonly<Record<MemoryLoad, string>> = {
  pinned: "启动常驻",
  on_match: "派工命中",
  on_demand: "按需",
};
export const MEMORY_POLARITY_LABELS: Readonly<
  Record<MemoryAssetPolarity, string>
> = {
  positive: "正例",
  negative: "反例",
  neutral: "说明",
};
export const MEMORY_SOURCE_LABELS: Readonly<Record<MemorySourceKind, string>> =
  {
    decision: "拍板",
    card_entry: "卡片",
    repo: "仓库",
    quote: "原话",
  };

/** StatusTag status and label for an entry. */
export function entryStatus(entry: MemoryEntry): {
  status: string;
  label: string;
} {
  return entry.status === "active"
    ? { status: "active", label: "生效" }
    : entry.status === "retired"
      ? { status: "revoked", label: "已作废" }
      : { status: "pending", label: "待生效" };
}

/** StatusTag status and label for a revision. */
export function revisionStatus(revision: MemoryRevision): {
  status: string;
  label: string;
} {
  switch (revision.status) {
    case "confirmed":
      return { status: "active", label: "生效" };
    case "proposed":
      return {
        status: "submitted",
        label:
          revision.review_stage === "owner" ? "待所有者确认" : "待 PM 处理",
      };
    case "rejected":
      return { status: "rejected", label: "已驳回" };
    case "superseded":
      return { status: "superseded", label: "已取代" };
    case "stale":
      return { status: "withdrawn", label: "已过期" };
  }
}

export function authorLabel(author: MemoryAuthor | null): string {
  if (!author) return "—";
  if (author.kind === "human") return "所有者";
  if (author.kind === "system") return "系统";
  return `${author.assignment_id}（${author.role_id}）`;
}

/** `art/palette` → `art`; keys without `/` share the empty group. */
export function keyGroup(key: string): string {
  const at = key.indexOf("/");
  return at < 0 ? "" : key.slice(0, at);
}

/** Text a search box matches: key, title, summary, body and the applies_to lists. */
export function memoryMatches(item: MemoryListItem, query: string): boolean {
  if (!query) return true;
  const r = item.current;
  const text = [
    item.entry.key,
    r?.title,
    r?.summary,
    r?.body,
    ...(r?.applies_to.tags ?? []),
  ]
    .join("\n")
    .toLocaleLowerCase();
  return query
    .toLocaleLowerCase()
    .split(/\s+/u)
    .filter(Boolean)
    .every((term) => text.includes(term));
}

/** C-882: `读取 3 · 注入 12` for the usage column and facts. */
export function usageText(item: {
  readonly usage?: MemoryListItem["usage"];
}): string {
  const u = item.usage;
  return u ? `读取 ${u.gets} · 注入 ${u.injections}` : "—";
}

/** ISO date (YYYY-MM-DD) in local time, for comparing `review_after`. */
export function localDate(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}
