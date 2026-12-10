import type { Clock, ProjectId } from "@cardigan/domain";
import {
  DEVICE_PRESENCE_INTERVAL_MS,
  DEVICE_PRESENCE_RECHECK_MS,
  DeviceRegistry,
  devicePresenceDue,
  MACHINE_CAPABILITY_INTERVAL_MS,
  type RuntimeTargets,
  syncDeviceActionsEverywhere,
} from "@cardigan/host";
import type { Store } from "@cardigan/store";
import { type LoopStartup, startTimerLoop } from "./loop.js";
import {
  hasOpenHelperAction,
  reconcileHelperActions,
  siblingHelperConfirmedAt,
} from "./reconcile-helper-actions.js";
import { MachineChecks } from "./web/machine-checks.js";
import type { MachineHost } from "./web/machine-host.js";

/**
 * C-764: how often to look for another project that confirmed the same helper
 * release on a shared machine. Only open confirmations with such a sibling are
 * rechecked; the regular patrol keeps its own interval.
 */
export const HELPER_SIBLING_FOLLOWUP_MS = 60 * 1000;
/** Follow-ups per sibling confirmation, spaced 1, 2, 4 and 8 rounds apart. */
export const HELPER_SIBLING_FOLLOWUP_ATTEMPTS = 4;
/** C-817: how often to look for device initializations a person requested. */
export const DEVICE_INIT_FOLLOWUP_MS = 60 * 1000;

