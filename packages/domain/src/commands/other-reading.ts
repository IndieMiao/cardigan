import { decisionOptionOf, isDecisionOther } from "../decision-other.js";
import type {
  Card,
  Decision,
  Delivery,
  OtherAnswerReading,
  OtherAnswerReadingEntry,
} from "../entities.js";
import { appendEvents, eventsOfType } from "../event-index.js";
import { adminAuthored, isHumanAuthor } from "../human-identity.js";
import type { TimelineEntryId } from "../ids.js";
import { mergeBatches } from "../merge-batch.js";
import { transition } from "../transitions.js";
import { decisionAdminOnlyReason } from "./admin-only.js";
import { type CommandDraft, ensure, unwrap } from "./core.js";
import {
  clearDesignOther,
  designCard,
  recordDesignConclusion,
} from "./design-review.js";
import { resolveHumanCompletionReview } from "./human-completion.js";
import { latestMergeCheck } from "./merge-check-view.js";
import { supersedeCompletion } from "./merge-rework.js";

/**
 * C-1077 (FEY-C-69): an owner's free-text "其他" on a completion review is
 * carried out, not asked again. PM Office reads the words as one preset
 * option and the system applies it at once (a request to redo is "reject":
 * the author reworks with the words as the brief). The timeline quotes the
 * words; the owner may revise the reading, directly or in a later comment
 * PM Office cites, while its effect can still be undone.
 */
export interface OtherReadingInput {
  readonly option: string;
  /** How the words were read. */
  readonly rationale: string;
  /** The owner's own words; PM Office's are replaced by the recorded ones. */
  readonly raw_quote: string;
  /** The owner's later comment on the card a PM Office revision rests on. */
  readonly source_entry?: TimelineEntryId;
}

const MAX_TEXT = 2000;
const words = (value: unknown, label: string) => {
  ensure(
    typeof value === "string" && value.trim().length > 0,
    "validation_failed",
    `${label}不能为空`,
  );
  ensure(
    [...value.trim()].length <= MAX_TEXT,
    "validation_failed",
    `${label}最多 ${MAX_TEXT} 字`,
  );
  return value.trim();
};

const pmOffice = (d: CommandDraft) =>
  d.actor.kind === "assignment" &&
  d.actor.role_id === "pm" &&
  d.assignment?.scope === "standing" &&
  d.assignment.standing_mode !== "ops" &&
  d.actor.allowed_tools.includes("record_decision");

/** The owner's comment a revision rests on: theirs, on this card, after `after`. */
function ownerComment(
  d: CommandDraft,
  q: Decision,
  id: TimelineEntryId,
  after: string,
) {
  const timeline = [...d.state.timeline, ...d.timeline];
  const entry = timeline.find((e) => e.id === id);
  ensure(entry, "not_found", "引用的所有者评论不存在");
  ensure(
    entry.card_id === q.card_id &&
      entry.type === "comment" &&
      isHumanAuthor(entry.author) &&
      entry.on_behalf_of === undefined &&
      (!decisionAdminOnlyReason(d.state, q) ||
        adminAuthored(d.state, entry.author)),
    "validation_failed",
    "只认人本人在这张卡上发的评论，不认代理转述或其它身份的记录",
  );
  ensure(
    !entry.retracted &&
      !timeline.some((e) => e.supersedes === entry.id) &&
      entry.created_at >= after,
    "stale_target",
    "引用的评论已撤回、已被改写，或早于上一次归类",
  );
  return entry;
}

