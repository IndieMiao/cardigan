import type { Event, Run } from "../entities.js";
import { eventsOfType } from "../event-index.js";
import type { HumanActionId } from "../ids.js";
import { runById } from "../run-index.js";
import { transition } from "../transitions.js";
import { type CommandDraft, unwrap } from "./core.js";

const runNumber = (id: string) => Number(id.slice(2));

/**
 * C-1091: once a later Run of the same Assignment has started, the
 * preparation failure the system handed to a person has recovered by itself.
 * Close each such open system item, citing the start event as the basis.
 * Items that block work or were not raised by the system are left alone.
 */
export function settleRecoveredPreparationActions(
  d: CommandDraft,
  run: Run,
  started: Event,
): void {
  const system = { kind: "system", project_id: d.state.project_id } as const;
  for (const requested of eventsOfType(
    d.state.events,
    "human_action_requested",
  )) {
    const p = requested.payload as {
      human_action_id?: HumanActionId;
      preparation_run_id?: string;
    } | null;
    if (
      requested.actor.kind !== "system" ||
      !p?.human_action_id ||
      typeof p.preparation_run_id !== "string"
    )
      continue;
    const failed = runById(d.state.runs, p.preparation_run_id);
    if (
      !failed ||
      failed.assignment_id !== run.assignment_id ||
      !(runNumber(failed.id) < runNumber(run.id))
    )
      continue;
    const item = d
      .list("human_actions")
      .find((h) => h.id === p.human_action_id);
    if (
      item?.status !== "open" ||
      item.requested_by !== "system" ||
      item.blocked_work_items.length
    )
      continue;
    const text = `${failed.id} 的工作目录准备失败已自动恢复：同一指派的 ${run.id} 已开始运行（恢复依据：事件 ${started.id}），系统自动结项。`;
    d.put("human_actions", {
      ...item,
      status: unwrap(transition("human_action", item.status, "complete")),
      result: { text, attachments: [], at: d.now },
    });
    d.emit(
      "human_action_completed",
      item.card_id,
      {
        human_action_id: item.id,
        basis: "preparation_recovered",
        preparation_run_id: failed.id,
        recovered_run_id: run.id,
        recovery_event_id: started.id,
        result: text,
        resume_work_items: [],
      },
      {
        type: "human_action",
        author: "system",
        body: text,
        human_action_id: item.id,
      },
      system,
    );
  }
}
