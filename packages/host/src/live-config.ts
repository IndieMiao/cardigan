import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import type {
  MergeGateConfiguration,
  ProjectMergeGate,
} from "./merge-gate-config.js";
import type { MergeGateExecutor } from "./merge-gate-executors.js";
import type { ProjectQuota } from "./project-quotas.js";
import type { RunCapacityConfiguration } from "./run-capacity-config.js";

/**
 * C-1040: merge-gate.yaml and run-capacity.yaml are re-read by a running
 * server, but only to ADD what it has not seen: a project (or machine, or
 * project quota) that is already in effect keeps the settings it started with
 * until the next restart, so in-flight checks and leases never change under
 * their feet. A candidate file that brings any new error is rejected as a
 * whole: nothing in it applies, the running configuration stays, and the
 * loader's own error text is reported.
 */
export type ConfigReload =
  | { readonly status: "unchanged" }
  | {
      readonly status: "applied";
      /** Projects or machines that took effect with this reload. */
      readonly added: readonly string[];
      /** Edits to entries already in effect; they wait for a restart. */
      readonly pending: readonly string[];
    }
  | { readonly status: "rejected"; readonly errors: readonly string[] };

export interface LiveConfig {
  /** Re-read when the file or the registered projects changed. */
  refresh(): Promise<ConfigReload>;
  /** Errors of the last rejected candidate; empty once a candidate applies. */
  readonly rejected: readonly string[];
}

/** Identity of a file version without reading it; `missing` when absent. */
export async function configFileStamp(file: string): Promise<string> {
  try {
    const s = await lstat(file, { bigint: true });
    return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs, s.mode, s.uid].join(
      ":",
    );
  } catch (error) {
    return `error:${(error as NodeJS.ErrnoException).code ?? "unknown"}`;
  }
}

const digest = (value: unknown) =>
  createHash("sha256")
    .update(
      JSON.stringify(value, (_key, v: unknown) =>
        v instanceof Map
          ? [...v.entries()]
          : v instanceof Set
            ? [...v]
            : typeof v === "function"
              ? undefined
              : v,
      ) ?? "",
    )
    .digest("hex");
const newErrors = (
  candidate: readonly string[],
  running: readonly string[],
): string[] => candidate.filter((error) => !running.includes(error));

export interface LiveProject {
  readonly id: string;
  readonly base_branch: string;
}

export type LiveMergeGateConfiguration = MergeGateConfiguration & LiveConfig;

/**
 * Wrap the merge gate loader. `load` reads the file for the given registered
 * projects; `projects` is asked on every refresh so that registering a project
 * whose section was already written makes it take effect.
 */
export async function liveMergeGateConfig(input: {
  readonly file: string;
  readonly projects: () => readonly LiveProject[];
  readonly load: (
    projects: readonly LiveProject[],
  ) => Promise<MergeGateConfiguration>;
}): Promise<LiveMergeGateConfiguration> {
  const stampOf = async (projects: readonly LiveProject[]) =>
    `${await configFileStamp(input.file)}|${JSON.stringify(
      [...projects]
        .map((p) => [p.id, p.base_branch])
        .sort(([a], [b]) => String(a).localeCompare(String(b))),
    )}`;
  const frozenProjects = new Map<string, ProjectMergeGate>();
  const frozenExecutors = new Map<string, MergeGateExecutor>();
  const freeze = (
    config: MergeGateConfiguration,
    projects: readonly LiveProject[],
  ): string[] => {
    const added: string[] = [];
    for (const { id } of projects) {
      if (frozenProjects.has(id)) continue;
      const settings = config.forProject(id);
      if (settings.status !== "enabled") continue;
      frozenProjects.set(id, settings);
      if (settings.executor && !frozenExecutors.has(settings.executor.name))
        frozenExecutors.set(settings.executor.name, settings.executor);
      added.push(id);
    }
    return added;
  };
  let projects = input.projects();
  let stamp = await stampOf(projects);
  let latest = await input.load(projects);
  let rejected: readonly string[] = [];
  freeze(latest, projects);
  // C-1067: host-wide like the frozen project sections; a change needs a restart.
  const githubProxy = latest.githubProxy;
  return {
    ...(githubProxy ? { githubProxy } : {}),
    get errors() {
      return latest.errors;
    },
    get rejected() {
      return rejected;
    },
    forProject: (project) =>
      frozenProjects.get(project) ?? latest.forProject(project),
    forExecutor: (name) =>
      frozenExecutors.get(name) ?? latest.forExecutor?.(name),
    refresh: async () => {
      const current = input.projects();
      // Taken before reading, so a write during the read is seen next time.
      const next = await stampOf(current);
      if (next === stamp) return { status: "unchanged" };
      const candidate = await input.load(current);
      stamp = next;
      // C-1046: a deleted project leaves the running configuration at once,
      // and an executor no project in effect uses any more goes with it.
      const registered = new Set(current.map((p) => p.id));
      for (const id of [...frozenProjects.keys()])
        if (!registered.has(id)) frozenProjects.delete(id);
      for (const name of [...frozenExecutors.keys()])
        if (
          ![...frozenProjects.values()].some(
            (p) => p.status === "enabled" && p.executor?.name === name,
          )
        )
          frozenExecutors.delete(name);
      const errors = newErrors(candidate.errors, latest.errors);
      if (errors.length) {
        rejected = errors;
        return { status: "rejected", errors };
      }
      const pending = [...frozenProjects]
        .filter(
          ([id, settings]) =>
            digest(settings) !== digest(candidate.forProject(id)),
        )
        .map(([id]) => id);
      rejected = [];
      latest = candidate;
      projects = current;
      return { status: "applied", added: freeze(latest, projects), pending };
    },
  };
}