export function startMachineCapabilityLoop(options: {
  readonly store: Store;
  readonly startup?: LoopStartup | undefined;
  readonly runtime: Pick<RuntimeTargets, "refreshMachine"> &
    Partial<Pick<RuntimeTargets, "refreshDevicePresence">>;
  /** C-841: how often enabled, unleased devices are checked between patrols. */
  readonly devicePresenceIntervalMs?: number;
  /** C-951: how often to look for devices waiting to be confirmed after a lease. */
  readonly devicePresenceRecheckMs?: number;
  readonly verification?: { host: MachineHost; clock: Clock };
  /** C-666: read a remote binding's directory usage after a passing check. */
  readonly usage?: (project: ProjectId, machine: string) => Promise<void>;
  readonly onError: (error: unknown) => void;
}) {
  const controller = new AbortController();
  const checks =
    options.verification &&
    new MachineChecks(
      options.store,
      options.verification.clock,
      controller.signal,
      options.verification.host,
    );
  // The patrol and the follow-ups never check machines at the same time.
  let queue: Promise<unknown> = Promise.resolve();
  const exclusive = (work: () => Promise<void>) => {
    const run = queue.then(work);
    queue = run.catch(() => {});
    return run;
  };
  /**
   * One project's view of one machine: refresh, then its own double check.
   * Returns whether the fresh check found the machine available.
   */
  const patrol = async (project: string, machine: string) => {
    const record = options.store.uow.read((tx) =>
      tx.machines.get(project, machine),
    );
    if (!record) return false;
    const { health } = await options.runtime.refreshMachine(project, machine, {
      signal: controller.signal,
    });
    // A dispatch pause is not a maintenance failure; the fresh double
    // check still has to prove that it was the only blocker.
    if (
      checks &&
      machine !== "local" &&
      (health?.available ||
        (record.status === "draining" &&
          health?.blockers.length === 1 &&
          health.blockers[0] === "machine_not_ready"))
    )
      await reconcileHelperActions(checks, project, machine);
    return health?.available === true;
  };
  const loop = startTimerLoop({
    startup: options.startup,
    signal: controller.signal,
    name: "machine-capabilities",
    initialDelayMs: options.startup ? 1000 : 0,
    intervalMs: MACHINE_CAPABILITY_INTERVAL_MS,
    // Tools may need several bounded probes. This is independent of dispatch.
    slowTickMs: MACHINE_CAPABILITY_INTERVAL_MS,
    onError: options.onError,
    tick: () =>
      exclusive(async () => {
        for (const project of options.store.listProjects()) {
          const machines = options.store.uow.read((tx) =>
            tx.machines.list(project.id),
          );
          for (const machine of machines) {
            if (controller.signal.aborted) return;
            let available = false;
            try {
              available = await patrol(project.id, machine.id);
            } catch {
              options.onError(new Error("Machine capability refresh failed"));
              continue;
            }
            // Read only through a helper the check just found reachable.
            if (
              options.usage &&
              machine.id !== "local" &&
              available &&
              !controller.signal.aborted
            )
              try {
                await options.usage(project.id, machine.id);
              } catch {
                options.onError(new Error("Worker usage observation failed"));
              }
          }
        }
      }),
  });
  // Keyed by project and machine; a newer sibling confirmation starts over.
  const followups = new Map<
    string,
    { signal: string; attempts: number; wait: number }
  >();
  const failing = new Set<string>();
  const followup =
    checks &&
    startTimerLoop({
      startup: options.startup,
      signal: controller.signal,
      name: "helper-sibling-followup",
      initialDelayMs: HELPER_SIBLING_FOLLOWUP_MS,
      intervalMs: HELPER_SIBLING_FOLLOWUP_MS,
      slowTickMs: MACHINE_CAPABILITY_INTERVAL_MS,
      onError: options.onError,
      tick: () =>
        exclusive(async () => {
          const seen = new Set<string>();
          for (const project of options.store.listProjects()) {
            const machines = options.store.uow.read((tx) =>
              tx.machines.list(project.id),
            );
            for (const { id: machine } of machines) {
              if (controller.signal.aborted) return;
              if (machine === "local") continue;
              const key = `${project.id}\0${machine}`;
              let signal: string | null;
              try {
                signal = hasOpenHelperAction(checks, project.id, machine)
                  ? siblingHelperConfirmedAt(checks, project.id, machine)
                  : null;
                failing.delete(key);
              } catch {
                // The regular patrol and Workbench recheck remain available.
                if (!failing.has(key))
                  options.onError(new Error("Helper sibling lookup failed"));
                failing.add(key);
                seen.add(key);
                continue;
              }
              if (!signal) continue;
              seen.add(key);
              let state = followups.get(key);
              if (state?.signal !== signal) {
                state = { signal, attempts: 0, wait: 0 };
                followups.set(key, state);
              }
              if (state.attempts >= HELPER_SIBLING_FOLLOWUP_ATTEMPTS) continue;
              if (state.wait > 0) {
                state.wait -= 1;
                continue;
              }
              state.attempts += 1;
              state.wait = 2 ** state.attempts - 1;
              try {
                await patrol(project.id, machine);
              } catch {
                options.onError(new Error("Helper sibling follow-up failed"));
              }
            }
          }
          for (const key of followups.keys())
            if (!seen.has(key)) followups.delete(key);
          for (const key of failing) if (!seen.has(key)) failing.delete(key);
        }),
    });
  // C-817: a device a person just enabled is initialized by a check of its
  // initializing project's account within a minute, not at the next patrol.
  const devices = startTimerLoop({
    startup: options.startup,
    signal: controller.signal,
    name: "device-init-followup",
    initialDelayMs: DEVICE_INIT_FOLLOWUP_MS,
    intervalMs: DEVICE_INIT_FOLLOWUP_MS,
    slowTickMs: MACHINE_CAPABILITY_INTERVAL_MS,
    onError: options.onError,
    tick: () =>
      exclusive(async () => {
        const now = new Date().toISOString();
        const registry = new DeviceRegistry(options.store);
        // Initializations no check could run fail with a reason (retryable).
        for (const machine of registry.expireInits(now))
          try {
            syncDeviceActionsEverywhere(options.store, machine, {
              now: () => new Date().toISOString(),
            });
          } catch {
            options.onError(new Error("Device to-do sync failed"));
          }
        const due = registry.dueInits(now);
        const targets = new Set(
          due.map((d) => `${d.init_project}\0${d.machine}`),
        );
        for (const target of targets) {
          if (controller.signal.aborted) return;
          const [project, machine] = target.split("\0") as [string, string];
          try {
            await patrol(project, machine);
          } catch {
            options.onError(new Error("Device initialization check failed"));
          }
        }
      }),
  });
  // C-841: an unplugged or deauthorized device stops being handed out within
  // a round of this, not at the next patrol. Only enabled devices no lease
  // holds are asked, one at a time; the patrol keeps everything else.
  const refreshPresence = options.runtime.refreshDevicePresence?.bind(
    options.runtime,
  );
  const presenceMs =
    options.devicePresenceIntervalMs ?? DEVICE_PRESENCE_INTERVAL_MS;
  const presence =
    refreshPresence &&
    startTimerLoop({
      startup: options.startup,
      signal: controller.signal,
      name: "device-presence",
      initialDelayMs: presenceMs,
      intervalMs: presenceMs,
      slowTickMs: MACHINE_CAPABILITY_INTERVAL_MS,
      onError: options.onError,
      tick: () =>
        exclusive(async () => {
          for (const project of options.store.listProjects()) {
            const machines = options.store.uow.read((tx) =>
              tx.machines.list(project.id),
            );
            for (const { id: machine } of machines) {
              if (controller.signal.aborted) return;
              try {
                await refreshPresence(project.id, machine, {
                  signal: controller.signal,
                });
              } catch {
                if (controller.signal.aborted) return;
                options.onError(new Error("Device presence check failed"));
              }
            }
          }
        }),
    });
  // C-951: a device whose lease just ended is not leased again before a
  // presence check has seen it; such machines are checked within seconds.
  // The key changes with every release, so a check without an answer is not
  // repeated before the regular round.
  const recheckMs =
    options.devicePresenceRecheckMs ?? DEVICE_PRESENCE_RECHECK_MS;
  const rechecked = new Map<string, string>();
  const recheck =
    refreshPresence &&
    startTimerLoop({
      startup: options.startup,
      signal: controller.signal,
      name: "device-presence-recheck",
      initialDelayMs: recheckMs,
      intervalMs: recheckMs,
      slowTickMs: MACHINE_CAPABILITY_INTERVAL_MS,
      onError: options.onError,
      tick: async () => {
        const due: [string, string, string][] = [];
        const seen = new Set<string>();
        for (const project of options.store.listProjects()) {
          const machines = options.store.uow.read((tx) =>
            tx.machines.list(project.id),
          );
          for (const { id: machine } of machines) {
            const at = `${project.id}\0${machine}`;
            seen.add(at);
            const key = devicePresenceDue(
              options.store,
              project.id,
              machine,
              new Date().toISOString(),
            );
            if (key && rechecked.get(at) !== key)
              due.push([project.id, machine, key]);
          }
        }
        for (const at of rechecked.keys())
          if (!seen.has(at)) rechecked.delete(at);
        if (!due.length) return;
        await exclusive(async () => {
          for (const [project, machine, key] of due) {
            if (controller.signal.aborted) return;
            rechecked.set(`${project}\0${machine}`, key);
            try {
              await refreshPresence(project, machine, {
                signal: controller.signal,
              });
            } catch {
              if (controller.signal.aborted) return;
              options.onError(new Error("Device presence check failed"));
            }
          }
        });
      },
    });
  return {
    done: Promise.all([
      loop.done,
      followup?.done,
      devices.done,
      presence?.done,
      recheck?.done,
    ]).then(() => {}),
    stop: async () => {
      controller.abort();
      await Promise.all([
        loop.stop(),
        followup?.stop(),
        devices.stop(),
        presence?.stop(),
        recheck?.stop(),
      ]);
    },
  };
}
