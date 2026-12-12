import { randomUUID } from "node:crypto";
import {
  type Assignment,
  chooseDevice,
  type DeviceHolder,
  type DeviceObservation,
  deviceEnabledFor,
  deviceHeldReason,
  deviceMatches,
  deviceResourceName,
  isDeviceKey,
  type Run,
  runOccupiesSlot,
  usableDevice,
} from "@cardigan/domain";
import {
  type MachineHealth,
  type ReadRepositories,
  readMachineObservationsInTransaction,
  type Store,
  type StoreTransactionContext,
  unfinishedBellAttempts,
} from "@cardigan/store";
import type { AdbSlotPolicy } from "./adb-slots.js";
import {
  DEVICE_PROVIDERS,
  type HostDeviceProvider,
} from "./device-providers.js";
import { DeviceRegistry } from "./device-registry.js";

/**
 * C-813: exclusive leases on single devices (`<type>:<id>`, capacity 1).
 *
 * A Run requiring a device type gets, in the same transaction as its other
 * resources, one device of the project's current machine check that no live
 * lease holds and no other project has reserved. A partial unique index keeps
 * any two live leases (across projects) off the same device. The lease ends
 * once the Run has ended and no launch of it is pending, and, for devices
 * used through adb, only after the Run's own adb slot has been closed.
 */
interface Row {
  generation: string;
  machine: string;
  type: string;
  device: string;
  project: string;
  assignment_id: string;
  run_id: Run["id"];
  acquired_at: string;
  released_at: string | null;
}
export interface DeviceLeaseDiagnostic {
  readonly type: string;
  readonly device: string;
  readonly project: string;
  readonly assignment_id: string;
  readonly run_id: string;
  readonly since: string;
}
type Config = { adbSlots(machine: string): AdbSlotPolicy | undefined };
/** Another project holds this `<type>:<id>` by reservation right now. */
export type ReservedElsewhere = (
  project: string,
  machine: string,
  resource: string,
  now: string,
) => boolean;

/**
 * The lease table exists. Fixtures that replay an older schema (upgrade
 * tests) run this code before the C-813 migration; nothing can be held then.
 */
function hasLeaseTable(store: Store) {
  return !!store.database
    .prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='machine_device_leases'",
    )
    .get();
}

/** Devices of a type some live lease on this machine holds (any project). */
export function heldDevices(store: Store, machine: string, type: string) {
  if (!hasLeaseTable(store)) return new Set<string>();
  return new Set(
    (
      store.database
        .prepare(
          "SELECT device FROM machine_device_leases WHERE machine=? AND type=? AND released_at IS NULL",
        )
        .all(machine, type) as { device: string }[]
    ).map((r) => r.device),
  );
}

/**
 * C-951: when each device of a type on this machine was last released (any
 * project). A lease handed over in the same dispatch pass that released the
 * previous one would otherwise go out on a listing nobody has confirmed since.
 */
export function lastDeviceReleases(
  store: Store,
  machine: string,
  type: string,
) {
  if (!hasLeaseTable(store)) return new Map<string, string>();
  return new Map(
    (
      store.database
        .prepare(
          "SELECT device, MAX(released_at) AS at FROM machine_device_leases WHERE machine=? AND type=? AND released_at IS NOT NULL GROUP BY device",
        )
        .all(machine, type) as { device: string; at: string }[]
    ).map((r) => [r.device, r.at]),
  );
}

/**
 * C-951: listed devices of a type no live lease holds whose presence has not
 * been confirmed since their last lease ended: still listed `in_use` (kept
 * only because a Run held it), or released after the listing's last device
 * check. They get no new lease until a presence check (or machine check) has
 * seen them again; the presence loop rechecks them within seconds.
 */
export function unconfirmedDevices(
  store: Store,
  machine: string,
  type: string,
  health: Pick<MachineHealth, "checked_at" | "devices_checked_at"> & {
    readonly devices?: readonly DeviceObservation[];
  },
  taken: ReadonlySet<string> = heldDevices(store, machine, type),
) {
  // The later of the machine check and the last presence write.
  const [confirmed = ""] = [health.checked_at, health.devices_checked_at ?? ""]
    .sort()
    .reverse();
  const released = lastDeviceReleases(store, machine, type);
  return new Set(
    (health.devices ?? [])
      .filter(
        (d) =>
          d.type === type &&
          !taken.has(d.id) &&
          (d.state === "in_use" || (released.get(d.id) ?? "") > confirmed),
      )
      .map((d) => d.id),
  );
}

/** Providers whose devices a presence check can confirm (C-841). */
const confirmable = (provider: HostDeviceProvider) => !!provider.presence;

