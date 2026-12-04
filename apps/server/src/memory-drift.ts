import {
  type Clock,
  type Event,
  MEMORY_DRIFT_INTERVAL_MS,
  MEMORY_SOURCE_DRIFTED,
  type MemoryRepoTarget,
  type MemorySourceCheck,
  type MemorySourceDrift,
  memoryDriftReminderBody,
  memoryRepoTargets,
  memorySourceDrift,
  type ProjectId,
} from "@cardigan/domain";
import {
  listMemory,
  listMemorySourceDrift,
  memoryVersion,
  recordNotification,
  type Store,
  type StoreTransactionContext,
  writeMemorySourceDrift,
} from "@cardigan/store";
import type { MergeGit } from "./git.js";

/**
 * C-884: layered memory M4, the host's drift pass (plan §8 M4). For each
 * effective project entry citing `repo:<path>@<commit>`, read in the
 * central repository whether the baseline branch has commits touching that
 * path since the cited commit. A source that changed (or whose commit
 * cannot be compared) puts its entry in the memory page's 待处理 and PM
 * Office on duty is rung once, with a project event listing the sources.
 * Editing the entry (a new current revision, typically citing the new
 * commit) clears it on the next pass.
 *
 * Git is read without any lock (read-only commits and one ref). A project
 * is rechecked every `intervalMs`, or at once after a memory write;
 * results are cached per baseline, so an unchanged baseline costs one ref
 * read. Advisory only: a failure is retried on a later pass and never
 * blocks dispatch.
 */
export class MemoryDriftObserver {
  /** Per project: the last pass and the memory version it read. */
  readonly #last = new Map<ProjectId, { at: number; version: number }>();
  /** `${project}\n${revision}\n${ref}\n${baseline}` → what Git said. */
  readonly #cache = new Map<string, MemorySourceCheck>();
  readonly #warn: (line: string) => void;

  constructor(
    private readonly store: Store,
    private readonly git: MergeGit | undefined,
    private readonly clock: Clock,
    private readonly intervalMs = MEMORY_DRIFT_INTERVAL_MS,
    warn: (line: string) => void = () => {},
  ) {
    this.#warn = warn;
  }

  async tick(project: ProjectId): Promise<void> {
    const git = this.git;
    const binding = git?.projectOf(project);
    if (!binding || !git?.baseline || !git.memorySourceCheck) return;
    const now = this.clock.now();
    const at = Date.parse(now);
    // Any memory write moves the version: sources may have changed.
    const version = this.store.uow.read(() =>
      memoryVersion(this.store, project),
    );
    const last = this.#last.get(project);
    if (last && last.version === version && at - last.at < this.intervalMs)
      return;
    this.#last.set(project, { at, version });
    const targets = memoryRepoTargets(listMemory(this.store, project));
    let baseline: string | undefined;
    if (targets.length > 0)
      try {
        baseline = await git.baseline(binding);
      } catch {
        return; // Unavailable baseline: retried after the interval.
      }
    const live = new Set<string>();
    const checked: Checked[] = [];
    for (const t of baseline ? targets : []) {
      const key = `${project}\n${t.revision_id}\n${t.source.ref}\n${baseline}`;
      live.add(key);
      let check = this.#cache.get(key);
      if (!check)
        try {
          check = await git.memorySourceCheck(
            binding,
            t.source.commit,
            baseline as string,
            t.source.path,
          );
          this.#cache.set(key, check);
        } catch (error) {
          // The row (if any) stays as it was until a later pass reads Git.
          this.#warn(
            `记忆 ${t.key} 的来源 ${t.source.ref} 未能核对，下次重试：${error instanceof Error ? error.message : String(error)}`,
          );
          continue;
        }
      checked.push({
        revision_id: t.revision_id,
        source_ref: t.source.ref,
        drift: memorySourceDrift(
          t,
          check,
          { branch: binding.base_branch, sha: baseline as string },
          now,
        ),
      });
    }
    for (const key of this.#cache.keys())
      if (key.startsWith(`${project}\n`) && !live.has(key))
        this.#cache.delete(key);
    if (!differs(listMemorySourceDrift(this.store, project), targets, checked))
      return;
    // Our own write moves the version too; it needs no second pass.
    this.#last.set(project, {
      at,
      version: record(this.store, project, targets, checked, now),
    });
  }
}

