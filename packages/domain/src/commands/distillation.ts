import {
  DISTILLATION_DESIGN_CHECK_ROLES,
  DISTILLATION_KINDS,
  type DistillationMemoryFact,
  distillationDraftLines,
  distillationEffectiveLine,
  isDistillationOpen,
  DISTILLATION_LIMITS as LIMIT,
  openDistillation,
} from "../distillation.js";
import type {
  Actor,
  Card,
  CardDistillation,
  DistillationDoc,
  DistillationDraft,
  DistillationKind,
  DistillationMemoryRef,
} from "../entities.js";
import { isAdminActor } from "../human-identity.js";
import type {
  AttachmentId,
  CardId,
  ReviewId,
  TimelineEntryId,
} from "../ids.js";
import { isMemoryReviewer, validateMemoryKey } from "../memory.js";
import {
  type CommandDraft,
  type CommandPorts,
  type CommandState,
  command,
  ensure,
} from "./core.js";

/**
 * C-958 commands. The owner asks (`requestDistillation`) and decides
 * (`decideDistillation`); PM Office drafts and records the design check with
 * `post_comment.distillation` (`distillationCommentChange`). Memory itself is
 * outside CommandState: the host reads the named proposals through
 * `ports.memory_revisions` and, after the owner confirms, settles them in the
 * same transaction from the revision ids this command returns.
 */

const plain = (value: unknown, label: string, max: number): string => {
  ensure(
    typeof value === "string" && value.trim().length > 0,
    "validation_failed",
    `${label}不能为空`,
  );
  const trimmed = value.trim();
  ensure(
    [...trimmed].length <= max,
    "validation_failed",
    `${label}最多 ${max} 字`,
  );
  return trimmed;
};

const optionalPlain = (value: unknown, label: string, max: number): string =>
  value === undefined || value === null || value === ""
    ? ""
    : plain(value, label, max);

function texts(
  value: unknown,
  label: string,
  { min, max, each }: { min: number; max: number; each: number },
): string[] {
  ensure(
    Array.isArray(value) && value.length >= min && value.length <= max,
    "validation_failed",
    min > 0
      ? `${label}至少 ${min} 条、最多 ${max} 条`
      : `${label}须是列表（没有时传空列表），最多 ${max} 条`,
  );
  return [...new Set(value.map((v) => plain(v, label, each)))];
}

const isPmOffice = (d: CommandDraft) => isMemoryReviewer(d.assignment);

function putDistillation(
  d: CommandDraft,
  card: Card,
  next: CardDistillation,
): Card {
  const list = card.distillations ?? [];
  const updated: Card = {
    ...card,
    distillations: list.some((x) => x.number === next.number)
      ? list.map((x) => (x.number === next.number ? next : x))
      : [...list, next],
  };
  d.put("cards", updated);
  return updated;
}

function distillationOf(card: Card, number: unknown): CardDistillation {
  ensure(
    Number.isSafeInteger(number),
    "validation_failed",
    "请写明提炼编号 number",
  );
  const found = card.distillations?.find((x) => x.number === number);
  ensure(found, "not_found", `${card.id} 没有提炼 #${String(number)}`);
  return found;
}

// ------------------------------------------------------------------ request

export interface RequestDistillationParams {
  readonly card_id: CardId;
  /** One line from the owner, e.g. “提炼成全 app 的提交样式”. */
  readonly note?: string;
}

/** Only a human starts a distillation; one open distillation per card. */
export function requestDistillation(
  state: CommandState,
  actor: Actor,
  p: RequestDistillationParams,
  ports: CommandPorts,
) {
  return command(state, actor, "request_distillation", ports, (d) => {
    ensure(
      isAdminActor(d.actor),
      "unauthorized",
      "只有所有者可以发起提炼成规范",
    );
    const card = d.card(p.card_id);
    ensure(
      card.status !== "cancelled",
      "illegal_transition",
      "卡片已取消，不能提炼",
    );
    const open = openDistillation(card);
    ensure(
      !open,
      "illegal_transition",
      `${card.id} 已有进行中的提炼 #${open?.number}，处理完再发起`,
      open ? { number: open.number } : undefined,
    );
    const request = optionalPlain(p.note, "提炼要求", LIMIT.request);
    const number =
      Math.max(0, ...(card.distillations ?? []).map((x) => x.number)) + 1;
    const event = d.emit(
      "distillation_requested",
      card.id,
      { card_id: card.id, number, note: request },
      {
        type: "system",
        body: `所有者发起提炼成规范 #${number}${request ? `：${request}` : ""}。由 PM Office 整理草稿，所有者确认后生效。`,
      },
    );
    const entry = d.timeline.at(-1)?.id as TimelineEntryId;
    putDistillation(d, card, {
      number,
      status: "requested",
      request,
      requested_at: d.now,
      request_entry_id: entry,
      event_id: event.id,
      updated_at: d.now,
    });
    return { card_id: card.id, number, status: "requested" as const };
  });
}

