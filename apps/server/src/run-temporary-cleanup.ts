import type {
  Assignment,
  AssignmentId,
  CardId,
  CommandState,
  ProjectId,
} from "@cardigan/domain";
import {
  measureRunDirectories,
  type RunDirHold,
  type RunDirMeasurement,
  type RunDirReply,
  reclaimRunDirectories,
  runTemporaryHolds,
} from "@cardigan/host";
import { loadCommandState } from "@cardigan/mcp-server";
import type { ExecutionConfig } from "@cardigan/runtime-herdr";
import {
  type RunUsageAssignment,
  type RunUsageGroup,
  readRunUsage,
  recordNotification,
  recordRunUsage,
  type Store,
} from "@cardigan/store";

/**
 * C-935: an Assignment's `runs/<project>/<A>/temporary` (its TMPDIR on
 * workers: Android packages, screenshots, exports) is removed on every
 * machine once the Assignment is released, its terminal exit confirmed and
 * the grace period over, and no process on the machine still uses its run
 * directory; session records and logs stay for C-743, whose loop runs this
 * step for each machine after its own. Each step also measures the machine's
 * `runs/<project>` for diagnostics, with why each large released directory
 * is still kept, and tells PM Ops, once per Assignment, when one still in
 * use holds a large `temporary`, which is never removed automatically.
 */
export const RUN_TEMPORARIES_RECLAIMED = "host_run_temporaries_reclaimed";
export const RUN_TEMPORARY_OVERSIZE = "run_temporary_oversize";
export const DEFAULT_RUN_TEMPORARY_GRACE_MINUTES = 30;
export const DEFAULT_RUN_TEMPORARY_ALERT_GIB = 10;
/** Largest run directories kept per group (in use, released). */
export const RUN_USAGE_LARGEST = 5;
const LISTED = 50;
const GIB = 1024 ** 3;

export interface RunTemporarySettings {
  readonly graceMs: number;
  readonly alertBytes: number;
  /** `off` removes nothing but still measures. */
  readonly mode: "auto" | "preview" | "off";
}

function positive(raw: string | undefined, fallback: number, max: number) {
  const value = raw === undefined ? fallback : Number(raw);
  if (
    (raw !== undefined && !/^[1-9]\d*$/u.test(raw)) ||
    !Number.isSafeInteger(value) ||
    value > max
  )
    return undefined;
  return value;
}

/**
 * `CARDIGAN_RUN_TEMPORARY_GRACE_MINUTES` (default 30),
 * `CARDIGAN_RUN_TEMPORARY_ALERT_GIB` (default 10) and
 * `CARDIGAN_RUN_TEMPORARY_RETENTION` (`auto`, `preview` or `off`).
 */
export function runTemporarySettings(
  env: NodeJS.ProcessEnv = process.env,
): RunTemporarySettings {
  const minutes = positive(
    env.CARDIGAN_RUN_TEMPORARY_GRACE_MINUTES,
    DEFAULT_RUN_TEMPORARY_GRACE_MINUTES,
    7 * 24 * 60,
  );
  if (minutes === undefined)
    throw new Error("Invalid run temporary grace minutes");
  const gib = positive(
    env.CARDIGAN_RUN_TEMPORARY_ALERT_GIB,
    DEFAULT_RUN_TEMPORARY_ALERT_GIB,
    1024 * 1024,
  );
  if (gib === undefined) throw new Error("Invalid run temporary alert size");
  const mode = env.CARDIGAN_RUN_TEMPORARY_RETENTION ?? "auto";
  if (mode !== "auto" && mode !== "preview" && mode !== "off")
    throw new Error("Invalid run temporary retention mode");
  return { graceMs: minutes * 60_000, alertBytes: gib * GIB, mode };
}

const size = (bytes: number) => `${(bytes / GIB).toFixed(1)} GB`;

/** Why a released run directory is still there, as diagnostics show it. */
export type RunUsageHolds = ReadonlyMap<
  string,
  {
    readonly temporary?: RunDirHold | "in_use_by_process";
    readonly directory?: RunDirHold;
  }
>;

