/**
 * C-1094: what a host ops finding is about. A machine-level finding is a fact
 * about the machine itself (its stray emulators, its disk, its link), the same for
 * every project bound to it, so one host ops handles it for all of them; a
 * project-level finding (dispatch stalls, lost sessions, this project's
 * sessions and launch warnings) stays with the project's own host ops.
 */
export type HostOpsScope = "machine" | "project";

/**
 * Diagnostics sections listing machine-level rows (`host_ops_read_diagnostics`):
 * an emulator outside every Run's slot is seen by each project sweeping the
 * machine. Orphan processes stay per project: each is attributed to one
 * project's Assignments and only that project's host ops may stop it.
 */
export const HOST_OPS_MACHINE_SECTIONS = ["unregistered_emulators"] as const;
export type HostOpsMachineSection = (typeof HOST_OPS_MACHINE_SECTIONS)[number];

export function hostOpsSectionScope(section: string): HostOpsScope {
  return (HOST_OPS_MACHINE_SECTIONS as readonly string[]).includes(section)
    ? "machine"
    : "project";
}

/**
 * Readiness items about the machine rather than the project's binding: the
 * volume, the link to the control host and the jump host. The MCP tunnel,
 * helpers, attachment tools and declared AVDs or simulators stay per project.
 */
export const MACHINE_READINESS_ITEMS = ["disk", "network", "jump"] as const;

export function readinessItemScope(key: string): HostOpsScope {
  return (MACHINE_READINESS_ITEMS as readonly string[]).includes(key)
    ? "machine"
    : "project";
}

/** A project bound to the machine; `available` when its host ops can take work. */
export interface MachineHostOpsCandidate {
  readonly project_id: string;
  readonly available: boolean;
}

/**
 * The project whose host ops handles a machine's machine-level findings: the
 * designated project when it is bound and available, otherwise the next
 * available bound project in the given order. None available: undefined, and
 * every project keeps handling its own rows as before.
 */
export function machineHostOpsOwner(
  candidates: readonly MachineHostOpsCandidate[],
  preferred: string,
): string | undefined {
  return (
    candidates.find((c) => c.project_id === preferred && c.available) ??
    candidates.find((c) => c.available)
  )?.project_id;
}