export function readOtherAnswer(
  d: CommandDraft,
  held: Decision,
  p: OtherReadingInput,
): Decision {
  ensure(
    held.trigger === "completion_review" &&
      held.kind === "approve" &&
      "delivery_id" in held.target &&
      !!held.card_id &&
      held.status === "resolved" &&
      isDecisionOther(held.resolution?.option),
    "illegal_transition",
    "other_reading 只用于所有者选了“其他”的完成验收拍板",
  );
  const person = d.actor.kind === "human";
  ensure(
    person || pmOffice(d),
    "forbidden_tool",
    "只有 PM Office 或所有者本人可以落实“其他”的回答",
  );
  const option = decisionOptionOf(held, p.option);
  ensure(
    option && !isDecisionOther(p.option),
    "validation_failed",
    `请选这个拍板里的一项：${held.options.map((o) => o.key).join("、")}`,
  );
  const note = words(p.rationale, "归类理由");
  const prior = held.other_reading;
  const resolution = held.resolution;
  ensure(resolution, "invariant_violation", "拍板缺少回答记录");
  // A PM Office revision rests on what the owner said about the last reading.
  ensure(
    person || !prior || p.source_entry !== undefined,
    "validation_failed",
    "改判须用 source_entry 引用所有者在上次归类之后的评论",
  );
  const source =
    p.source_entry === undefined
      ? undefined
      : ownerComment(d, held, p.source_entry, prior?.at ?? resolution.at);
  const quote = source
    ? source.body.trim()
    : person
      ? (p.raw_quote.trim() || note).slice(0, MAX_TEXT)
      : resolution.raw_quote;
  ensure(
    !prior || prior.option !== p.option,
    "validation_failed",
    `${held.id} 已经按“${option.description}”落实`,
  );
  const card = d.card(held.card_id);
  const delivery = d.get("deliveries", held.target.delivery_id);
  const entry: OtherAnswerReadingEntry = {
    option: p.option,
    note,
    raw_quote: quote,
    ...(source ? { source_entry_id: source.id } : {}),
    by: d.author,
    at: d.now,
  };
  const { previous: earlier, ...last } = prior ?? {};
  const reading: OtherAnswerReading = {
    ...entry,
    ...(prior
      ? { previous: [last as OtherAnswerReadingEntry, ...(earlier ?? [])] }
      : {}),
  };
  const next: Decision = { ...held, other_reading: reading };
  d.put("decisions", next);
  const before = prior ? decisionOptionOf(held, prior.option) : undefined;
  d.emit(
    "other_answer_read",
    card.id,
    {
      decision_id: held.id,
      delivery_id: delivery.id,
      option: p.option,
      ...(prior ? { previous_option: prior.option } : {}),
      raw_quote: quote,
      ...(source ? { source_entry_id: source.id } : {}),
    },
    {
      type: "status_change",
      decision_id: held.id,
      delivery_id: delivery.id,
      body: [
        prior
          ? `按你${source ? `在 ${source.id} ` : ""}的意见把 ${held.id} 改判为“${option.description}”（原归为“${before?.description ?? prior.option}”）：${option.impact}。`
          : person
            ? `${held.id} 按你的原话落实为“${option.description}”：${option.impact}。`
            : `按你在 ${held.id} 的原话归为“${option.description}”：${option.impact}。`,
        `原话：“${quote}”`,
        `理解：${note}`,
        ...(person ? [] : ["不对的话在卡上回复，可以撤回改判。"]),
      ].join("\n"),
      refs: [
        { kind: "decision", id: held.id },
        ...(source ? [{ kind: "timeline_entry" as const, id: source.id }] : []),
      ],
    },
  );
  if (!prior) {
    ensure(
      card.status === "review" &&
        delivery.status === "submitted" &&
        latestReview(d, card)?.id === held.id,
      "stale_target",
      "这份完成申请已变化或已有新的验收拍板，不能再按这条“其他”落实",
    );
    resolveHumanCompletionReview(d, next, p.option, { raw_quote: quote });
  } else if (prior.option === "reject") {
    undoReturn(d, card, delivery);
    resolveHumanCompletionReview(d, next, p.option, { raw_quote: quote });
  } else if (p.option === "reject")
    reopenPassed(d, card, next, delivery, quote);
  else {
    ensure(
      designCard(d, card) && ["awaiting_merge", "done"].includes(card.status),
      "illegal_transition",
      "这张卡的验收结论不能再改",
    );
    recordDesignConclusion(d, card, next, p.option);
  }
  if (p.option === "reject") clearDesignOther(d, d.card(card.id), held.id);
  return d.get("decisions", held.id);
}

