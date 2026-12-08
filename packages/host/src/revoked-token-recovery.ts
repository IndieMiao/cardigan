import {
  type Assignment,
  type Clock,
  type Event,
  type HostOpsExecution,
  openRevokedTokenUses,
  type ProjectId,
  planRevokedTokenUse,
  type RevokedTokenUse,
  type Runtime,
  type RuntimeRef,
  recordRevokedTokenUse,
  settleRevokedTokenUse,
} from "@cardigan/domain";
import { loadCommandState, persistEffect } from "@cardigan/mcp-server";
import {
  recordNotification,
  type Store,
  unfinishedBellAttempts,
} from "@cardigan/store";

const system = (project: ProjectId) =>
  ({ kind: "system", project_id: project }) as const;

/**
 * C-923, endpoint side: record that a standing Assignment's revoked Token is
 * still in use. Refused quietly when it is not a standing session or the
 * Token was recorded before; returns whether a detection was written.
 */
export function recordRevokedTokenSighting(
  store: Store,
  clock: Clock,
  project: ProjectId,
  use: RevokedTokenUse,
): boolean {
  return store.uow.run((tx) => {
    const state = loadCommandState(tx, project);
    const effect = recordRevokedTokenUse(state, system(project), use, {
      clock,
      ids: tx.ids,
    });
    if (!effect.ok) return false;
    persistEffect(tx, project, effect.value);
    return true;
  });
}

/**
 * C-923, host side: settles open detections on the patrol tick. An old
 * terminal named by its launch record is released (force); a standing PM
 * whose own session is the one refused gets the system `pm restart`, which
 * proves the old terminal exited before the successor starts. Anything the
 * host cannot act on is recorded and handed to host operations.
 */
export class RevokedTokenRecovery {
  constructor(
    private store: Store,
    private clock: Clock,
    private runtime: Runtime,
    private signal: AbortSignal,
    /** False only when this host cannot stop the terminal (C-152). */
    private owns: (ref: RuntimeRef) => boolean = () => true,
  ) {}

  async tick(
    project: ProjectId,
    snapshot: (
      a: Assignment,
      p: ProjectId,
    ) => Promise<NonNullable<HostOpsExecution["snapshot"]>>,
  ) {
    const state = this.store.uow.read((tx) => loadCommandState(tx, project));
    for (const detection of openRevokedTokenUses(state)) {
      if (this.signal.aborted) return;
      const plan = planRevokedTokenUse(state, detection, this.clock.now());
      if (!plan) continue;
      const use = detection.payload as unknown as RevokedTokenUse;
      const a = state.assignments.find((v) => v.id === use.assignment_id);
      if (
        a &&
        unfinishedBellAttempts(this.store.database, project, a.id).length
      )
        continue;
      if (plan.action === "release_old_terminal") {
        if (!this.owns(plan.runtime_ref)) {
          this.settle(project, detection, {
            released: false,
            observation: "foreign_runtime",
          });
          continue;
        }
        const result = await this.runtime
          .release(plan.runtime_ref, { force: true })
          .catch(() => undefined);
        if (this.signal.aborted) return;
        const released =
          result?.ok === true || result?.error.code === "runtime_not_found";
        this.settle(project, detection, {
          released,
          ...(released
            ? {}
            : { observation: result?.error.code ?? "release_failed" }),
        });
        continue;
      }
      if (plan.action === "restart_session") {
        if (!a) continue;
        let launch: NonNullable<HostOpsExecution["snapshot"]>;
        try {
          launch = await snapshot(a, project);
        } catch {
          // Retried on the next patrol until the detection expires.
          continue;
        }
        if (this.signal.aborted) return;
        this.settle(project, detection, { snapshot: launch });
        continue;
      }
      this.settle(project, detection, {});
    }
  }

  private settle(
    project: ProjectId,
    detection: Event,
    p: Omit<Parameters<typeof settleRevokedTokenUse>[2], "detection_id">,
  ) {
    this.store.uow.run((tx) => {
      const fresh = loadCommandState(tx, project);
      const effect = settleRevokedTokenUse(
        fresh,
        system(project),
        { detection_id: detection.id, ...p },
        { clock: this.clock, ids: tx.ids },
      );
      if (!effect.ok) return;
      persistEffect(tx, project, effect.value);
      const event = effect.value.data;
      const payload = event.payload as { action?: string; reason?: string };
      // Host operations follow up what the system could not settle itself.
      const unresolved =
        (payload.action === "none" &&
          payload.reason !== "assignment_inactive") ||
        (event.payload as { released?: boolean }).released === false;
      const ops = fresh.assignments.find(
        (o) =>
          o.scope === "standing" &&
          o.role_id === "host_ops" &&
          o.status === "active" &&
          !o.external,
      );
      if (unresolved && ops)
        recordNotification(this.store.database, {
          project_id: project,
          event_id: event.id,
          seq: event.seq,
          kind: "run_attention",
          at: event.created_at,
          recipient: { kind: "assignment", assignment_id: ops.id },
        });
    });
  }
}
