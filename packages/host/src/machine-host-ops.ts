import {
  type Assignment,
  type MachineHostOpsCandidate,
  machineHostOpsOwner,
} from "@cardigan/domain";
import type { ReadRepositories, Store } from "@cardigan/store";

/**
 * C-1094: the project whose host ops handles machine-level findings of every
 * machine it is bound to. Another bound project takes over while it is not
 * available (see `machineHostOpsOwner`).
 */
export const MACHINE_HOST_OPS_PROJECT_ENV = "CARDIGAN_MACHINE_HOST_OPS_PROJECT";
export const DEFAULT_MACHINE_HOST_OPS_PROJECT = "cardigan";

export function preferredMachineHostOpsProject(
  env: NodeJS.ProcessEnv = process.env,
): string {
  return (
    env[MACHINE_HOST_OPS_PROJECT_ENV]?.trim() ||
    DEFAULT_MACHINE_HOST_OPS_PROJECT
  );
}

/** An active, internal standing host ops whose session is not lost. */
const hostOpsAvailable = (assignments: readonly Assignment[]) =>
  assignments.some(
    (a) =>
      a.scope === "standing" &&
      a.role_id === "host_ops" &&
      a.status === "active" &&
      !a.external &&
      a.runtime_state !== "lost",
  );

/**
 * Every machine bound to an active project, with the project that handles its
 * machine-level findings (undefined when no bound project has host ops).
 * Projects are tried in registration order after the designated one.
 */
export function machineHostOpsOwners(
  store: Store,
  env?: NodeJS.ProcessEnv,
  /** The caller's open transaction; a nested one is not allowed. */
  open?: ReadRepositories,
): ReadonlyMap<string, string | undefined> {
  const preferred = preferredMachineHostOpsProject(env);
  const read = (tx: ReadRepositories) => {
    const bound = new Map<string, MachineHostOpsCandidate[]>();
    for (const { id } of store.activeProjects()) {
      const available = hostOpsAvailable(tx.assignments.list(id));
      for (const m of tx.machines.list(id)) {
        const list = bound.get(m.id) ?? [];
        list.push({ project_id: id, available });
        bound.set(m.id, list);
      }
    }
    return new Map(
      [...bound].map(([machine, candidates]) => [
        machine,
        machineHostOpsOwner(candidates, preferred),
      ]),
    );
  };
  return open ? read(open) : store.uow.read(read);
}

/** Whether `project` handles this machine's machine-level findings. */
export function handlesMachine(
  owners: ReadonlyMap<string, string | undefined>,
  project: string,
  machine: string,
): boolean {
  const owner = owners.get(machine);
  return owner === undefined || owner === project;
}

interface MachineRow {
  readonly project: string;
  readonly machine: string;
  readonly pid: number;
  readonly started?: string;
}

/**
 * C-1094: machine-level diagnostics rows (`HOST_OPS_MACHINE_SECTIONS`) as
 * `project` sees them. Rows of machines it handles come from every project,
 * one per process (its own row first); another project's row keeps only what
 * describes the process, not that project's Assignment or Run. Machines
 * another project handles are left out and named in `handled_by`.
 */
export function scopeMachineRows<T extends MachineRow>(
  rows: readonly T[],
  project: string,
  owners: ReadonlyMap<string, string | undefined>,
): {
  readonly rows: T[];
  readonly handled_by: { machine_id: string; project_id: string }[];
} {
  const handledBy = new Map<string, string>();
  const seen = new Set<string>();
  const kept: T[] = [];
  const ordered = [
    ...rows.filter((r) => r.project === project),
    ...rows.filter((r) => r.project !== project),
  ];
  for (const row of ordered) {
    const owner = owners.get(row.machine);
    if (owner !== undefined && owner !== project) {
      if (row.project === project) handledBy.set(row.machine, owner);
      continue;
    }
    // A machine nobody handles keeps the project's own rows only.
    if (owner === undefined && row.project !== project) continue;
    const key = `${row.machine}\0${row.pid}\0${row.started ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push(row.project === project ? row : foreignRow(row));
  }
  return {
    rows: kept,
    handled_by: [...handledBy].map(([machine_id, project_id]) => ({
      machine_id,
      project_id,
    })),
  };
}

function foreignRow<T extends MachineRow>(row: T): T {
  const {
    assignment_id: _assignment,
    run_id: _run,
    ...rest
  } = row as T & { assignment_id?: unknown; run_id?: unknown };
  return { ...rest, read_only: true } as unknown as T;
}