/** Split measured run directories into in use and released, largest first. */
export function runUsageGroups(
  usage: RunDirMeasurement["usage"],
  status: ReadonlyMap<string, Assignment["status"]>,
  holds: RunUsageHolds = new Map(),
): { in_use: RunUsageGroup; released: RunUsageGroup } {
  const group = (inUse: boolean): RunUsageGroup => {
    const rows = usage.filter(
      (u) => ((status.get(u.name) ?? "released") !== "released") === inUse,
    );
    const counted: Record<string, { count: number; temporary_bytes: number }> =
      {};
    if (!inUse)
      for (const u of rows) {
        const why = holds.get(u.name)?.temporary;
        if (!why || u.temporary_bytes === 0) continue;
        const entry = counted[why] ?? { count: 0, temporary_bytes: 0 };
        entry.count += 1;
        entry.temporary_bytes += u.temporary_bytes;
        counted[why] = entry;
      }
    return {
      bytes: rows.reduce((n, u) => n + u.bytes, 0),
      temporary_bytes: rows.reduce((n, u) => n + u.temporary_bytes, 0),
      count: rows.length,
      largest: [...rows]
        .sort(
          (a, b) =>
            b.bytes - a.bytes ||
            Number(a.name.slice(2)) - Number(b.name.slice(2)),
        )
        .slice(0, RUN_USAGE_LARGEST)
        .map((u): RunUsageAssignment => {
          const why = inUse ? undefined : holds.get(u.name);
          return {
            assignment_id: u.name,
            bytes: u.bytes,
            temporary_bytes: u.temporary_bytes,
            ...(why?.temporary && u.temporary_bytes > 0
              ? { temporary_hold: why.temporary }
              : {}),
            ...(why?.directory ? { directory_hold: why.directory } : {}),
          };
        }),
      ...(inUse ? {} : { temporary_holds: counted }),
    };
  };
  return { in_use: group(true), released: group(false) };
}

/**
 * C-935: one machine's step after the C-743 round: remove released
 * temporaries, measure the run directories and raise oversize notices.
 */
export class RunTemporarySweep {
  /** Names whose `temporary` is gone, per project and machine (this process). */
  private readonly done = new Map<string, Set<string>>();
  /** Last unchanged "nothing could be removed" outcome per machine. */
  private readonly quiet = new Map<string, string>();
  constructor(
    private readonly store: Store,
    private readonly settings: RunTemporarySettings,
    private readonly options: {
      readonly reclaim?: typeof reclaimRunDirectories;
      readonly measure?: typeof measureRunDirectories;
      readonly now?: () => number;
      readonly budgetMs?: number;
      readonly report?: (message: string) => void;
      /**
       * C-743's directory holds for diagnostics: the reasons the whole run
       * directory is still kept, from the same state read.
       */
      readonly directoryHolds?: (
        state: CommandState,
        now: number,
      ) => ReadonlyMap<string, { readonly hold?: RunDirHold }>;
    } = {},
  ) {}
  private now() {
    return (this.options.now ?? Date.now)();
  }

  async machine(
    project: ProjectId,
    machine: string,
    execution: ExecutionConfig,
  ) {
    const inUse =
      this.settings.mode === "off"
        ? new Set<string>()
        : await this.reclaim(project, machine, execution);
    await this.measure(project, machine, execution, inUse);
  }