// ------------------------------------------------------------ PM comments

export interface DistillationDraftInput {
  readonly kind: DistillationKind;
  readonly scope: string;
  readonly rule: string;
  readonly positive_examples: readonly string[];
  readonly negative_examples: readonly string[];
  readonly source_cards: readonly CardId[];
  readonly affected_pages: readonly string[];
  readonly memory: readonly DistillationMemoryRef[];
  readonly doc?: DistillationDoc;
  readonly images?: readonly AttachmentId[];
}

/** `post_comment.distillation`: PM Office's draft, or its UI design check. */
export type DistillationComment =
  | ({
      readonly step: "draft";
      readonly number: number;
    } & DistillationDraftInput)
  | {
      readonly step: "design_check";
      readonly number: number;
      /** A design director's passed review of this draft. */
      readonly review_id: ReviewId;
    };

const SHA = /^[0-9a-f]{7,40}$/u;

function memoryRefsOf(value: unknown): DistillationMemoryRef[] {
  ensure(
    Array.isArray(value) && value.length > 0 && value.length <= LIMIT.memory,
    "validation_failed",
    `草稿至少引用 1 条、最多 ${LIMIT.memory} 条项目记忆提议（key 和版本号 revision）`,
  );
  const keys = new Set<string>();
  return value.map((ref) => {
    const key = validateMemoryKey(ref?.key);
    ensure(key.ok, "validation_failed", key.ok ? "" : key.error.message);
    ensure(
      !keys.has(key.value),
      "validation_failed",
      `记忆 ${key.value} 重复引用`,
    );
    keys.add(key.value);
    ensure(
      Number.isSafeInteger(ref.revision) && ref.revision >= 1,
      "validation_failed",
      `记忆 ${key.value} 的版本号 revision 须为正整数`,
    );
    return { key: key.value, revision: ref.revision as number };
  });
}

function checkedMemory(
  d: CommandDraft,
  refs: readonly DistillationMemoryRef[],
): DistillationDraft["memory"] {
  const reader = d.ports?.memory_revisions;
  ensure(reader, "invariant_violation", "主机未提供项目记忆，无法核对草稿");
  const facts = reader(refs);
  return refs.map((ref, i) => {
    const fact = facts[i];
    const label = `${ref.key} r${ref.revision}`;
    ensure(
      fact && fact.key === ref.key && fact.revision === ref.revision,
      "validation_failed",
      `项目记忆里没有 ${label} 这条提议：先用 propose_memory_change 提交`,
    );
    ensure(
      fact.owner_confirm,
      "validation_failed",
      `记忆 ${ref.key} 不需要所有者确认；提炼的规范须写进需所有者确认的条目（新条目提交时设 owner_confirm=true）`,
    );
    ensure(
      !fact.delegated,
      "validation_failed",
      `记忆 ${ref.key} 所在分组已委托 PM 代确认，提炼的规范须由所有者确认，请换用未委托的分组`,
    );
    ensure(
      fact.status === "proposed",
      "validation_failed",
      `记忆提议 ${label} 已处理或已失效，请引用待确认的提议`,
    );
    return { ...ref, entry_id: fact.entry_id, title: fact.title };
  });
}

function sourceCardsOf(d: CommandDraft, card: Card, value: unknown): CardId[] {
  ensure(
    Array.isArray(value) && value.length <= LIMIT.source_cards,
    "validation_failed",
    `来源卡须是卡片编号列表，最多 ${LIMIT.source_cards} 张`,
  );
  const ids = [card.id, ...value.filter((v) => v !== card.id)];
  for (const id of ids)
    ensure(
      typeof id === "string" && d.list("cards").some((c) => c.id === id),
      "validation_failed",
      `来源卡须是本项目的卡片：${String(id)}`,
    );
  return [...new Set(ids as CardId[])];
}

