import type { Actor } from "../entities.js";
import type { GitConfigEntry } from "../git-port.js";
import type { AssignmentId } from "../ids.js";
import {
  type CommandPorts,
  type CommandState,
  command,
  ensure,
} from "./core.js";

/** C-888: config keys Git reads a commit's author or committer from. */
export const COMMIT_IDENTITY_CONFIG_KEY =
  /^(?:user|author|committer)\.(?:name|email)$/u;
export const GIT_IDENTITY_CLEARED_EVENT = "git_identity_cleared";
/** Bounds of one observation; the host clips values and drops extra lines. */
export const GIT_IDENTITY_CLEARED_LIMITS = { entries: 16, value: 200 } as const;

export interface GitIdentityCleanup {
  readonly assignment_id: AssignmentId;
  /** What the host removed from the shared clone's own config. */
  readonly entries: readonly GitConfigEntry[];
}

/**
 * C-888, system only: the host removed commit identity keys left in the
 * shared clone's config while preparing this Assignment's work item
 * worktree. Records a checkable finding on the card; the removal itself
 * already happened, so a released Assignment is recorded too.
 */
export function recordGitIdentityCleanup(
  state: CommandState,
  actor: Actor,
  p: GitIdentityCleanup,
  ports?: CommandPorts,
) {
  return command(state, actor, "record_git_identity_cleanup", ports, (d) => {
    ensure(
      Array.isArray(p.entries) &&
        p.entries.length > 0 &&
        p.entries.length <= GIT_IDENTITY_CLEARED_LIMITS.entries &&
        p.entries.every(
          (e) =>
            typeof e.key === "string" &&
            COMMIT_IDENTITY_CONFIG_KEY.test(e.key) &&
            typeof e.value === "string" &&
            e.value.length <= GIT_IDENTITY_CLEARED_LIMITS.value,
        ),
      "validation_failed",
      "Invalid Git identity cleanup observation",
    );
    const assignment = d.get("assignments", p.assignment_id);
    ensure(
      assignment.scope === "work_item",
      "validation_failed",
      "Git identity cleanup requires a work-item Assignment",
    );
    const item = d.get("work_items", assignment.work_item_id);
    const entries = p.entries.map((e) => ({ key: e.key, value: e.value }));
    const listed = entries
      .map((e) => `${e.key}=${JSON.stringify(e.value)}`)
      .join("、");
    d.emit(
      GIT_IDENTITY_CLEARED_EVENT,
      item.card_id,
      {
        assignment_id: assignment.id,
        work_item_id: item.id,
        machine_id: assignment.machine_id,
        entries,
      },
      {
        type: "system",
        body: `准备 ${assignment.id} 在 ${assignment.machine_id} 上的工作区时，从共享仓库配置里清掉了残留的提交身份：${listed}。提交作者由系统按当前指派注入，不再读这些配置。`,
        work_item_id: item.id,
      },
    );
    return true;
  });
}
