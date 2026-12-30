import type { Actor } from "./entities.js";
import { isAdminActor } from "./human-identity.js";

// C-329 / Q-618: human-approved lightweight safety inspection cadence.
export const DEFAULT_CHECK_RECOVERY_INSPECTION_MS = 300_000;
/** C-1114: retries double from the inspection interval up to this cap. */
export const DEFAULT_CHECK_RECOVERY_RETRY_CAP_MS = 30 * 60_000;
/** C-1114: processes still holding a residue this long go to host operations. */
export const DEFAULT_CHECK_RECOVERY_OCCUPIED_LIMIT_MS = 2 * 60 * 60_000;

export const CHECK_RECOVERY_STAGES = [
  "transport",
  "request",
  "lock",
  "repository_identity",
  "mounts",
  "target_identity",
  "absence",
  "registration",
  "inventory",
  "processes",
  "exclusion",
  "presence",
  "ownership",
  "removal",
] as const;
export interface CheckRecoveryOutcome {
  status: "cleaned" | "manual_attention" | "busy";
  reason:
    | "complete"
    | "occupied"
    | "unverified"
    | "locked"
    | "transport"
    | "exclusion_unproven";
  stage?: (typeof CHECK_RECOVERY_STAGES)[number];
  /** Authenticated, opaque existence evidence; never authority to delete. */
  evidence?: string;
  processes: { pid: number; state: string; wchan: string }[];
  /** C-1114: this inspection removed the residue before confirming absence. */
  removed?: true;
}
export type CheckRecoveryState =
  | "pending"
  | "manual_attention"
  | "cleaned"
  | "busy";

/** Evidence refreshes and diagnostic ordering are not business transitions. */
export function sameCheckRecoveryOutcome(
  a: CheckRecoveryOutcome | undefined,
  b: CheckRecoveryOutcome,
): boolean {
  const canonical = (v: CheckRecoveryOutcome) =>
    JSON.stringify({
      status: v.status,
      reason: v.reason,
      stage: v.stage,
      processes: [...v.processes].sort((x, y) => x.pid - y.pid),
    });
  return !!a && canonical(a) === canonical(b);
}

/**
 * C-1114: outcomes the host keeps retrying on its own (with backoff): a held
 * slot, a lost connection, live or churning processes, an interrupted removal
 * or a legacy clear snapshot. Identity, Git or mount mismatches stay manual.
 */
export function checkRecoveryRetryable(
  outcome: CheckRecoveryOutcome | undefined,
): boolean {
  if (!outcome) return false;
  if (outcome.status === "busy") return true;
  if (outcome.status !== "manual_attention") return false;
  if (
    ["occupied", "transport", "locked", "exclusion_unproven"].includes(
      outcome.reason,
    )
  )
    return true;
  return (
    outcome.reason === "unverified" &&
    ["transport", "processes", "removal", "absence", "ownership"].includes(
      outcome.stage ?? "",
    )
  );
}

/** C-1114: the delay before retry number `retries + 1`. */
export function checkRecoveryRetryDelay(
  baseMs: number,
  retries: number,
  capMs: number,
): number {
  const doubled = baseMs * 2 ** Math.min(Math.max(retries, 0), 20);
  return Math.max(baseMs, Math.min(capMs, doubled));
}

/** Private host operation or explicit human action; no Agent self-authorization. */
export function canRecheckRecovery(actor: Actor, project: string): boolean {
  return (
    actor.project_id === project &&
    (isAdminActor(actor) || actor.kind === "system")
  );
}