/** One source read this pass and its finding (null: it still holds). */
interface Checked {
  readonly revision_id: string;
  readonly source_ref: string;
  readonly drift: MemorySourceDrift | null;
}

const sourceId = (s: { revision_id: string; source_ref: string }) =>
  `${s.revision_id}\n${s.source_ref}`;

const fingerprint = (d: MemorySourceDrift) =>
  JSON.stringify([
    d.revision_id,
    d.source_ref,
    d.reason,
    d.latest_commit,
    d.commits,
    d.baseline_branch,
    d.baseline_sha,
  ]);

/** Whether the findings differ from the stored rows (skip the write lock when not). */
function differs(
  stored: readonly MemorySourceDrift[],
  targets: readonly MemoryRepoTarget[],
  checked: readonly Checked[],
): boolean {
  const live = new Set(
    targets.map((t) =>
      sourceId({ revision_id: t.revision_id, source_ref: t.source.ref }),
    ),
  );
  // Rows of sources no longer current are removed.
  if (stored.some((d) => !live.has(sourceId(d)))) return true;
  const before = new Set(stored.map(fingerprint));
  if (checked.some((c) => c.drift && !before.has(fingerprint(c.drift))))
    return true;
  // A stored row whose source now holds is removed.
  const held = new Set(checked.filter((c) => !c.drift).map(sourceId));
  return stored.some((d) => held.has(sourceId(d)));
}

/**
 * Store the findings and, for new ones, append one project event with the
 * reminder and ring PM Office on duty. One transaction; returns the memory
 * version after it.
 */
function record(
  store: Store,
  project: ProjectId,
  targets: readonly MemoryRepoTarget[],
  checked: readonly Checked[],
  now: string,
): number {
  return store.uow.run((tx) => {
    const found = writeMemorySourceDrift(
      store,
      project,
      targets.map((t) => ({
        revision_id: t.revision_id,
        source_ref: t.source.ref,
      })),
      checked,
      now,
    );
    if (found.length > 0) remind(tx, store, project, targets, found, now);
    return memoryVersion(store, project);
  });
}

/** One project event with the reminder; PM Office on duty is rung. */
function remind(
  tx: StoreTransactionContext,
  store: Store,
  project: ProjectId,
  targets: readonly MemoryRepoTarget[],
  found: readonly MemorySourceDrift[],
  now: string,
) {
  const named = found.flatMap((drift) => {
    const t = targets.find(
      (x) =>
        x.revision_id === drift.revision_id &&
        x.source.ref === drift.source_ref,
    );
    return t
      ? [{ key: t.key, revision: t.revision, title: t.title, drift }]
      : [];
  });
  const seq = tx.ids.nextEventSequence(project, undefined);
  const event: Event = {
    id: tx.ids.nextEventId(),
    seq,
    type: MEMORY_SOURCE_DRIFTED,
    actor: { kind: "system", project_id: project },
    created_at: now,
    payload: {
      body: memoryDriftReminderBody(named),
      entries: named.map((n) => ({
        key: n.key,
        revision: n.revision,
        source_ref: n.drift.source_ref,
        reason: n.drift.reason,
        latest_commit: n.drift.latest_commit,
        commits: n.drift.commits,
      })),
      baseline_branch: found[0]?.baseline_branch ?? null,
      baseline_sha: found[0]?.baseline_sha ?? null,
    },
  };
  tx.events.append(project, event);
  recordNotification(store.database, {
    project_id: project,
    event_id: event.id,
    seq,
    kind: "comment",
    at: now,
    recipient: { kind: "pm_office" },
  });
}
