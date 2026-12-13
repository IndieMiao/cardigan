import {
  contextRestartRecovery,
  contextSessionReplaced,
  humanRestartCommand,
} from "../context-restart-retry.js";
import type { HumanAction, WorkItem } from "../entities.js";
import { eventsOfType } from "../event-index.js";
import {
  HUMAN_ACTION_OPERATOR_NAME,
  isOperatorAction,
  isOperatorIdentity,
} from "../human-action-executor.js";
import { isAdminActor } from "../human-identity.js";
import type { HumanActionId } from "../ids.js";
import { highRiskCategories } from "../preferences.js";
import { extractReferences } from "../references.js";
import { remoteExitAction, remoteWorkerLosses } from "../remote-worker-loss.js";
import { transition } from "../transitions.js";
import { workerHelperAction } from "../worker-helper-action.js";
import {
  adminOnlyMessage,
  humanActionAdminOnlyReason,
  humanMayHandle,
} from "./admin-only.js";
import { type CommandDraft, ensure, text, unwrap } from "./core.js";
import { mergeContentDecisions } from "./human-decided-merge.js";
import { correctRemoteLoss } from "./remote-loss-recovery.js";
import { resolutionAttachments } from "./resolution-attachments.js";
import { queueResumedRun, resumeWork } from "./resumption.js";

export function humanOnlyAction(d: CommandDraft, action: HumanAction) {
  const card = action.card_id && d.card(action.card_id);
  return !!(
    action.blocks_merge ||
    action.prerequisite ||
    action.blocked_work_items.length ||
    (action.category && highRiskCategories.includes(action.category)) ||
    (action.requested_by === "system" &&
      eventsOfType(d.state.events, "human_action_requested").some((e) => {
        const p = e.payload as {
          human_action_id?: string;
          host_ops_action_id?: string;
          preparation_run_id?: string;
        };
        return (
          e.actor.kind === "system" &&
          e.actor.project_id === d.state.project_id &&
          p.human_action_id === action.id &&
          (p.host_ops_action_id || p.preparation_run_id)
        );
      })) ||
    card?.sensitive ||
    (card &&
      mergeContentDecisions(
        d.state.decisions,
        card,
        d.state.events,
        d.state.members,
      ).some((q) => q.category && highRiskCategories.includes(q.category)))
  );
}

/** Before category was persisted, deployment evidence waits used a system-only key. */
function legacyDeploymentEvidence(d: CommandDraft, action: HumanAction) {
  return (
    action.requested_by === "system" &&
    !action.card_id &&
    eventsOfType(d.state.events, "host_deployment_action_requested").some(
      (e) => {
        const p = e.payload as { human_action_id?: string; key?: string };
        return (
          e.actor.kind === "system" &&
          e.actor.project_id === d.state.project_id &&
          !e.card_id &&
          p.human_action_id === action.id &&
          /^deployment-evidence:[a-f0-9]{40}$/u.test(p.key ?? "")
        );
      },
    )
  );
}

/**
 * C-890: resolve a quick result key. A key replaces the free text, so passing
 * both, or a key the action does not offer, is refused. Without a key the
 * free text stays required.
 */
function quickResult(
  action: HumanAction,
  p: { readonly text?: string; readonly option?: string },
) {
  if (p.option === undefined) return undefined;
  ensure(
    p.text === undefined,
    "validation_failed",
    "快捷选项和自由文本只能二选一",
  );
  const chosen = action.quick_results?.find((q) => q.key === p.option);
  ensure(
    chosen,
    "validation_failed",
    `待办 ${action.id} 没有快捷选项 ${p.option}`,
  );
  return chosen;
}