export type LiveRunCapacityConfiguration = RunCapacityConfiguration &
  LiveConfig;

const MACHINE_FIELDS = [
  "forMachine",
  "resourcesForMachine",
  "policies",
  "adbSlots",
  "preferred",
  "maxForMachine",
  "displayNameForMachine",
] as const;
const machineDigest = (config: RunCapacityConfiguration, machine: string) =>
  digest(MACHINE_FIELDS.map((field) => config[field](machine)));

/**
 * Wrap the run capacity loader. A file that was invalid at startup stops all
 * automatic dispatch; once a valid version appears it applies in full. After
 * that only new machines and new project quotas are added; global timings and
 * machines or quotas already in effect wait for a restart. Live quota changes
 * remain `cardigan capacity quota` (database overrides, C-792).
 */
export async function liveRunCapacityConfig(input: {
  readonly file: string;
  readonly load: () => Promise<RunCapacityConfiguration>;
}): Promise<LiveRunCapacityConfiguration> {
  let stamp = await configFileStamp(input.file);
  let base = await input.load();
  let latest = base;
  let rejected: readonly string[] = [];
  /** Machine -> the configuration it was first seen in. */
  const machines = new Map<string, RunCapacityConfiguration>();
  const quotas = new Map<string, ProjectQuota | undefined>();
  const key = (machine: string, project: string) => `${machine}\0${project}`;
  const adopt = (config: RunCapacityConfiguration): string[] => {
    const added: string[] = [];
    for (const [machine, projects] of config.configured ?? []) {
      if (!machines.has(machine)) {
        machines.set(machine, config);
        added.push(machine);
      }
      for (const project of projects)
        if (!quotas.has(key(machine, project))) {
          quotas.set(
            key(machine, project),
            config.projectQuota(machine, project),
          );
          added.push(`${machine}/${project}`);
        }
    }
    return added;
  };
  const reset = (config: RunCapacityConfiguration) => {
    base = latest = config;
    machines.clear();
    quotas.clear();
    return adopt(config);
  };
  reset(base);
  const owner = (machine: string) => machines.get(machine) ?? latest;
  const live: LiveRunCapacityConfiguration = {
    get errors() {
      return base.errors;
    },
    get rejected() {
      return rejected;
    },
    get configured() {
      return new Map(
        [...machines.keys()].map((machine) => [
          machine,
          [...quotas.keys()]
            .filter((k) => k.startsWith(`${machine}\0`))
            .map((k) => k.slice(machine.length + 1)),
        ]),
      );
    },
    forMachine: (machine) => owner(machine).forMachine(machine),
    resourcesForMachine: (machine) =>
      owner(machine).resourcesForMachine(machine),
    policies: (machine) => owner(machine).policies(machine),
    adbSlots: (machine) => owner(machine).adbSlots(machine),
    preferred: (machine) => owner(machine).preferred(machine),
    maxForMachine: (machine) => owner(machine).maxForMachine(machine),
    displayNameForMachine: (machine) =>
      owner(machine).displayNameForMachine(machine),
    projectQuota: (machine, project) =>
      base.errors.length
        ? base.projectQuota(machine, project)
        : quotas.get(key(machine, project)),
    get queuedRecheckAfterMs() {
      return base.queuedRecheckAfterMs;
    },
    get queuedMigrateAfterMs() {
      return base.queuedMigrateAfterMs;
    },
    get queuedMigrationCooldownMs() {
      return base.queuedMigrationCooldownMs;
    },
    get queuedAssemblyHoldMs() {
      return base.queuedAssemblyHoldMs;
    },
    get scarceResources() {
      return base.scarceResources;
    },
    get inboxStallAfterMs() {
      return base.inboxStallAfterMs;
    },
    get inactiveCancelAfterMs() {
      return base.inactiveCancelAfterMs;
    },
    get scarceInactiveCancel() {
      return base.scarceInactiveCancel;
    },
    refresh: async () => {
      const next = await configFileStamp(input.file);
      if (next === stamp) return { status: "unchanged" };
      const candidate = await input.load();
      stamp = next;
      const errors = newErrors(candidate.errors, base.errors);
      if (errors.length) {
        rejected = errors;
        return { status: "rejected", errors };
      }
      rejected = [];
      if (base.errors.length)
        return { status: "applied", added: reset(candidate), pending: [] };
      const pending = [
        ...[...machines]
          .filter(
            ([machine, config]) =>
              machineDigest(config, machine) !==
              machineDigest(candidate, machine),
          )
          .map(([machine]) => machine),
        ...[...quotas]
          .filter(([k, quota]) => {
            const [machine = "", project = ""] = k.split("\0");
            return (
              digest(quota) !== digest(candidate.projectQuota(machine, project))
            );
          })
          .map(([k]) => k.replace("\0", "/")),
      ];
      latest = candidate;
      return { status: "applied", added: adopt(candidate), pending };
    },
  };
  return live;
}

/** Operator-facing lines for a reload result; the loader's errors verbatim. */
export function describeConfigReload(
  file: string,
  reload: ConfigReload,
): string[] {
  if (reload.status === "unchanged") return [];
  if (reload.status === "rejected")
    return [
      `${file} 的新内容有错误，整份未生效，继续使用原配置：${reload.errors.join("；")}`,
    ];
  return [
    ...(reload.added.length
      ? [`${file} 已重新读取，新增生效：${reload.added.join("、")}`]
      : []),
    ...(reload.pending.length
      ? [
          `${file} 里已生效的 ${reload.pending.join("、")} 有改动，要重启 server 才生效，运行中保持原配置`,
        ]
      : []),
  ];
}
