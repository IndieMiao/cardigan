import { randomUUID } from "node:crypto";
import type { Assignment, Run } from "@cardigan/domain";
import { runOccupiesSlot } from "@cardigan/domain";
import {
  type Store,
  type StoreTransactionContext,
  unfinishedBellAttempts,
} from "@cardigan/store";
import {
  type IosSimulatorDevice,
  type IosSimulatorOutcome,
  type IosSimulatorProbe,
  type IosSimulatorProbeResult,
  iosSimulatorStopped,
  UDID,
} from "./ios-simulator-probe.js";

/**
 * C-1029: an iOS simulator lives as long as the Run that booted it.
 *
 * When a Run that held `ios.simulator` ends (any way, its session may stay),
 * the system shuts down, as the project account on that worker, the
 * simulators booted while it ran. Until that is confirmed the machine's
 * `ios.simulator` slot stays held (`blocked`), so the next Run does not find
 * the old simulator still running; the hold ends after `holdMs` whatever
 * happened, with the reason recorded, so it never stays held for good.
 *
 * A simulator belongs to the ended Run when it booted after the Run started
 * (5 s margin) and no later than a minute after it ended, and no Run of the
 * project still running on that machine with `ios.simulator` started before
 * it booted. Simulators already running before the Run, of a live Run, or of
 * another account (simctl only sees the account's own) are never touched.
 *
 * State is the Runs themselves plus the `machine_ios_simulator_released`
 * event; retries are kept in memory (a restart retries at once).
 */
export const IOS_SIMULATOR_RESOURCE = "ios.simulator";
export const IOS_SIMULATOR_WAIT_REASON =
  "iOS 模拟器：等待上一个 Run 的模拟器关闭";
export const DEFAULT_IOS_SIMULATOR_HOLD_MS = 10 * 60_000;
const BOOT_MARGIN_MS = 5_000;
const AFTER_END_MS = 60_000;
const RETRY_MS = 30_000;
const RETRY_MAX_MS = 4 * 60_000;
const RELEASED = "machine_ios_simulator_released";
const PENDING = "machine_ios_simulator_release_pending";
const HOST_OPS = "machine_ios_simulators_stopped";

export interface IosSimulatorOptions {
  /** How long an ended Run's cleanup may keep the slot (default 10 min). */
  readonly holdMs?: number;
}
/** A Run's time on the machine, in host milliseconds. */
export interface RunWindow {
  readonly start: number;
  /** Undefined while it may still be running. */
  readonly end?: number;
}
export type KeptReason =
  | "before_run"
  | "after_run"
  | "boot_unknown"
  | "live_run";

/**
 * Which booted devices were booted during `window` and cannot belong to a
 * live Run (`live`, the start of each). `received` is when the listing came
 * back; boot times are `received - boot age`, so no clocks are compared.
 */
export function attributeSimulators(
  devices: readonly IosSimulatorDevice[],
  window: RunWindow,
  live: readonly number[],
  received: number,
) {
  const mine: IosSimulatorDevice[] = [];
  const kept: { device: IosSimulatorDevice; why: KeptReason }[] = [];
  for (const d of devices) {
    if (d.state !== "booted") continue;
    if (d.boot_age_seconds === undefined) {
      kept.push({ device: d, why: "boot_unknown" });
      continue;
    }
    const boot = received - d.boot_age_seconds * 1000;
    const why: KeptReason | undefined =
      boot < window.start - BOOT_MARGIN_MS
        ? "before_run"
        : window.end !== undefined && boot > window.end + AFTER_END_MS
          ? "after_run"
          : live.some((start) => start - BOOT_MARGIN_MS <= boot)
            ? "live_run"
            : undefined;
    if (why) kept.push({ device: d, why });
    else mine.push(d);
  }
  return { mine, kept };
}

type Tracked = { project: string; run: string; machine: string };
type Retry = { attempts: number; next: number; reason: string };
type State =
  | { kind: "live" }
  | { kind: "done" }
  | { kind: "pending" | "expired"; run: Run; end: number };

const holdsIos = (run: Run) =>
  !!run.resource_keys?.includes(IOS_SIMULATOR_RESOURCE);