/**
 * C-850: how many listed devices of a type on this machine a new Run of this
 * project could take now: usable, enabled for the project (C-817), held by
 * no live lease and not among `reserved` (resources another project holds by
 * reservation). The same filter `DeviceLeases` applies when it picks one.
 */
export function idleDevices(
  store: Store,
  project: string,
  machine: string,
  type: string,
  devices: readonly DeviceObservation[],
  reserved: ReadonlySet<string>,
  health?: Pick<MachineHealth, "checked_at" | "devices_checked_at">,
) {
  const taken = heldDevices(store, machine, type);
  const provider = DEVICE_PROVIDERS.find((p) => p.type === type);
  const unconfirmed =
    health && provider && confirmable(provider)
      ? unconfirmedDevices(store, machine, type, { ...health, devices }, taken)
      : new Set<string>();
  const registry = new DeviceRegistry(store);
  return devices.filter(
    (d) =>
      d.type === type &&
      usableDevice(d) &&
      !taken.has(d.id) &&
      !unconfirmed.has(d.id) &&
      deviceEnabledFor(registry.get(machine, d.type, d.id), project) &&
      !reserved.has(deviceResourceName(d.type, d.id)),
  ).length;
}

export class DeviceLeases {
  constructor(
    private readonly store: Store,
    private readonly config: Config,
    private readonly reservedElsewhere: ReservedElsewhere = () => false,
    private readonly providers: readonly HostDeviceProvider[] = DEVICE_PROVIDERS,
    /** C-974: what the sweep last saw holding a device outside the slots. */
    private readonly heldBy: (
      machine: string,
      id: string,
    ) => DeviceHolder | undefined = () => undefined,
  ) {}
  /** Providers these resource keys ask a device of. */
  required(keys: readonly string[]) {
    return this.providers.filter((p) =>
      keys.some((k) => isDeviceKey(p.type, k)),
    );
  }
  private held(project: string, run: string): Row[] {
    if (!hasLeaseTable(this.store)) return [];
    return this.store.database
      .prepare(
        "SELECT * FROM machine_device_leases WHERE project=? AND run_id=? AND released_at IS NULL ORDER BY type",
      )
      .all(project, run) as unknown as Row[];
  }
  private health(project: string, machine: string, now: string) {
    const health = readMachineObservationsInTransaction(
      this.store,
      project,
      machine,
      now,
    ).health;
    return health?.available ? health : undefined;
  }
  private observed(project: string, machine: string, now: string) {
    return this.health(project, machine, now)?.devices ?? [];
  }
  /** Held devices and (C-951) listed devices not confirmed since their last lease. */
  private unavailable(
    project: string,
    machine: string,
    provider: HostDeviceProvider,
    now: string,
  ) {
    const taken = heldDevices(this.store, machine, provider.type);
    const health = confirmable(provider)
      ? this.health(project, machine, now)
      : undefined;
    const unconfirmed = health
      ? unconfirmedDevices(this.store, machine, provider.type, health, taken)
      : new Set<string>();
    return { taken, unconfirmed, all: new Set([...taken, ...unconfirmed]) };
  }
  private choose(
    project: string,
    machine: string,
    provider: HostDeviceProvider,
    keys: readonly string[],
    now: string,
  ): DeviceObservation | undefined {
    return chooseDevice(
      provider.type,
      this.candidates(project, machine, provider, now),
      keys,
      this.unavailable(project, machine, provider, now).all,
    );
  }
  /**
   * C-951: why no device of this provider can be handed out, when the reason
   * is that the device is not (or not yet again) confirmed present. A device
   * some live lease holds keeps the generic wait.
   */
  private absence(
    project: string,
    machine: string,
    provider: HostDeviceProvider,
    keys: readonly string[],
    now: string,
  ) {
    const health = this.health(project, machine, now);
    if (
      !health ||
      health.capability_failures?.some((f) => f.key === provider.type)
    )
      return undefined;
    const { taken, unconfirmed } = this.unavailable(
      project,
      machine,
      provider,
      now,
    );
    const listed = health.devices ?? [];
    const seen = (id: string) =>
      listed.find((d) => d.type === provider.type && d.id === id);
    const model = (id: string, registered?: string): DeviceObservation => {
      const known = seen(id)?.model ?? registered;
      return {
        type: provider.type,
        id,
        state: "available",
        ...(known ? { model: known } : {}),
      };
    };
    const matching = new DeviceRegistry(this.store)
      .list(machine)
      .filter(
        (r) =>
          r.type === provider.type &&
          deviceEnabledFor(r, project) &&
          !this.reservedElsewhere(
            project,
            machine,
            deviceResourceName(r.type, r.id),
            now,
          ) &&
          deviceMatches(model(r.id, r.model), keys),
      )
      .map((r) => r.id)
      .sort();
    if (!matching.length || matching.some((id) => taken.has(id)))
      return undefined;
    const waiting = matching.filter((id) => unconfirmed.has(id));
    if (waiting.length)
      return `${provider.label}：未确认设备在场（${waiting.join("、")}），等待在场检查`;
    const gone = matching.filter((id) => {
      const device = seen(id);
      return !device || !usableDevice(device);
    });
    if (gone.length === matching.length) {
      // C-974: still on USB but held by an adb server outside the slots.
      for (const id of gone) {
        const holder = this.heldBy(machine, id);
        if (holder)
          return `${provider.label}（${id}）：${deviceHeldReason(holder)}`;
      }
      return `${provider.label}：设备不在场（${gone.join("、")}），重新接好后自动恢复`;
    }
    return undefined;
  }
  /** Observed devices of this type enabled for the project and not reserved by another. */
  private candidates(
    project: string,
    machine: string,
    provider: HostDeviceProvider,
    now: string,
  ) {
    const registry = new DeviceRegistry(this.store);
    return this.observed(project, machine, now).filter(
      (d) =>
        d.type === provider.type &&
        // C-817: only devices a person enabled for this project.
        deviceEnabledFor(registry.get(machine, d.type, d.id), project) &&
        !this.reservedElsewhere(
          project,
          machine,
          deviceResourceName(d.type, d.id),
          now,
        ),
    );
  }
  /** adb device types this machine's adb slots hand out. */
  adbTypes(machine: string) {
    const policy = this.config.adbSlots(machine);
    return this.providers
      .filter((p) => p.needs_adb_slot && policy?.resources.has(p.type))
      .map((p) => p.type);
  }
  private unsupported(machine: string, provider: HostDeviceProvider) {
    if (
      provider.needs_adb_slot &&
      !this.config.adbSlots(machine)?.resources.has(provider.type)
    )
      return `${provider.label}：本机 adb_slots 未包含 ${provider.type}`;
  }
  /** A reason this Run cannot get its devices now, if any. */
  blocked(
    project: string,
    machine: string,
    keys: readonly string[],
    now: string,
    own?: { run: string },
  ) {
    const held = own ? this.held(project, own.run) : [];
    for (const provider of this.required(keys)) {
      const unsupported = this.unsupported(machine, provider);
      if (unsupported) return unsupported;
      if (held.some((r) => r.type === provider.type)) continue;
      if (!this.choose(project, machine, provider, keys, now))
        return (
          this.absence(project, machine, provider, keys, now) ??
          `${provider.label}：没有空闲的可用设备，等待释放或重新检查机器`
        );
    }
  }
  /**
   * C-943: `transient` when some required device type has a usable device
   * for this project that only a live lease holds; `persistent` when one has
   * none at all (offline, unlisted, not enabled, reserved, unsupported).
   */
  assemblyBlock(
    project: string,
    machine: string,
    keys: readonly string[],
    now: string,
  ): "transient" | "persistent" | undefined {
    let result: "transient" | undefined;
    for (const provider of this.required(keys)) {
      if (this.unsupported(machine, provider)) return "persistent";
      if (this.choose(project, machine, provider, keys, now)) continue;
      if (
        !chooseDevice(
          provider.type,
          this.candidates(project, machine, provider, now),
          keys,
          new Set(),
        )
      )
        return "persistent";
      result = "transient";
    }
    return result;
  }
  /**
   * C-943: ids of the devices of `key`'s type a new Run of this project with
   * these keys could take now (usable, enabled, unreserved, unleased,
   * matching every narrowing key); undefined when `key` names no device.
   */
  idle(
    project: string,
    machine: string,
    key: string,
    keys: readonly string[],
    now: string,
  ) {
    const provider = this.providers.find((p) => isDeviceKey(p.type, key));
    if (!provider || this.unsupported(machine, provider)) return undefined;
    const { all } = this.unavailable(project, machine, provider, now);
    return this.candidates(project, machine, provider, now)
      .filter(
        (d) =>
          usableDevice(d) &&
          !all.has(d.id) &&
          deviceMatches(d, keys.length ? keys : [key]),
      )
      .map((d) => d.id);
  }
  /** C-943: the device of `key`'s type a Run of this project with these keys would get now. */
  pick(
    project: string,
    machine: string,
    key: string,
    keys: readonly string[],
    now: string,
  ) {
    const provider = this.providers.find((p) => isDeviceKey(p.type, key));
    if (!provider || this.unsupported(machine, provider)) return undefined;
    return this.choose(project, machine, provider, keys, now)?.id;
  }
  /** Inside the claim transaction; a Run that already holds its devices keeps them. */
  acquire(
    tx: StoreTransactionContext,
    project: string,
    a: Assignment,
    run: Run,
    keys: readonly string[],
    now: string,
  ): DeviceObservation[] {
    const result: DeviceObservation[] = [];
    const held = this.held(project, run.id);
    for (const provider of this.required(keys)) {
      if (this.unsupported(a.machine_id, provider))
        throw new Error("设备配置不支持");
      const prior = held.find(
        (r) => r.type === provider.type && r.machine === a.machine_id,
      );
      if (prior) {
        result.push(this.device(project, prior, now));
        continue;
      }
      const device = this.choose(project, a.machine_id, provider, keys, now);
      if (!device) throw new Error("没有空闲设备");
      const generation = randomUUID();
      this.store.database
        .prepare(
          "INSERT INTO machine_device_leases (generation,machine,type,device,project,assignment_id,run_id,acquired_at) VALUES (?,?,?,?,?,?,?,?)",
        )
        .run(
          generation,
          a.machine_id,
          provider.type,
          device.id,
          project,
          a.id,
          run.id,
          now,
        );
      this.event(tx, project, "machine_device_acquired", now, {
        generation,
        machine: a.machine_id,
        resource: deviceResourceName(provider.type, device.id),
        assignment_id: a.id,
        run_id: run.id,
      });
      result.push(device);
    }
    return result;
  }
  /** What was last observed about a held device (the id at least). */
  private device(project: string, row: Row, now: string): DeviceObservation {
    return (
      this.observed(project, row.machine, now).find(
        (d) => d.type === row.type && d.id === row.device,
      ) ?? { type: row.type, id: row.device, state: "in_use" }
    );
  }
  /** The devices this Run's launch environment must name. */
  launchDevices(project: string, machine: string, run: string, now: string) {
    return this.held(project, run)
      .filter((r) => r.machine === machine)
      .map((r) => this.device(project, r, now));
  }
  /** Some Run of this Assignment has held a device (its session must not carry over). */
  heldBefore(project: string, assignment: string) {
    if (!hasLeaseTable(this.store)) return false;
    return !!this.store.database
      .prepare(
        "SELECT 1 FROM machine_device_leases WHERE project=? AND assignment_id=? LIMIT 1",
      )
      .get(project, assignment);
  }
  /** Every type this Run needs is held (relaunch and publication checks). */
  holds(project: string, run: string, keys: readonly string[]) {
    const held = this.held(project, run);
    return this.required(keys).every((p) =>
      held.some((r) => r.type === p.type),
    );
  }
  private event(
    tx: StoreTransactionContext,
    project: string,
    type: string,
    at: string,
    payload: Record<string, string>,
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
  /**
   * The Run ended (any way), no launch of it is pending (or it is gone), and
   * it holds no live adb slot any more: its own adb server, which may still
   * hold the device, has been closed.
   */
  private ended(tx: ReadRepositories, row: Row) {
    const run = tx.runs.get(row.project, row.run_id);
    const finished =
      !run ||
      (["completed", "failed", "cancelled", "queued"].includes(run.status) &&
        !runOccupiesSlot(run) &&
        !unfinishedBellAttempts(this.store.database, row.project).some(
          (b) => b.run_id === run.id,
        ));
    return (
      finished &&
      !this.store.database
        .prepare(
          "SELECT 1 FROM machine_adb_slots WHERE project=? AND run_id=? AND released_at IS NULL LIMIT 1",
        )
        .get(row.project, row.run_id)
    );
  }
  /** Release leases of ended Runs (database only; no device action). */
  reconcile(project: string, clock: () => string) {
    if (!hasLeaseTable(this.store)) return;
    const due = this.store.database
      .prepare(
        "SELECT * FROM machine_device_leases WHERE project=? AND released_at IS NULL",
      )
      .all(project) as unknown as Row[];
    if (!due.length) return;
    this.store.uow.run((tx) => {
      const at = clock();
      for (const row of due) {
        if (!this.ended(tx, row)) continue;
        if (
          !this.store.database
            .prepare(
              "UPDATE machine_device_leases SET released_at=? WHERE generation=? AND released_at IS NULL",
            )
            .run(at, row.generation).changes
        )
          continue;
        this.event(tx, project, "machine_device_released", at, {
          generation: row.generation,
          machine: row.machine,
          resource: deviceResourceName(row.type, row.device),
          run_id: row.run_id,
        });
      }
    });
  }
  /** Host diagnostics: who holds which device on this machine. */
  diagnostics(machine: string): DeviceLeaseDiagnostic[] {
    if (!hasLeaseTable(this.store)) return [];
    return (
      this.store.database
        .prepare(
          "SELECT * FROM machine_device_leases WHERE machine=? AND released_at IS NULL ORDER BY type, device",
        )
        .all(machine) as unknown as Row[]
    ).map((r) => ({
      type: r.type,
      device: r.device,
      project: r.project,
      assignment_id: r.assignment_id,
      run_id: r.run_id,
      since: r.acquired_at,
    }));
  }
}
