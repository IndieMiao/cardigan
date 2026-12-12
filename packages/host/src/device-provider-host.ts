import type { DeviceObservation, DeviceProviderPort } from "@cardigan/domain";
import type { ExecutionConfig } from "@cardigan/runtime-herdr";
import type { CapabilityProbe } from "./machine-capability-probe.js";

/** C-813: the host's handle on one machine for a device listing. */
export interface HostDeviceTarget {
  readonly execution: ExecutionConfig;
  readonly os: string;
  /** Runs host-supplied argv as the project account (bounded time/output). */
  readonly probe: CapabilityProbe;
  readonly signal?: AbortSignal;
}

export interface HostDeviceProvider
  extends DeviceProviderPort<HostDeviceTarget> {
  /**
   * The device is used through the Run's own adb server: the machine's
   * `adb_slots` must include this type, and the lease is released only after
   * the holder's slot has been closed.
   */
  readonly needs_adb_slot?: true;
  /**
   * C-833: which of these local adb server ports holds the device (an
   * initialization that does not see it then names the holder). C-974: also
   * the process the operating system names as its exclusive holder.
   */
  holder?(
    target: HostDeviceTarget,
    device: { readonly type: string; readonly id: string },
    ports: readonly number[],
  ): Promise<
    { readonly port?: number; readonly owner?: HolderOwner } | undefined
  >;
  /**
   * C-841: whether one known device is there right now, touching only that
   * device (never one a Run holds, never another server's port). `missing`:
   * the check ran and did not see it; undefined: no answer (keep what is
   * known).
   */
  presence?(
    target: HostDeviceTarget,
    device: { readonly type: string; readonly id: string },
  ): Promise<DeviceObservation | "missing" | undefined>;
  /**
   * C-951: which of these devices are attached right now, read only from the
   * operating system's USB registry (no adb server is started, asked or
   * claimed), so a device a Run holds can be checked too. `false`: not on
   * USB, or on USB without its debugging interface. An id without an entry
   * or undefined: no answer (keep what is known).
   */
  attached?(
    target: HostDeviceTarget,
    devices: readonly { readonly type: string; readonly id: string }[],
  ): Promise<ReadonlyMap<string, boolean> | undefined>;
}

/** C-974: the process holding a device, from the operating system. */
export interface HolderOwner {
  readonly pid: number;
  readonly account: string;
  /** Runs as the project account the check ran as. */
  readonly own: boolean;
  readonly port?: number;
  /** `<Assignment>[.<Run>]` it belongs to (own processes only). */
  readonly session?: string;
}
