import { lstatSync } from "node:fs";
import { dirname, join } from "node:path";
import { runtimeWorkersPath } from "./runtime-workers-config.js";
import { readOnboardingYaml } from "./worker-onboarding-config.js";

/** The link thresholds a network check applies to one machine. */
export interface NetworkThresholds {
  readonly min_throughput_bytes_per_s: number;
  readonly max_rtt_ms: number;
  readonly payload_bytes: number;
}
export interface ReadinessConfig extends NetworkThresholds {
  readonly disk_min_free_bytes: number;
  /**
   * C-1053: per-machine network thresholds, keyed by the machine id of
   * runtime-workers.yaml; fields a machine leaves out are the global ones.
   */
  readonly machines: Readonly<Record<string, NetworkThresholds>>;
  readonly projects: Readonly<
    Record<
      string,
      {
        readonly android_avds: readonly string[];
        readonly ios_simulators: readonly string[];
      }
    >
  >;
}
const GIB = 1024 ** 3;
export const DEFAULT_READINESS_CONFIG: ReadinessConfig = Object.freeze({
  disk_min_free_bytes: 20 * GIB,
  min_throughput_bytes_per_s: 2_000_000,
  max_rtt_ms: 500,
  payload_bytes: 4 * 1024 * 1024,
  machines: Object.freeze({}),
  projects: Object.freeze({}),
});
const invalid = (): never => {
  throw new Error("Machine readiness configuration invalid");
};
function object(value: unknown, keys: readonly string[]) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return invalid();
  const raw = value as Record<string, unknown>;
  if (Object.keys(raw).some((k) => !keys.includes(k))) return invalid();
  return raw;
}
function number(value: unknown, min: number, max: number, fallback: number) {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !(value >= min && value <= max))
    return invalid();
  return value;
}
// Device names are echoed back by the worker; keep them to plain labels.
const DEVICE = /^[A-Za-z0-9][A-Za-z0-9 ._()-]{0,63}$/u;
function devices(value: unknown) {
  if (value === undefined) return [];
  if (
    !Array.isArray(value) ||
    value.length > 16 ||
    value.some((v) => typeof v !== "string" || !DEVICE.test(v))
  )
    return invalid();
  return [...new Set(value as string[])];
}
const ID = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/u;
const MIB = 1024 ** 2;
function network(value: unknown, base: NetworkThresholds): NetworkThresholds {
  const raw = object(value ?? {}, [
    "min_throughput_mb_s",
    "max_rtt_ms",
    "payload_mib",
  ]);
  return {
    min_throughput_bytes_per_s:
      number(
        raw.min_throughput_mb_s,
        0,
        10_000,
        base.min_throughput_bytes_per_s / 1e6,
      ) * 1e6,
    max_rtt_ms: number(raw.max_rtt_ms, 1, 60_000, base.max_rtt_ms),
    payload_bytes: Math.round(
      number(raw.payload_mib, 0, 64, base.payload_bytes / MIB) * MIB,
    ),
  };
}

/** The thresholds for one machine: its own entry, otherwise the global ones. */
export function networkThresholds(
  config: ReadinessConfig,
  machine: string,
): NetworkThresholds {
  const own = Object.hasOwn(config.machines, machine)
    ? config.machines[machine]
    : undefined;
  const { min_throughput_bytes_per_s, max_rtt_ms, payload_bytes } =
    own ?? config;
  return { min_throughput_bytes_per_s, max_rtt_ms, payload_bytes };
}

export function parseReadinessConfig(value: unknown): ReadinessConfig {
  if (value === undefined) return DEFAULT_READINESS_CONFIG;
  const raw = object(value, [
    "version",
    "disk_min_free_gib",
    "network",
    "machines",
    "projects",
  ]);
  if (raw.version !== 1) return invalid();
  const d = DEFAULT_READINESS_CONFIG;
  const global = network(raw.network, d);
  const machines = object(
    raw.machines ?? {},
    Object.keys((raw.machines as object | undefined) ?? {}),
  );
  if (Object.keys(machines).length > 64) return invalid();
  const projects = object(
    raw.projects ?? {},
    Object.keys((raw.projects as object | undefined) ?? {}),
  );
  if (Object.keys(projects).length > 64) return invalid();
  return {
    disk_min_free_bytes:
      number(raw.disk_min_free_gib, 0, 65536, d.disk_min_free_bytes / GIB) *
      GIB,
    ...global,
    machines: Object.fromEntries(
      Object.entries(machines).map(([id, entry]) => {
        if (!ID.test(id)) return invalid();
        const m = object(entry, ["network"]);
        return [id, network(m.network, global)];
      }),
    ),
    projects: Object.fromEntries(
      Object.entries(projects).map(([id, entry]) => {
        if (!ID.test(id)) return invalid();
        const p = object(entry, ["android_avds", "ios_simulators"]);
        return [
          id,
          {
            android_avds: devices(p.android_avds),
            ios_simulators: devices(p.ios_simulators),
          },
        ];
      }),
    ),
  };
}

/** C-1053: the last file content that parsed, per file path. */
const lastValid = new Map<string, ReadinessConfig>();

/**
 * Host-owned 0600 file beside runtime-workers.yaml, never project YAML. A bad
 * file never stops a check and is never applied in part: the last valid
 * content read from the same file keeps applying (the defaults when there was
 * none) and the patrol reports it.
 */
export function loadReadinessConfig(env: NodeJS.ProcessEnv = process.env): {
  readonly config: ReadinessConfig;
  readonly invalid: boolean;
  /** Set when an invalid file fell back to its last valid content. */
  readonly previous?: true;
} {
  const file = join(dirname(runtimeWorkersPath(env)), "machine-readiness.yaml");
  try {
    // Absent (including an absent configuration directory) means defaults, not a problem.
    if (!lstatSync(file, { throwIfNoEntry: false })) {
      lastValid.delete(file);
      return { config: DEFAULT_READINESS_CONFIG, invalid: false };
    }
    const config = parseReadinessConfig(readOnboardingYaml(file));
    lastValid.set(file, config);
    return { config, invalid: false };
  } catch {
    const previous = lastValid.get(file);
    return previous
      ? { config: previous, invalid: true, previous: true }
      : { config: DEFAULT_READINESS_CONFIG, invalid: true };
  }
}
