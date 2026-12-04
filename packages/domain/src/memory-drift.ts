import type {
  MemoryDriftReason,
  MemoryListItem,
  MemorySource,
  MemorySourceDrift,
} from "./memory.js";

/**
 * C-884: layered memory M4, repository drift (plan §8 M4). Pure rules only
 * (§20.2). A project entry may cite a file of the project repository as
 * `repo:<path>@<commit>`; once the baseline branch has newer commits
 * touching that path, the entry waits for review (记忆页“待处理”) and PM
 * Office is told once. The host reads Git (apps/server/src/memory-drift.ts)
 * and the store keeps the findings (`memory_source_drift`).
 */

/** Project event telling PM Office which `repo:` sources changed. */
export const MEMORY_SOURCE_DRIFTED = "memory_source_drifted";
/** The host rechecks a project's `repo:` sources at most this often. */
export const MEMORY_DRIFT_INTERVAL_MS = 10 * 60_000;
/** Baseline commits read per source; more are reported as this many. */
export const MEMORY_DRIFT_COMMITS_MAX = 100;
/** Sources named in one reminder; the rest are counted. */
export const MEMORY_DRIFT_REMINDER_MAX = 10;

/** A parsed `repo:<path>@<commit>` source. */
export interface MemoryRepoSource {
  /** The source as written. */
  readonly ref: string;
  /** Repository-relative path of a file or directory. */
  readonly path: string;
  /** Lower-case hex, 7 to 64 characters (may be abbreviated). */
  readonly commit: string;
}

const REPO_REF = /^(.+)@([0-9a-fA-F]{7,64})$/u;

/**
 * The repository path and commit a `repo` source cites; null for other
 * kinds, a ref without `@<commit>` (nothing to compare with) or a path that
 * leaves the repository. A trailing `/` (a directory) is dropped.
 */
export function parseMemoryRepoSource(
  source: MemorySource,
): MemoryRepoSource | null {
  if (source.kind !== "repo") return null;
  const ref = source.ref.trim();
  const match = REPO_REF.exec(ref.startsWith("repo:") ? ref.slice(5) : ref);
  if (!match) return null;
  const path = (match[1] ?? "").replace(/^\.\//u, "").replace(/\/$/u, "");
  const segments = path.split("/");
  if (
    path.length === 0 ||
    path.length > 4096 ||
    // Control characters (C0 and DEL) never name a repository file.
    [...path].some((c) => c.charCodeAt(0) < 0x20 || c === "\x7f") ||
    segments.some((s) => s === "" || s === "." || s === "..")
  )
    return null;
  return { ref: source.ref, path, commit: (match[2] ?? "").toLowerCase() };
}

/** One `repo:` source of one entry's current revision, for the host to check. */
export interface MemoryRepoTarget {
  readonly entry_id: string;
  readonly key: string;
  readonly revision_id: string;
  readonly revision: number;
  readonly title: string;
  readonly source: MemoryRepoSource;
}

/**
 * The `repo:` sources of the effective entries (active, current revision
 * confirmed), by key; the same ref twice in one revision is checked once.
 */
export function memoryRepoTargets(
  items: readonly MemoryListItem[],
): MemoryRepoTarget[] {
  const out: MemoryRepoTarget[] = [];
  for (const { entry, current } of items) {
    if (
      entry.status !== "active" ||
      current === null ||
      current.status !== "confirmed" ||
      current.id !== entry.current_revision_id
    )
      continue;
    const seen = new Set<string>();
    for (const raw of current.sources) {
      const source = parseMemoryRepoSource(raw);
      if (!source || seen.has(source.ref)) continue;
      seen.add(source.ref);
      out.push({
        entry_id: entry.id,
        key: entry.key,
        revision_id: current.id,
        revision: current.number,
        title: current.title,
        source,
      });
    }
  }
  return out.sort((a, b) =>
    a.key < b.key
      ? -1
      : a.key > b.key
        ? 1
        : a.source.ref < b.source.ref
          ? -1
          : 1,
  );
}

/** What the host read from Git for one source. */
export type MemorySourceCheck =
  /** Baseline commits touching the path since the cited commit, newest first. */
  | { readonly status: "checked"; readonly commits: readonly string[] }
  | { readonly status: "unknown_commit" }
  | { readonly status: "not_on_baseline" };

/** The finding for one checked source; null when it still holds. */
export function memorySourceDrift(
  target: MemoryRepoTarget,
  check: MemorySourceCheck,
  baseline: { readonly branch: string; readonly sha: string },
  now: string,
): MemorySourceDrift | null {
  const reason: MemoryDriftReason | null =
    check.status === "checked"
      ? check.commits.length > 0
        ? "changed"
        : null
      : check.status;
  if (reason === null) return null;
  const commits = check.status === "checked" ? check.commits : [];
  return {
    entry_id: target.entry_id,
    revision_id: target.revision_id,
    source_ref: target.source.ref,
    path: target.source.path,
    commit: target.source.commit,
    reason,
    latest_commit: commits[0] ?? null,
    commits: Math.min(commits.length, MEMORY_DRIFT_COMMITS_MAX),
    baseline_branch: baseline.branch,
    baseline_sha: baseline.sha,
    detected_at: now,
  };
}

/** True when some `repo:` source of the current revision waits for review. */
export function memorySourceDrifted(item: MemoryListItem): boolean {
  return (
    item.entry.status === "active" &&
    (item.drift ?? []).some((d) => d.revision_id === item.current?.id)
  );
}

const short = (sha: string) => sha.slice(0, 12);

/** One finding in words (`docs/x.md 在 main 上有 2 个新提交（最新 0123456789ab）`). */
export function memoryDriftText(drift: MemorySourceDrift): string {
  const at = `${drift.path}@${short(drift.commit)}`;
  switch (drift.reason) {
    case "changed":
      return `${drift.path} 在 ${drift.baseline_branch} 上有 ${drift.commits >= MEMORY_DRIFT_COMMITS_MAX ? `${MEMORY_DRIFT_COMMITS_MAX}+` : drift.commits} 个新提交（最新 ${short(drift.latest_commit ?? "")}，引用 @${short(drift.commit)}）`;
    case "unknown_commit":
      return `${at} 的提交在项目仓库里找不到，无法核对`;
    case "not_on_baseline":
      return `${at} 的提交不在 ${drift.baseline_branch} 上，无法核对`;
  }
}

/** The PM Office reminder for newly found drift, one line per source. */
export function memoryDriftReminderBody(
  found: readonly {
    readonly key: string;
    readonly revision: number;
    readonly title: string;
    readonly drift: MemorySourceDrift;
  }[],
): string {
  const shown = found.slice(0, MEMORY_DRIFT_REMINDER_MAX);
  const omitted = found.length - shown.length;
  return [
    "项目记忆引用的仓库文件有变化，相关条目已进入记忆页“待处理”，请 PM Office 复核：",
    ...shown.map(
      (f) =>
        `- ${f.key} r${f.revision}「${f.title}」：${memoryDriftText(f.drift)}`,
    ),
    ...(omitted > 0 ? [`另有 ${omitted} 条未列出，见记忆页“待处理”。`] : []),
    "按文件现状更新条目，并把来源改到新提交后，条目移出待处理。",
  ].join("\n");
}