/** The newest completion review on the card. */
const latestReview = (d: CommandDraft, card: Card) =>
  d
    .list("decisions")
    .filter((q) => q.card_id === card.id && q.trigger === "completion_review")
    .sort((a, b) => Number(a.id.slice(2)) - Number(b.id.slice(2)))
    .at(-1);

/** Withdraw a returned completion while the author has delivered nothing new. */
function undoReturn(d: CommandDraft, card: Card, delivery: Delivery) {
  ensure(
    delivery.status === "rejected" && card.status === "in_progress",
    "stale_target",
    "作者已经提交了新交付，原完成申请已作废，不能撤回退回；请在卡上说明怎么处理",
  );
  const producer = d.work(delivery.work_item_id);
  if (delivery.system_completion && producer.status !== "accepted") {
    ensure(
      producer.kind === "produce" &&
        ["changes_requested", "in_progress"].includes(producer.status),
      "stale_target",
      "作者的返工已经提交或卡在别的状态，不能撤回退回",
    );
    // in_progress / changes_requested → delivered → accepted: the same
    // product is current again; a rework Run still open sees it accepted.
    const delivered = d.move(producer, "rejection_withdrawn");
    d.put("work_items", d.move(delivered, "verifiers_passed"));
  }
  d.put("deliveries", {
    ...delivery,
    status: unwrap(
      transition("delivery", delivery.status, "rejection_withdrawn"),
    ),
  });
  d.put("cards", {
    ...card,
    status: unwrap(transition("card", card.status, "completion_submitted")),
  });
}

/** Return a passed completion that is still waiting for its merge. */
function reopenPassed(
  d: CommandDraft,
  card: Card,
  decision: Decision,
  delivery: Delivery,
  quote: string,
) {
  const events = appendEvents(d.state.events, d.events);
  ensure(
    card.status === "awaiting_merge" &&
      delivery.status === "accepted" &&
      !eventsOfType(events, "card_merged").some((e) => e.card_id === card.id) &&
      latestMergeCheck(events, card.id, delivery.id)?.status !== "running" &&
      !mergeBatches(events).some(
        (b) =>
          (b.status === "publishing" || b.check?.status === "running") &&
          !["published", "aborted", "resolved"].includes(b.status) &&
          b.members.some((m) => m.card_id === card.id),
      ),
    "illegal_transition",
    card.status === "done"
      ? "卡片已完成，不能再退回；需要修改请另开卡"
      : "这份完成申请已不在等待合并（或正在合并），不能退回",
  );
  const producer = d.work(delivery.work_item_id);
  if (producer.kind === "produce" && producer.status === "accepted")
    d.put("work_items", d.move(producer, "request_changes"));
  supersedeCompletion(d, card, delivery);
  const current = d.card(card.id);
  d.put("cards", {
    ...current,
    status: unwrap(transition("card", current.status, "request_changes")),
    // The conclusion it recorded (and a missing implementation card it
    // flagged) no longer stands.
    ...(current.design_outcome?.conclusion?.decision_id === decision.id
      ? {
          design_outcome: (({ conclusion: _, undecided, ...rest }) => ({
            ...rest,
            ...(undecided && undecided.decision_id !== decision.id
              ? { undecided }
              : {}),
            updated_by: d.author,
            updated_at: d.now,
          }))(current.design_outcome),
        }
      : {}),
  });
  d.emit("completion_reviewed", card.id, {
    decision_id: decision.id,
    delivery_id: delivery.id,
    verdict: "reject",
    rework_allowed: true,
    rework_note: quote,
    other_reading: true,
  });
}