/** Images on the distilled card or one of its child cards. */
function imagesOf(d: CommandDraft, card: Card, value: unknown): AttachmentId[] {
  if (value === undefined) return [];
  ensure(
    Array.isArray(value) && value.length <= LIMIT.images,
    "validation_failed",
    `效果图最多 ${LIMIT.images} 张`,
  );
  const ids = [...new Set(value as unknown[])];
  for (const id of ids) {
    const file = d.list("attachments").find((a) => a.id === id);
    const owner = file && d.list("cards").find((c) => c.id === file.card_id);
    ensure(
      file &&
        owner &&
        (owner.id === card.id || owner.parent_card_id === card.id) &&
        file.mime.startsWith("image/"),
      "validation_failed",
      `效果图须是本卡或其子卡上的图片附件：${String(id)}`,
    );
  }
  return ids as AttachmentId[];
}

function docOf(value: unknown): DistillationDoc | undefined {
  if (value === undefined || value === null) return undefined;
  const doc = value as Partial<DistillationDoc>;
  const path = plain(doc.path, "设计文档路径", LIMIT.doc_path);
  ensure(!/\s/u.test(path), "validation_failed", "设计文档路径不能含空白");
  const change = plain(doc.change, "设计文档改动", LIMIT.doc_change);
  ensure(
    doc.commit === undefined ||
      (typeof doc.commit === "string" && SHA.test(doc.commit)),
    "validation_failed",
    "设计文档提交须是 7–40 位小写十六进制 SHA",
  );
  return { path, change, ...(doc.commit ? { commit: doc.commit } : {}) };
}

function submitDraft(
  d: CommandDraft,
  card: Card,
  current: CardDistillation,
  input: Extract<DistillationComment, { step: "draft" }>,
  entry_id: TimelineEntryId,
): Card {
  ensure(
    current.status === "requested" || current.status === "design_review",
    "illegal_transition",
    current.status === "awaiting_owner"
      ? `提炼 #${current.number} 正等所有者确认；所有者退回后才能改草稿`
      : `提炼 #${current.number} 已结束`,
  );
  ensure(
    (DISTILLATION_KINDS as readonly unknown[]).includes(input.kind),
    "validation_failed",
    "kind 只能是 rule（规则）或 ui（界面样式和组件）",
  );
  const doc = docOf(input.doc);
  const images = imagesOf(d, card, input.images);
  if (input.kind === "ui") {
    ensure(
      doc,
      "validation_failed",
      "界面类草稿须附设计文档改动（doc.path 和 doc.change）",
    );
    ensure(
      images.length > 0,
      "validation_failed",
      "界面类草稿须附至少一张效果图（images）",
    );
  }
  const body = {
    kind: input.kind,
    scope: plain(input.scope, "适用范围", LIMIT.scope),
    rule: plain(input.rule, "规则", LIMIT.rule),
    positive_examples: texts(input.positive_examples, "正例", {
      min: 1,
      max: LIMIT.examples,
      each: LIMIT.example,
    }),
    negative_examples: texts(input.negative_examples, "反例", {
      min: 1,
      max: LIMIT.examples,
      each: LIMIT.example,
    }),
    source_cards: sourceCardsOf(d, card, input.source_cards),
    affected_pages: texts(input.affected_pages, "受影响页面", {
      min: 0,
      max: LIMIT.pages,
      each: LIMIT.page,
    }),
    memory: checkedMemory(d, memoryRefsOf(input.memory)),
    ...(doc ? { doc } : {}),
    images,
  };
  const draft: DistillationDraft = {
    ...body,
    entry_id,
    by: d.author,
    at: d.now,
    review_watermark: Math.max(
      0,
      ...d.list("reviews").map((r) => Number(r.id.slice(2)) || 0),
    ),
  };
  const status = input.kind === "ui" ? "design_review" : "awaiting_owner";
  const event = d.emit(
    "distillation_drafted",
    card.id,
    { card_id: card.id, number: current.number, kind: input.kind, status },
    {
      type: "system",
      body: [
        ...distillationDraftLines(current.number, body),
        status === "design_review"
          ? "界面类草稿，设计总监核过后交所有者确认。"
          : "已交所有者在 Needs You 确认；确认前不生效。",
      ].join("\n"),
    },
  );
  const { design_check: _check, ...rest } = current;
  return putDistillation(d, card, {
    ...rest,
    status,
    draft,
    event_id: event.id,
    updated_at: d.now,
  });
}