/** All completion routes share the human-only fences, transition and audit. */
export function completeActionDraft(
  d: CommandDraft,
  p: {
    human_action_id: HumanActionId;
    /** Free-text result; omitted when `option` is chosen. */
    text?: string;
    /** C-890: a quick result key of this action instead of free text. */
    option?: string;
    /**
     * C-899: extra words the human adds to a chosen quick result; recorded as
     * "选项文字\n补充：…". Only with `option`.
     */
    supplement?: string;
    conclusion?: "exited" | "false_alarm" | "unconfirmed";
    attachments?: readonly string[];
    as_operator?: true;
  },
  helperVerified = false,
) {
  const action = d.get("human_actions", p.human_action_id);
  ensure(
    !isOperatorAction(action) ||
      // Host-observed resolutions (deployment, context usage) stay automatic.
      d.actor.kind === "system" ||
      (isAdminActor(d.actor)
        ? p.as_operator === true
        : d.actor.kind === "assignment" &&
          isOperatorIdentity(d.state, d.assignment)),
    "unauthorized",
    `交给${HUMAN_ACTION_OPERATOR_NAME}的待办只能由${HUMAN_ACTION_OPERATOR_NAME}的身份或带 --operator 的人类 CLI 结项；要由所有者处理请先改派给所有者`,
  );
  ensure(
    !workerHelperAction(d.state, action) || helperVerified,
    "illegal_transition",
    "请在 Needs You 确认并通过两项机器核验",
  );
  ensure(
    !remoteExitAction(d.state, action.id) || isAdminActor(d.actor),
    "unauthorized",
    "Only the human can confirm a remote worker exited",
  );
  ensure(
    d.actor.kind === "human" || !humanOnlyAction(d, action),
    "unauthorized",
    "阻塞、凭据或账号前置及五类交人事项只能由人结项",
  );
  // C-988 (ADR 0013 §7.2): the five categories, a credential or account
  // prerequisite and a sensitive card's actions are the administrator's; a
  // member completes the other actions, blocking ones included.
  const reason = humanActionAdminOnlyReason(
    { ...d.state, cards: d.list("cards") },
    action,
  );
  ensure(
    humanMayHandle(d.actor, reason),
    "unauthorized",
    adminOnlyMessage(reason),
  );
  ensure(
    d.actor.kind !== "assignment" ||
      action.triage !== "host" ||
      !!action.category ||
      legacyDeploymentEvidence(d, action),
    "unauthorized",
    "未分类主机待办须先核对原始请求，不能仅凭完成回帖结项",
  );
  // C-741: a failed automatic context restart is recovered only once its old
  // session has been replaced; marking it done alone keeps it open.
  const recovery = contextRestartRecovery(d.state.events, action.id);
  if (recovery && p.conclusion !== "unconfirmed") {
    const owner = d
      .list("assignments")
      .find((a) => a.id === recovery.assignment_id);
    const command = owner && humanRestartCommand(owner, d.state.project_id);
    ensure(
      contextSessionReplaced(d.list("assignments"), recovery),
      "illegal_transition",
      `${recovery.assignment_id} 的旧会话尚未替换，不能标记完成${command ? `；请先在主机上执行 ${command}，成功后本事项自动结项` : ""}`,
    );
  }
  const remote = remoteExitAction(d.state, action.id);
  ensure(
    remote
      ? ["exited", "false_alarm", "unconfirmed"].includes(p.conclusion ?? "")
      : !p.conclusion,
    "validation_failed",
    "失联待办须选择已退出、误报或无法确认，其他待办不适用",
  );
  if (p.conclusion === "false_alarm") {
    const request = d.state.events.findLast(
      (e) =>
        e.type === "human_action_requested" &&
        (e.payload as { human_action_id?: string }).human_action_id ===
          action.id,
    );
    const loss = remoteWorkerLosses(d.state.events).find(
      (l) =>
        l.action_id ===
        (request?.payload as { host_ops_action_id?: string })
          ?.host_ops_action_id,
    );
    ensure(loss, "stale_target", "Loss has been superseded");
    correctRemoteLoss(d, loss);
  }
  const chosen = quickResult(action, p);
  ensure(
    p.supplement === undefined || p.option !== undefined,
    "validation_failed",
    "补充文字只能和快捷选项一起提交；自由文字结项请直接写在结果里",
  );
  const supplement = p.supplement?.trim();
  const resultText = chosen
    ? supplement
      ? `${chosen.text}\n补充：${supplement}`
      : chosen.text
    : p.text;
  text(resultText, "result");
  if (action.card_id)
    ensure(
      d.card(action.card_id).status !== "cancelled" ||
        remoteExitAction(d.state, action.id),
      "illegal_transition",
      "已取消卡片的待办不能完成",
    );
  const attachments = resolutionAttachments(
    d,
    p.attachments,
    { kind: "human_action", id: action.id, card_id: action.card_id },
    "Attachment belongs to another card",
  );
  if (p.conclusion === "unconfirmed") {
    ensure(
      action.status === "open",
      "illegal_transition",
      "只能记录未结待办的核对结果",
    );
    const previous = action.result;
    if (
      previous?.conclusion === "unconfirmed" &&
      previous.text === resultText &&
      previous.attachments.length === attachments.length &&
      previous.attachments.every((id, i) => id === attachments[i])
    )
      return action;
    const pending: HumanAction = {
      ...action,
      result: {
        conclusion: p.conclusion,
        text: resultText,
        ...(chosen ? { option: chosen.key } : {}),
        attachments: [...attachments],
        at: d.now,
      },
    };
    d.put("human_actions", pending);
    d.emit(
      "remote_worker_exit_unconfirmed",
      action.card_id,
      { human_action_id: action.id, conclusion: p.conclusion },
      {
        type: "human_action",
        human_action_id: action.id,
        body: `无法确认旧进程退出：${resultText}`,
        ...(attachments.length ? { attachment_ids: [...attachments] } : {}),
      },
    );
    return pending;
  }
  const result: HumanAction = {
    ...action,
    status: unwrap(transition("human_action", action.status, "complete")),
    result: {
      ...(p.conclusion ? { conclusion: p.conclusion } : {}),
      text: resultText,
      ...(chosen ? { option: chosen.key } : {}),
      attachments: [...attachments],
      at: d.now,
    },
  };
  d.put("human_actions", result);
  const resumed: WorkItem[] = [];
  for (const id of action.blocked_work_items) {
    const item = d.work(id);
    if (["done", "cancelled"].includes(d.card(item.card_id).status)) continue;
    if (resumeWork(d, item)) resumed.push(item);
  }
  const event = d.emit(
    "human_action_completed",
    action.card_id,
    {
      human_action_id: action.id,
      ...(p.conclusion ? { conclusion: p.conclusion } : {}),
      ...(d.tool === "complete_host_action" && d.assignment
        ? { completed_by_host_assignment_id: d.assignment.id }
        : {}),
      ...(chosen ? { option: chosen.key } : {}),
      ...(d.actor.kind !== "human" ? { result: resultText } : {}),
      resume_work_items: resumed.map((item) => item.id),
    },
    {
      type: "human_action",
      body: resultText,
      human_action_id: action.id,
      refs: extractReferences(resultText),
      ...(attachments.length ? { attachment_ids: [...attachments] } : {}),
    },
  );
  for (const item of resumed) queueResumedRun(d, item, event);
  return result;
}
