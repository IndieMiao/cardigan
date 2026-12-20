import {
  type Assignment,
  capabilityAlternatives,
  type FirstPreparation,
  isDeviceKey,
  type MachinePlacement,
  type MachineResources,
  unresolvedAlternatives,
  type WorktreePreparation,
} from "@cardigan/domain";
import type { Harness, LaunchConfig } from "@cardigan/roles";
import {
  readMachineObservationsInTransaction,
  type Store,
} from "@cardigan/store";
import { idleDevices } from "./device-leases.js";
import { DEVICE_TYPES } from "./device-providers.js";
import { observationFingerprint } from "./machine-capabilities.js";
import { listMachineReservations } from "./machine-reservations.js";
import { effectiveRunLimit, runCapacitySnapshot } from "./run-capacity.js";
import type { RunCapacityConfiguration } from "./run-capacity-config.js";
import { assignmentResourceKeys } from "./run-resources.js";
import { runtimeTargetBinding } from "./runtime-target-fingerprint.js";
import {
  loadRuntimeWorkers,
  matchesWorkerPlatform,
  type RuntimeWorker,
  runtimeWorkersPath,
} from "./runtime-workers-config.js";
import {
  workerCooldown,
  workerPreparationFailures,
} from "./worker-maintenance.js";
import { upgradeHeld, upgradeHold } from "./worker-upgrade-gate.js";
import {
  observedWorktreePreparation,
  readWorktreePreparation,
} from "./worktree-preparation.js";

/** Installed by server and standalone CLI; evaluated only during a new implicit assignment. */
export function configureMachinePlacement(
  store: Store,
  dataDir: string,
  env: NodeJS.ProcessEnv,
  limits: RunCapacityConfiguration,
  launchConfig: () => LaunchConfig | undefined,
) {
  store.setMachinePlacementReader((tx, project, now, profile, draft) => {
    const machines = tx.machines.list(project);
    const allowed = new Map<string, RuntimeWorker>();
    const hasRemote = machines.some((m) => m.id !== "local");
    if (hasRemote) {
      try {
        for (const worker of loadRuntimeWorkers(
          dataDir,
          runtimeWorkersPath(env),
        ))
          if (worker.project_id === project && worker.allow_remote_launch)
            allowed.set(worker.machine_id, worker);
      } catch {
        /* Invalid private configuration never authorizes a remote worker. */
      }
    }
    const preparation = allowed.size
      ? readWorktreePreparation(env, now, observedWorktreePreparation(store))
      : undefined;
    const { occupied, occupiedOwners, resourcesForMachine, projectUsage } =
      runCapacitySnapshot(
        store,
        tx,
        limits.resourcesForMachine,
        limits.projectQuota,
      );
    // Placement predicts demand; dispatch still admits these owners using physical slots only.
    const pending = new Map<string, number>();
    // C-716: the same prediction, restricted to this project, for its own quota.
    const pendingHere = new Map<string, number>();
    // C-826: and the resource slots those owners will claim when they start.
    const pendingSlots = new Map<string, Map<string, number>>();
    // C-850: and the devices they will take, per machine and device type.
    const pendingDevices = new Map<string, Map<string, number>>();
    for (const [p, holding] of occupiedOwners) {
      const work = p === project ? draft : undefined;
      const runs = work?.runs ?? tx.runs.list(p);
      const seen = new Set(runs.map((r) => r.assignment_id));
      const queued = new Set(
        runs.filter((r) => r.status === "queued").map((r) => r.assignment_id),
      );
      const closed = new Set(
        tx.cards
          .list(p)
          .filter((c) => c.status === "done" || c.status === "cancelled")
          .map((c) => c.id),
      );
      const items = new Map(
        (work?.work_items ?? tx.work_items.list(p)).map((w) => [w.id, w]),
      );
      for (const a of work?.assignments ?? tx.assignments.list(p)) {
        if (
          a.scope !== "work_item" ||
          a.external ||
          a.status !== "active" ||
          holding.has(a.id) ||
          (seen.has(a.id) && !queued.has(a.id))
        )
          continue;
        const item = items.get(a.work_item_id);
        if (
          item?.assignment_id !== a.id ||
          closed.has(item.card_id) ||
          !["todo", "ready", "in_progress", "changes_requested"].includes(
            item.status,
          )
        )
          continue;
        pending.set(a.machine_id, (pending.get(a.machine_id) ?? 0) + 1);
        let slots = pendingSlots.get(a.machine_id);
        if (!slots) {
          slots = new Map();
          pendingSlots.set(a.machine_id, slots);
        }
        const keys = assignmentResourceKeys(tx, p, a);
        for (const key of keys) slots.set(key, (slots.get(key) ?? 0) + 1);
        // C-850: a waiting `android.any` owner will take an idle device first.
        for (const type of DEVICE_TYPES)
          if (
            keys.some((k) => isDeviceKey(type, k)) ||
            unresolvedAlternatives(keys).some((k) =>
              capabilityAlternatives(k)?.includes(type),
            )
          ) {
            const devices = pendingDevices.get(a.machine_id) ?? new Map();
            devices.set(type, (devices.get(type) ?? 0) + 1);
            pendingDevices.set(a.machine_id, devices);
          }
        if (p === project)
          pendingHere.set(
            a.machine_id,
            (pendingHere.get(a.machine_id) ?? 0) + 1,
          );
      }
    }
    const projectQuota = (
      machine: string,
    ): Pick<MachinePlacement, "project_quota"> => {
      const quota = limits.projectQuota(machine, project);
      if (!quota) return {};
      const usage = projectUsage(project, machine);
      const resources = new Map(
        [...quota.resources].map(([key, limit]) => [
          key,
          { limit, occupied: usage.resources.get(key) ?? 0 },
        ]),
      );
      return {
        project_quota: {
          ...(quota.limit === undefined
            ? {}
            : {
                limit: {
                  limit: quota.limit,
                  occupied: usage.occupied + (pendingHere.get(machine) ?? 0),
                },
              }),
          ...(resources.size ? { resources } : {}),
        },
      };
    };
    let harness: Harness | undefined;
    if (hasRemote && profile) {
      try {
        harness = launchConfig()?.profiles[profile]?.harness;
      } catch {
        // Invalid private launch configuration must not authorize remote placement.
      }
    }
    return {
      harness,
      machines: new Map(
        machines.map((machine) => {
          const { id } = machine;
          const worker = allowed.get(id);
          const binding =
            worker && id !== "local"
              ? runtimeTargetBinding(worker).fingerprint
              : undefined;
          const observed = readMachineObservationsInTransaction(
            store,
            project,
            id,
            now,
            observationFingerprint(binding, machine),
          );
          const reserved = reservedByOthers(store, project, id, now);
          return [
            id,
            {
              ...(binding
                ? workerCooldown(store, project, id, binding, now)
                : {}),
              ...observed,
              ...(id !== "local" && upgradeHeld(store, project, id)
                ? {
                    health: {
                      status: "failed" as const,
                      blockers: [upgradeHold],
                      available: false,
                    },
                  }
                : {}),
              ...(worker && binding && preparation
                ? preparationFacts(
                    store,
                    worker,
                    binding,
                    preparation(worker),
                    draft?.assignments ?? tx.assignments.list(project),
                  )
                : {}),
              remote_binding: !worker
                ? "disabled"
                : matchesWorkerPlatform(machine, worker)
                  ? "allowed"
                  : "platform_mismatch",
              limit: effectiveRunLimit(
                store,
                id,
                limits.forMachine,
                limits.maxForMachine,
              ),
              occupied: (occupied.get(id) ?? 0) + (pending.get(id) ?? 0),
              pending_assignments: pending.get(id) ?? 0,
              resources: withPending(
                resourcesForMachine(id),
                pendingSlots.get(id),
              ),
              ...reserved,
              ...projectQuota(id),
              idle_devices: Object.fromEntries(
                DEVICE_TYPES.map((type) => [
                  type,
                  Math.max(
                    0,
                    idleDevices(
                      store,
                      project,
                      id,
                      type,
                      observed.health?.available
                        ? (observed.health.devices ?? [])
                        : [],
                      new Set(reserved.reserved),
                      observed.health?.available ? observed.health : undefined,
                    ) - (pendingDevices.get(id)?.get(type) ?? 0),
                  ),
                ]),
              ),
            } satisfies MachinePlacement,
          ];
        }),
      ),
    };
  });
}