  /** Returns the names a process still uses. */
  private async reclaim(
    project: ProjectId,
    machine: string,
    execution: ExecutionConfig,
  ) {
    const now = this.now();
    const key = `${project}/${machine}`;
    const done = this.done.get(key) ?? new Set<string>();
    this.done.set(key, done);
    // Re-read immediately before the call: a later fence or keep wins.
    const state = this.store.uow.read((tx) => loadCommandState(tx, project));
    const names = [...runTemporaryHolds(state, this.settings.graceMs, now)]
      .filter(
        ([name, a]) => a.machine_id === machine && !a.hold && !done.has(name),
      )
      .map(([name]) => name);
    if (!names.length) return new Set<string>();
    const preview = this.settings.mode === "preview";
    let reply: RunDirReply | undefined;
    try {
      reply = await (this.options.reclaim ?? reclaimRunDirectories)(
        execution,
        project,
        names,
        {
          part: "temporary",
          inUse: true,
          preview,
          hostOwnsParent: machine === "local",
          ...(this.options.budgetMs === undefined
            ? {}
            : { budgetMs: this.options.budgetMs }),
        },
      );
    } catch {
      this.options.report?.(`run temporary sweep on ${machine} failed`);
    }
    if (reply && !preview) {
      const answered = new Set(reply.results.map((r) => r.name));
      for (const r of reply.results)
        if (r.state === "removed" || r.state === "absent") done.add(r.name);
      // A complete round that did not mention a name found no run directory.
      if (reply.complete)
        for (const name of names) if (!answered.has(name)) done.add(name);
    }
    this.record(project, machine, now, reply);
    return new Set(
      reply?.results.filter((r) => r.state === "in_use").map((r) => r.name),
    );
  }

  private record(
    project: ProjectId,
    machine: string,
    now: number,
    reply: RunDirReply | undefined,
  ) {
    const by = (...states: string[]) =>
      reply?.results.filter((r) => states.includes(r.state)) ?? [];
    const removed = by("removed", "preview");
    const inUse = by("in_use");
    const kept = by("emptied", "partial", "skipped");
    const freed = (reply?.results ?? []).reduce((n, r) => n + r.freed_bytes, 0);
    const mode = this.settings.mode === "preview" ? "preview" : "auto";
    const progress = mode === "auto" && (removed.length > 0 || freed > 0);
    const signature = JSON.stringify([
      reply === undefined,
      removed.map((r) => r.name),
      inUse.map((r) => r.name),
      kept.map((r) => r.name),
    ]);
    const key = `${project}/${machine}`;
    if (!progress) {
      if (reply && !removed.length && !inUse.length && !kept.length) return;
      if (this.quiet.get(key) === signature) return;
      this.quiet.set(key, signature);
    } else this.quiet.delete(key);
    const minutes = Math.round(this.settings.graceMs / 60_000);
    const left = [
      inUse.length ? `${inUse.length} 个仍有进程在用` : "",
      kept.length ? `${kept.length} 个未能完全删除` : "",
    ].filter(Boolean);
    const notice =
      reply === undefined
        ? `机器 ${machine} 的指派临时目录清理本轮未完成，下轮重试`
        : mode === "preview"
          ? `预览：机器 ${machine} 上 ${removed.length} 个已释放超过 ${minutes} 分钟的指派临时目录可删除，约 ${size(freed)}${left.length ? `；${left.join("，")}` : ""}`
          : `已删除机器 ${machine} 上 ${removed.length} 个已释放超过 ${minutes} 分钟的指派临时目录，腾出 ${size(freed)}${left.length ? `；${left.join("，")}，下轮重试` : ""}`;
    this.store.uow.run((tx) =>
      tx.events.append(project, {
        id: tx.ids.nextEventId(),
        seq: tx.ids.nextEventSequence(project),
        type: RUN_TEMPORARIES_RECLAIMED,
        actor: { kind: "system", project_id: project },
        created_at: new Date(now).toISOString(),
        payload: {
          machine_id: machine,
          mode,
          status: reply === undefined ? "failed" : "completed",
          grace_minutes: minutes,
          removed: removed.length,
          freed_bytes: freed,
          names: removed.slice(0, LISTED).map((r) => r.name),
          in_use: inUse.slice(0, LISTED).map((r) => r.name),
          retained: kept.slice(0, LISTED).map((r) => r.name),
          retained_count: inUse.length + kept.length,
          remaining: reply ? !reply.complete : true,
          notice,
        },
      }),
    );
  }