const startOf = (run: Run) =>
  run.started_at ? Date.parse(run.started_at) : Number.NaN;
const endOf = (run: Run) =>
  Date.parse(run.finished_at ?? run.queue_entered_at ?? run.started_at ?? "");

export class IosSimulators {
  /** Runs (any project) that held the simulator and are not settled. */
  private readonly tracked = new Map<string, Tracked>();
  /** `project\0run\0started_at` whose cleanup is recorded. */
  private readonly settled = new Set<string>();
  private readonly retries = new Map<string, Retry>();
  private readonly inflight = new Map<string, Promise<void>>();
  private scanned = false;
  constructor(
    private readonly store: Store,
    private readonly probe: IosSimulatorProbe | undefined,
    private readonly options: IosSimulatorOptions = {},
  ) {}
  private get holdMs() {
    return this.options.holdMs ?? DEFAULT_IOS_SIMULATOR_HOLD_MS;
  }
  /** Once per process: Runs that held the simulator before a restart. */
  private scan(now: number) {
    if (this.scanned) return;
    this.scanned = true;
    const rows = this.store.database
      .prepare(
        "SELECT r.project_id AS project, r.doc AS doc, a.machine_id AS machine FROM runs r JOIN assignments a ON a.project_id=r.project_id AND a.id=r.assignment_id WHERE r.doc LIKE ?",
      )
      .all(`%"${IOS_SIMULATOR_RESOURCE}"%`) as {
      project: string;
      doc: string;
      machine: string;
    }[];
    for (const row of rows)
      this.track(row.project, JSON.parse(row.doc) as Run, row.machine, now);
  }
  private track(project: string, run: Run, machine: string, now: number) {
    if (!holdsIos(run)) return;
    const key = `${project}\0${run.id}`;
    if (this.tracked.has(key)) return;
    // Ended long ago (before this process saw it): nothing to hold now.
    if (
      run.started_at &&
      !runOccupiesSlot(run) &&
      ["completed", "failed", "cancelled"].includes(run.status) &&
      now - endOf(run) > 2 * this.holdMs
    )
      return;
    this.tracked.set(key, { project, run: run.id, machine });
  }
  private runDoc(project: string, run: string): Run | undefined {
    const row = this.store.database
      .prepare("SELECT doc FROM runs WHERE project_id=? AND id=?")
      .get(project, run) as { doc: string } | undefined;
    return row ? (JSON.parse(row.doc) as Run) : undefined;
  }
  private settledKey(project: string, run: Run) {
    return `${project}\0${run.id}\0${run.started_at ?? ""}`;
  }
  private recorded(project: string, run: Run) {
    const key = this.settledKey(project, run);
    if (this.settled.has(key)) return true;
    const found = !!this.store.database
      .prepare(
        "SELECT 1 FROM events WHERE project_id=? AND type=? AND json_extract(doc,'$.payload.run_id')=? AND json_extract(doc,'$.payload.started_at')=? LIMIT 1",
      )
      .get(project, RELEASED, run.id, run.started_at ?? "");
    if (found) this.settled.add(key);
    return found;
  }
  /** Where a tracked Run stands now. */
  private state(t: Tracked, now: number): State {
    const run = this.runDoc(t.project, t.run);
    if (!run || !holdsIos(run)) return { kind: "done" };
    // Never started: nothing booted yet, and nothing ever will once ended.
    if (!run.started_at)
      return ["completed", "failed", "cancelled"].includes(run.status)
        ? { kind: "done" }
        : { kind: "live" };
    const ended =
      ["completed", "failed", "cancelled", "queued"].includes(run.status) &&
      !runOccupiesSlot(run) &&
      !unfinishedBellAttempts(this.store.database, t.project).some(
        (b) => b.run_id === run.id,
      );
    if (!ended) return { kind: "live" };
    if (this.recorded(t.project, run)) return { kind: "done" };
    const end = endOf(run);
    return {
      kind:
        Number.isFinite(end) && now - end >= this.holdMs
          ? "expired"
          : "pending",
      run,
      end: Number.isFinite(end) ? end : now,
    };
  }
  /** Start times of the project's live simulator Runs on the machine. */
  private liveStarts(
    project: string,
    machine: string,
    except: string,
    now: number,
  ) {
    const starts: number[] = [];
    for (const t of this.tracked.values()) {
      if (t.project !== project || t.machine !== machine || t.run === except)
        continue;
      const run = this.runDoc(t.project, t.run);
      if (run && this.state(t, now).kind === "live")
        starts.push(run.started_at ? startOf(run) : Number.NEGATIVE_INFINITY);
    }
    return starts;
  }
  /**
   * The wait reason while an ended Run's simulators on this machine are not
   * confirmed closed, for a Run that needs `ios.simulator`.
   */
  blocked(machine: string, keys: readonly string[], now: string) {
    if (!keys.includes(IOS_SIMULATOR_RESOURCE) || !this.probe) return;
    const at = Date.parse(now);
    this.scan(at);
    for (const t of this.tracked.values())
      if (t.machine === machine && this.state(t, at).kind === "pending")
        return IOS_SIMULATOR_WAIT_REASON;
  }
  /** C-943: free simulator units (0 while a cleanup holds the slot). */
  freeCount(machine: string, key: string, now: string) {
    if (key !== IOS_SIMULATOR_RESOURCE || !this.probe) return undefined;
    return this.blocked(machine, [key], now) ? 0 : undefined;
  }
  /** Start `reconcile` in the background, one pass per project at a time. */
  kick(project: string, clock: () => string) {
    if (!this.probe || this.inflight.has(project)) return;
    const work = this.reconcile(project, clock)
      .catch(() => {
        // Retried on the next tick; the slot stays held meanwhile.
      })
      .finally(() => this.inflight.delete(project));
    this.inflight.set(project, work);
  }
  async idle() {
    await Promise.all(this.inflight.values());
  }
  /** Track the project's simulator Runs; close those that ended. */
  async reconcile(project: string, clock: () => string) {
    if (!this.probe) return;
    const at = Date.parse(clock());
    this.scan(at);
    this.store.uow.read((tx) => {
      for (const run of tx.runs.list(project)) {
        if (!holdsIos(run)) continue;
        const machine = tx.assignments.get(
          project,
          run.assignment_id,
        )?.machine_id;
        if (machine) this.track(project, run, machine, at);
      }
    });
    for (const [key, t] of [...this.tracked]) {
      if (t.project !== project) continue;
      const now = Date.parse(clock());
      const s = this.state(t, now);
      if (s.kind === "done") {
        this.tracked.delete(key);
        this.retries.delete(key);
        continue;
      }
      if (s.kind === "live") continue;
      if (s.kind === "expired") {
        this.settle(t, s.run, clock(), {
          result: "gave_up",
          reason: this.retries.get(key)?.reason ?? "未在时限内确认关闭",
        });
        continue;
      }
      if ((this.retries.get(key)?.next ?? 0) > now) continue;
      await this.close(t, s.run, s.end, clock);
    }
  }
  private retry(t: Tracked, reason: string, clock: () => string, detail = {}) {
    const key = `${t.project}\0${t.run}`;
    const prior = this.retries.get(key);
    const attempts = (prior?.attempts ?? 0) + 1;
    this.retries.set(key, {
      attempts,
      next:
        Date.parse(clock()) +
        Math.min(RETRY_MAX_MS, RETRY_MS * 2 ** (attempts - 1)),
      reason,
    });
    if (prior?.reason === reason) return;
    this.store.uow.run((tx) =>
      this.event(tx, t.project, PENDING, clock(), {
        machine: t.machine,
        run_id: t.run,
        reason,
        ...detail,
      }),
    );
  }
  private settle(
    t: Tracked,
    run: Run,
    at: string,
    detail: Record<string, string | number | boolean>,
  ) {
    const key = `${t.project}\0${t.run}`;
    this.store.uow.run((tx) => {
      const fresh = this.runDoc(t.project, t.run);
      // Started again meanwhile: that start is a new life, judged anew.
      if (fresh?.started_at !== run.started_at) return;
      if (this.recorded(t.project, run)) return;
      this.event(tx, t.project, RELEASED, at, {
        machine: t.machine,
        run_id: run.id,
        assignment_id: run.assignment_id,
        started_at: run.started_at ?? "",
        ...detail,
      });
    });
    this.settled.add(this.settledKey(t.project, run));
    this.retries.delete(key);
    this.tracked.delete(key);
  }
  private async close(t: Tracked, run: Run, end: number, clock: () => string) {
    const probe = this.probe;
    if (!probe) return;
    const listed = await probe({
      action: "list",
      project: t.project,
      machine: t.machine,
      generation: randomUUID(),
    });
    if (!listed) return this.retry(t, "目标不可达或未确认", clock);
    if (!listed.supported)
      return this.settle(t, run, clock(), { result: "unsupported" });
    const { mine, kept } = attributeSimulators(
      listed.devices,
      { start: startOf(run), end },
      this.liveStarts(t.project, t.machine, t.run, Date.parse(clock())),
      Date.parse(clock()),
    );
    const keptDetail = kept.length
      ? { kept: kept.map((k) => `${k.device.udid}:${k.why}`).join(",") }
      : {};
    if (!mine.length)
      return this.settle(t, run, clock(), {
        result: "none_found",
        closed: "",
        ...keptDetail,
      });
    const stopped = await probe(
      {
        action: "stop",
        project: t.project,
        machine: t.machine,
        generation: randomUUID(),
        devices: mine.map((d) => [d.udid, d.boot_age_seconds ?? null, false]),
      },
      listed.target,
    );
    if (!stopped) return this.retry(t, "目标不可达或未确认", clock);
    const outcomes = outcomeList(mine, stopped);
    const failed = outcomes.filter((o) => !iosSimulatorStopped(o.outcome));
    if (failed.length)
      return this.retry(t, "模拟器关闭失败", clock, {
        devices: describe(failed),
      });
    this.settle(t, run, clock(), {
      result: "closed",
      closed: outcomes
        .filter((o) => o.outcome === "shutdown")
        .map((o) => o.udid)
        .join(","),
      devices: describe(outcomes),
      ...keptDetail,
    });
  }
  /**
   * C-1029: the managed entry for host operations. By Assignment: shut down
   * the simulators booted during its ended Runs and delete those created
   * during them. By UDID: shut down and delete exactly those devices of the
   * account. A device booted during a live simulator Run of the project on
   * the machine is never touched (`in_use`). Undefined when the machine gave
   * no answer.
   */
  async stop(
    project: string,
    input: {
      readonly machine: string;
      readonly assignment?: Assignment;
      readonly udids?: readonly string[];
    },
    clock: () => string,
    requestedBy: string,
  ) {
    const probe = this.probe;
    if (!probe) return undefined;
    const { machine, assignment } = input;
    const udids = [...new Set(input.udids ?? [])].filter((u) => UDID.test(u));
    const windows = assignment
      ? this.windows(project, assignment.id, Date.parse(clock()))
      : [];
    const earliest = Math.min(...windows.map((w) => w.start));
    const listed = await probe({
      action: "list",
      project,
      machine,
      generation: randomUUID(),
      ...(Number.isFinite(earliest)
        ? {
            created_within:
              (Date.parse(clock()) - earliest + BOOT_MARGIN_MS) / 1000,
          }
        : {}),
    });
    if (!listed) return undefined;
    if (!listed.supported)
      return { machine_id: machine, supported: false, devices: [], kept: [] };
    const received = Date.parse(clock());
    this.scan(received);
    const live = this.liveStarts(project, machine, "", received);
    const inUse = (d: IosSimulatorDevice) =>
      d.state === "booted" &&
      (d.boot_age_seconds === undefined
        ? live.length > 0
        : live.some(
            (s) => s - BOOT_MARGIN_MS <= received - d.boot_age_seconds! * 1000,
          ));
    const chosen = new Map<
      string,
      { device?: IosSimulatorDevice; remove: boolean; basis: string }
    >();
    const kept: { udid: string; name: string; why: string }[] = [];
    for (const u of udids) {
      const device = listed.devices.find((d) => d.udid === u);
      if (device && inUse(device))
        kept.push({ udid: u, name: device.name, why: "in_use" });
      else
        chosen.set(u, {
          ...(device ? { device } : {}),
          remove: true,
          basis: "udid",
        });
    }
    for (const w of windows.filter((w) => w.end !== undefined)) {
      for (const d of listed.devices) {
        if (chosen.has(d.udid) || inUse(d)) continue;
        const created =
          d.created_age_seconds !== undefined &&
          received - d.created_age_seconds * 1000 >= w.start - BOOT_MARGIN_MS &&
          received - d.created_age_seconds * 1000 <=
            (w.end ?? received) + AFTER_END_MS;
        const booted =
          attributeSimulators([d], w, [], received).mine.length > 0;
        if (created || booted)
          chosen.set(d.udid, {
            device: d,
            remove: created,
            basis: created ? "created_in_run" : "booted_in_run",
          });
      }
    }
    for (const d of listed.devices)
      if (
        assignment &&
        !chosen.has(d.udid) &&
        !kept.some((k) => k.udid === d.udid) &&
        d.state === "booted" &&
        inUse(d) &&
        windows.some(
          (w) => attributeSimulators([d], w, [], received).mine.length,
        )
      )
        kept.push({ udid: d.udid, name: d.name, why: "in_use" });
    const stopped = chosen.size
      ? await probe(
          {
            action: "stop",
            project,
            machine,
            generation: randomUUID(),
            devices: [...chosen].map(([u, c]) => [
              u,
              c.device?.boot_age_seconds ?? null,
              c.remove,
            ]),
          },
          listed.target,
        )
      : undefined;
    if (chosen.size && !stopped) return undefined;
    const devices = [...chosen].map(([udid, c]) => ({
      udid,
      name: c.device?.name ?? "?",
      basis: c.basis,
      outcome: (stopped?.results.find((r) => r.udid === udid)?.outcome ??
        "failed") as IosSimulatorOutcome,
    }));
    if (devices.length)
      this.store.uow.run((tx) =>
        this.event(tx, project, HOST_OPS, clock(), {
          machine,
          requested_by: requestedBy,
          ...(assignment ? { assignment_id: assignment.id } : {}),
          devices: devices.map((d) => `${d.udid}:${d.outcome}`).join(","),
          left: devices.filter((d) => !iosSimulatorStopped(d.outcome)).length,
        }),
      );
    return { machine_id: machine, supported: true, devices, kept };
  }
  /** The Assignment's Runs on the machine (end undefined while live). */
  private windows(
    project: string,
    assignment: string,
    now: number,
  ): RunWindow[] {
    return this.store.uow.read((tx) =>
      tx.runs
        .list(project)
        .filter((r) => r.assignment_id === assignment && r.started_at)
        .map((r) => {
          const live =
            !["completed", "failed", "cancelled", "queued"].includes(
              r.status,
            ) || runOccupiesSlot(r);
          const end = endOf(r);
          return {
            start: startOf(r),
            ...(live ? {} : { end: Number.isFinite(end) ? end : now }),
          };
        }),
    );
  }
  private event(
    tx: StoreTransactionContext,
    project: string,
    type: string,
    at: string,
    payload: Record<string, string | number | boolean>,
  ) {
    tx.events.append(project, {
      id: tx.ids.nextEventId(),
      seq: tx.ids.nextEventSequence(project),
      actor: { kind: "system", project_id: project },
      type,
      created_at: at,
      payload,
    });
  }
}

function outcomeList(
  mine: readonly IosSimulatorDevice[],
  result: IosSimulatorProbeResult,
) {
  return mine.map((d) => ({
    udid: d.udid,
    name: d.name,
    outcome: (result.results.find((r) => r.udid === d.udid)?.outcome ??
      "failed") as IosSimulatorOutcome,
  }));
}
const describe = (rows: readonly { udid: string; outcome: string }[]) =>
  rows.map((r) => `${r.udid}:${r.outcome}`).join(",");