/**
 * C-1060: a worker without any preparation evidence may take one automatic
 * first launch once its machine check passed (checked by the selection), as
 * long as the binding can record evidence, nothing of this project is already
 * placed there, and no worker-side preparation failed on this binding since.
 */
function preparationFacts(
  store: Store,
  worker: RuntimeWorker,
  binding: string,
  proof: WorktreePreparation,
  assignments: readonly Assignment[],
): Pick<MachinePlacement, "worktree_preparation" | "first_preparation"> {
  const { project_id, machine_id, execution } = worker;
  if (
    proof !== "missing" ||
    !execution.gitHelper ||
    !execution.fileHelper ||
    !execution.publication
  )
    return { worktree_preparation: proof };
  const first: FirstPreparation =
    workerPreparationFailures(store, project_id, machine_id, binding) > 0
      ? "failed"
      : assignments.some(
            (a) =>
              a.scope === "work_item" &&
              !a.external &&
              a.status === "active" &&
              a.machine_id === machine_id,
          )
        ? "in_flight"
        : "available";
  return { worktree_preparation: proof, first_preparation: first };
}

/** C-826: physical slot use plus the predicted claims of owners still waiting to start. */
function withPending(
  slots: MachineResources,
  pending: ReadonlyMap<string, number> | undefined,
): MachineResources {
  if (!pending?.size) return slots;
  return new Map(
    [...slots].map(([key, slot]) => [
      key,
      { limit: slot.limit, occupied: slot.occupied + (pending.get(key) ?? 0) },
    ]),
  );
}

/** C-826: resources another project's exclusive calendar reservation holds right now. */
function reservedByOthers(
  store: Store,
  project: string,
  machine: string,
  now: string,
): Pick<MachinePlacement, "reserved"> {
  const reserved = [
    ...new Set(
      listMachineReservations(store.database, { now, machine })
        .filter((r) => r.holder_project !== project && r.starts_at <= now)
        .map((r) => r.resource),
    ),
  ].sort();
  return reserved.length ? { reserved } : {};
}