  private async measure(
    project: ProjectId,
    machine: string,
    execution: ExecutionConfig,
    inUse: ReadonlySet<string>,
  ) {
    let measured: RunDirMeasurement;
    try {
      measured = await (this.options.measure ?? measureRunDirectories)(
        execution,
        project,
        this.options.budgetMs === undefined
          ? {}
          : { budgetMs: this.options.budgetMs },
      );
    } catch {
      this.options.report?.(`run directory measurement on ${machine} failed`);
      const previous = readRunUsage(this.store, project, machine);
      recordRunUsage(this.store, project, machine, {
        observed_at: new Date(this.now()).toISOString(),
        status: "failed",
        ...(previous?.measured ? { measured: previous.measured } : {}),
      });
      return;
    }
    const now = this.now();
    const at = new Date(now).toISOString();
    const state = this.store.uow.read((tx) => loadCommandState(tx, project));
    const temporary = runTemporaryHolds(state, this.settings.graceMs, now);
    const directory = this.options.directoryHolds?.(state, now);
    const holds = new Map(
      measured.usage.map((u) => {
        const t = inUse.has(u.name)
          ? ("in_use_by_process" as const)
          : temporary.get(u.name)?.hold;
        const d = directory?.get(u.name)?.hold;
        return [
          u.name,
          { ...(t ? { temporary: t } : {}), ...(d ? { directory: d } : {}) },
        ] as const;
      }),
    );
    const status = new Map(
      state.assignments.map((a) => [String(a.id), a.status]),
    );
    recordRunUsage(this.store, project, machine, {
      observed_at: at,
      status: "measured",
      measured: {
        measured_at: at,
        total_bytes: measured.total_bytes,
        complete: measured.complete,
        ...runUsageGroups(measured.usage, status, holds),
      },
    });
    const byId = new Map(state.assignments.map((a) => [String(a.id), a]));
    for (const u of measured.usage) {
      const a = byId.get(u.name);
      if (
        a &&
        a.status !== "released" &&
        a.machine_id === machine &&
        u.temporary_bytes >= this.settings.alertBytes
      )
        this.alert(project, machine, a, u.temporary_bytes, at);
    }
  }

  /**
   * Once per Assignment: an event on its card (or the project stream for a
   * standing one), a card timeline line and a PM Ops notification.
   */
  private alert(
    project: ProjectId,
    machine: string,
    a: Assignment,
    bytes: number,
    at: string,
  ) {
    const { store } = this;
    store.uow.run((tx) => {
      const seen = store.database
        .prepare(
          `SELECT 1 FROM events WHERE project_id = ? AND type = ?
          AND json_extract(doc, '$.payload.assignment_id') = ? LIMIT 1`,
        )
        .get(project, RUN_TEMPORARY_OVERSIZE, a.id);
      if (seen) return;
      const card = a.work_item_id
        ? (tx.work_items.get(project, a.work_item_id)?.card_id as
            | CardId
            | undefined)
        : undefined;
      const body = `指派 ${a.id} 在机器 ${machine} 上的临时目录（runs/${a.id}/temporary）已占用 ${size(bytes)}，超过提醒阈值 ${size(this.settings.alertBytes)}。指派仍在用，系统不会自动删除，请确认是否需要清理。`;
      const event = {
        id: tx.ids.nextEventId(),
        seq: card
          ? tx.ids.nextEventSequence(project, card)
          : tx.ids.nextEventSequence(project),
        ...(card ? { card_id: card } : {}),
        type: RUN_TEMPORARY_OVERSIZE,
        actor: { kind: "system" as const, project_id: project },
        created_at: at,
        payload: {
          assignment_id: a.id as AssignmentId,
          machine_id: machine,
          temporary_bytes: bytes,
          threshold_bytes: this.settings.alertBytes,
          notice: body,
        },
      };
      tx.events.append(project, event);
      if (card) {
        const id = tx.ids.nextTimelineEntryId(project, card);
        tx.timeline.put(project, {
          id,
          short_id: id,
          card_id: card,
          event_seq: event.seq,
          type: "system",
          author: "system",
          body,
          refs: [{ kind: "assignment", id: a.id }],
          mentions: [],
          retracted: false,
          created_at: at,
        });
      }
      recordNotification(store.database, {
        project_id: project,
        event_id: event.id,
        ...(card ? { card_id: card } : {}),
        seq: event.seq,
        recipient: { kind: "pm_ops" },
        kind: "run_attention",
        at,
      });
    });
  }
}
