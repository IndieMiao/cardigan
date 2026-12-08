import type { Actor, Decision, WorkItem } from "../entities.js";
import type { DecisionId } from "../ids.js";
import { transition } from "../transitions.js";
import {
  type CommandPorts,
  type CommandState,
  command,
  ensure,
  text,
  unwrap,
} from "./core.js";
import { queueResumedRun, resumeWork } from "./resumption.js";

export interface WithdrawDecisionInput {
  readonly decision_id: DecisionId;
  readonly reason: string;
  /** Same-card decision that replaces this one; absent means a plain withdrawal. */
  readonly superseded_by?: DecisionId;
}

const STATUS_LABEL: Readonly<Record<Decision["status"], string>> = {
  open: "待拍",
  snoozed: "暂缓中",
  resolved: "已答复",
  provisional: "已暂定答复",
  withdrawn: "已撤回",
  superseded: "已被取代",
  revoked: "已撤销",
};

/** Raised by the control plane (validation, merge confirmation, cleanup...). */
export function systemRaisedDecision(q: Decision): boolean {
  return q.raised_by === "system" || q.trigger !== undefined;
}

/**
 * C-921: the standing PM withdraws a still-open decision, or marks it as
 * replaced by another decision on the same card. Only decisions raised by an
 * Agent or the human qualify; system-raised questions keep their own
 * lifecycle. The decision leaves Needs You and the card's open decisions, and
 * work it blocked resumes unless another open decision still holds it.
 */
export function withdrawDecision(
  state: CommandState,
  actor: Actor,
  p: WithdrawDecisionInput,
  ports: CommandPorts,
) {
  return command(state, actor, "withdraw_decision", ports, (d) => {
    ensure(
      actor.kind === "assignment" &&
        actor.role_id === "pm" &&
        d.assignment?.scope === "standing",
      "forbidden_tool",
      "只有常驻 PM 能撤回拍板或标为被取代",
    );
    text(p.reason, "reason");
    const q = d.get("decisions", p.decision_id);
    if (q.card_id) d.card(q.card_id);
    ensure(
      !systemRaisedDecision(q),
      "unauthorized",
      `${q.id} 是系统自动发起的拍板，不能撤回或标为被取代`,
    );
    ensure(
      q.status === "open",
      "illegal_transition",
      `${q.id} ${STATUS_LABEL[q.status]}，只有待拍的拍板能撤回或标为被取代`,
    );
    let replacement: Decision | undefined;
    if (p.superseded_by !== undefined) {
      ensure(
        p.superseded_by !== q.id,
        "validation_failed",
        "拍板不能被自己取代",
      );
      replacement = d.get("decisions", p.superseded_by);
      ensure(
        !!q.card_id && replacement.card_id === q.card_id,
        "validation_failed",
        `${replacement.id} 与 ${q.id} 不在同一张卡上，只能标为被同卡另一条拍板取代`,
      );
      ensure(
        !["withdrawn", "superseded", "revoked"].includes(replacement.status),
        "illegal_transition",
        `${replacement.id} ${STATUS_LABEL[replacement.status]}，不能用来取代其它拍板`,
      );
    }
    const next: Decision = {
      ...q,
      status: unwrap(
        transition(
          "decision",
          q.status,
          replacement ? "supersede" : "withdraw",
        ),
      ),
      ...(replacement ? { superseded_by: replacement.id } : {}),
    };
    d.put("decisions", next);
    const resumed: WorkItem[] = [];
    if (q.blocking)
      for (const id of new Set(q.affected_work_items)) {
        const item = resumeWork(d, d.work(id));
        if (item) resumed.push(item);
      }
    const cards = [
      ...new Set([...(q.card_id ? [q.card_id] : []), ...q.affected_cards]),
    ];
    const body = replacement
      ? `${q.id} 已被 ${replacement.id} 取代，不再需要答复。理由：${p.reason.trim()}`
      : `${q.id} 已撤回，不再需要答复。理由：${p.reason.trim()}`;
    for (const card of cards.length ? cards : [undefined]) {
      const unblocked = resumed.filter((w) => w.card_id === card);
      const event = d.emit(
        replacement ? "decision_superseded" : "decision_withdrawn",
        card,
        {
          decision_id: q.id,
          reason: p.reason.trim(),
          by: d.author,
          ...(replacement ? { superseded_by: replacement.id } : {}),
          resume_work_items: unblocked.map((w) => w.id),
        },
        {
          type: "system",
          decision_id: q.id,
          refs: [
            { kind: "decision", id: q.id },
            ...(replacement
              ? [{ kind: "decision" as const, id: replacement.id }]
              : []),
          ],
          body,
        },
      );
      for (const item of unblocked) queueResumedRun(d, item, event);
    }
    return next;
  });
}