function recordDesignCheck(
  d: CommandDraft,
  card: Card,
  current: CardDistillation,
  review_id: ReviewId,
  entry_id: TimelineEntryId,
): Card {
  ensure(
    current.status === "design_review" && current.draft?.kind === "ui",
    "illegal_transition",
    `提炼 #${current.number} 不在等设计总监核对`,
  );
  const review = d.list("reviews").find((r) => r.id === review_id);
  const item =
    review && d.list("work_items").find((w) => w.id === review.work_item_id);
  const owner = item && d.list("cards").find((c) => c.id === item.card_id);
  ensure(
    review && item && owner,
    "validation_failed",
    `没有审核 ${String(review_id)}`,
  );
  ensure(
    DISTILLATION_DESIGN_CHECK_ROLES.includes(item.role_id) &&
      review.verdict === "pass" &&
      !review.withdrawn,
    "validation_failed",
    "设计核对须是设计总监给出的通过审核",
  );
  ensure(
    owner.id === card.id || owner.parent_card_id === card.id,
    "validation_failed",
    "设计核对须在本卡或其子卡上",
  );
  ensure(
    (Number(review.id.slice(2)) || 0) > current.draft.review_watermark,
    "validation_failed",
    "这条审核早于当前草稿，请让设计总监核对当前草稿",
  );
  const event = d.emit(
    "distillation_design_checked",
    card.id,
    { card_id: card.id, number: current.number, review_id },
    {
      type: "system",
      body: `提炼草稿 #${current.number} 已经设计总监核对（${review_id}），交所有者在 Needs You 确认；确认前不生效。`,
    },
  );
  return putDistillation(d, card, {
    ...current,
    status: "awaiting_owner",
    design_check: { review_id, card_id: owner.id, entry_id, at: d.now },
    event_id: event.id,
    updated_at: d.now,
  });
}

/** Validates before the comment is written; `apply` runs with its entry id. */
export function distillationCommentChange(
  d: CommandDraft,
  card: Card,
  input: DistillationComment,
) {
  ensure(
    isPmOffice(d),
    "unauthorized",
    "只有 PM Office 可以提交提炼草稿和设计核对",
  );
  ensure(
    input && (input.step === "draft" || input.step === "design_check"),
    "validation_failed",
    "distillation.step 只能是 draft 或 design_check",
  );
  const current = distillationOf(card, input.number);
  ensure(
    isDistillationOpen(current),
    "illegal_transition",
    `提炼 #${current.number} 已结束`,
  );
  return {
    apply: (entry_id: TimelineEntryId) =>
      input.step === "draft"
        ? submitDraft(d, d.card(card.id), current, input, entry_id)
        : recordDesignCheck(
            d,
            d.card(card.id),
            current,
            input.review_id,
            entry_id,
          ),
  };
}

// ----------------------------------------------------------------- decide

export interface DecideDistillationParams {
  readonly card_id: CardId;
  readonly number: number;
  /** confirm: takes effect; return: back to PM with a note; discard: dropped. */
  readonly verdict: "confirm" | "return" | "discard";
  readonly note?: string;
}

export interface DecideDistillationResult {
  readonly card_id: CardId;
  readonly number: number;
  readonly status: CardDistillation["status"];
  /** Proposals the host confirms as the owner in this transaction. */
  readonly confirm_revision_ids: readonly string[];
  /** Proposals the host rejects as the owner in this transaction. */
  readonly reject_revision_ids: readonly string[];
}

/**
 * The owner's decision in Needs You. A proposal the owner already confirmed,
 * or replaced with their own edit, after the draft counts as confirmed (改了
 * 再确认); a proposal rejected or gone stale otherwise refuses confirmation.
 */
export function decideDistillation(
  state: CommandState,
  actor: Actor,
  p: DecideDistillationParams,
  ports: CommandPorts,
) {
  return command(
    state,
    actor,
    "decide_distillation",
    ports,
    (d): DecideDistillationResult => {
      ensure(
        isAdminActor(d.actor),
        "unauthorized",
        "只有所有者可以确认提炼草稿",
      );
      const card = d.card(p.card_id);
      const current = distillationOf(card, p.number);
      const done = (
        status: CardDistillation["status"],
        confirm: readonly string[] = [],
        reject: readonly string[] = [],
      ): DecideDistillationResult => ({
        card_id: card.id,
        number: current.number,
        status,
        confirm_revision_ids: confirm,
        reject_revision_ids: reject,
      });
      ensure(
        isDistillationOpen(current),
        "illegal_transition",
        `提炼 #${current.number} 已结束`,
      );
      if (p.verdict === "discard") {
        const note = optionalPlain(p.note, "说明", LIMIT.note);
        const facts = current.draft ? readFacts(d, current.draft.memory) : [];
        const event = d.emit(
          "distillation_discarded",
          card.id,
          { card_id: card.id, number: current.number, note },
          {
            type: "system",
            body: `所有者放弃提炼 #${current.number}${note ? `：${note}` : ""}。草稿里待确认的记忆提议一并驳回。`,
          },
        );
        putDistillation(d, card, {
          ...current,
          status: "discarded",
          discarded: { note, at: d.now },
          event_id: event.id,
          updated_at: d.now,
        });
        return done(
          "discarded",
          [],
          facts.flatMap((f) =>
            f?.status === "proposed" ? [f.revision_id] : [],
          ),
        );
      }
      ensure(
        current.status === "awaiting_owner" && current.draft,
        "illegal_transition",
        current.status === "design_review"
          ? `提炼 #${current.number} 还在等设计总监核对`
          : `提炼 #${current.number} 还没有草稿`,
      );
      const draft = current.draft;
      if (p.verdict === "return") {
        const note = plain(p.note, "退回原因", LIMIT.note);
        const event = d.emit(
          "distillation_returned",
          card.id,
          { card_id: card.id, number: current.number, note },
          {
            type: "system",
            body: `所有者退回提炼草稿 #${current.number}：${note}`,
          },
        );
        const { design_check: _check, ...rest } = current;
        putDistillation(d, card, {
          ...rest,
          status: "requested",
          returned: { note, at: d.now },
          event_id: event.id,
          updated_at: d.now,
        });
        return done("requested");
      }
      ensure(
        p.verdict === "confirm",
        "validation_failed",
        "verdict 只能是 confirm、return 或 discard",
      );
      const facts = readFacts(d, draft.memory);
      const confirm: string[] = [];
      const memory = draft.memory.map((ref, i) => {
        const fact = facts[i];
        const label = `${ref.key} r${ref.revision}`;
        ensure(
          fact,
          "stale_target",
          `记忆提议 ${label} 已不存在，请退回 PM 重拟`,
        );
        if (fact.status === "proposed") {
          confirm.push(fact.revision_id);
          return {
            key: ref.key,
            revision: ref.revision,
            entry_id: fact.entry_id,
          };
        }
        const owned = fact.current;
        ensure(
          owned &&
            fact.entry_status === "active" &&
            owned.decided_by_owner &&
            owned.revision >= ref.revision &&
            owned.decided_at !== null &&
            owned.decided_at >= draft.at,
          "stale_target",
          `记忆提议 ${label} 已被驳回或失效，请退回 PM 重拟`,
        );
        return {
          key: ref.key,
          revision: owned.revision,
          entry_id: fact.entry_id,
        };
      });
      const line = distillationEffectiveLine(current.number, memory, draft.doc);
      const note = optionalPlain(p.note, "说明", LIMIT.note);
      const event = d.emit(
        "distillation_effective",
        card.id,
        {
          card_id: card.id,
          number: current.number,
          kind: draft.kind,
          memory: memory.map((m) => ({ ...m })),
          ...(draft.doc ? { doc: { ...draft.doc } } : {}),
          affected_pages: [...draft.affected_pages],
          note,
        },
        { type: "system", body: note ? `${line}\n所有者说明：${note}` : line },
      );
      putDistillation(d, card, {
        ...current,
        status: "effective",
        effective: {
          memory,
          ...(draft.doc ? { doc: draft.doc } : {}),
          entry_id: d.timeline.at(-1)?.id as TimelineEntryId,
          at: d.now,
        },
        event_id: event.id,
        updated_at: d.now,
      });
      return done("effective", confirm);
    },
  );
}

function readFacts(
  d: CommandDraft,
  refs: readonly DistillationMemoryRef[],
): readonly (DistillationMemoryFact | undefined)[] {
  const reader = d.ports?.memory_revisions;
  ensure(reader, "invariant_violation", "主机未提供项目记忆，无法处理提炼");
  return reader(refs);
}
