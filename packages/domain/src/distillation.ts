import type {
  Card,
  CardDistillation,
  DistillationDoc,
  DistillationDraft,
  DistillationKind,
  DistillationMemoryRef,
  DistillationStatus,
} from "./entities.js";
import type { CardId } from "./ids.js";
import type { MemoryEntryStatus, MemoryRevisionStatus } from "./memory.js";

/**
 * C-958: “提炼成规范”. The owner asks for a card's settled result to become a
 * project rule; PM Office drafts it (owner-confirmed project memory, plus a
 * design-doc change and images for UI styles); a design director checks UI
 * drafts; the owner confirms in Needs You. Nothing in the draft takes effect
 * before that confirmation. The record lives on the card (`distillations`),
 * so a finished card can be distilled without reopening its work items.
 */

export const DISTILLATION_STATUSES = [
  /** Waiting for PM Office's draft (also after the owner returned one). */
  "requested",
  /** A UI draft waiting for a design director's check. */
  "design_review",
  /** Waiting for the owner in Needs You. */
  "awaiting_owner",
  "effective",
  "discarded",
] as const satisfies readonly DistillationStatus[];

/** At most one of these per card at a time. */
export const DISTILLATION_OPEN_STATUSES: readonly DistillationStatus[] = [
  "requested",
  "design_review",
  "awaiting_owner",
];

/** `rule`: a rule only; `ui`: an interface style or component (doc + images + design check). */
export const DISTILLATION_KINDS = [
  "rule",
  "ui",
] as const satisfies readonly DistillationKind[];

/** Roles whose passed review counts as the design check of a UI draft. */
export const DISTILLATION_DESIGN_CHECK_ROLES: readonly string[] = [
  "design_director",
];

export const DISTILLATION_LIMITS = {
  request: 500,
  scope: 500,
  rule: 2000,
  example: 500,
  examples: 10,
  page: 200,
  pages: 50,
  source_cards: 20,
  memory: 10,
  images: 12,
  doc_path: 200,
  doc_change: 2000,
  note: 500,
} as const;

/**
 * What the host reads about one referenced memory proposal, inside the
 * command's transaction. `undefined` from the reader: no such revision in the
 * project layer.
 */
export interface DistillationMemoryFact {
  readonly key: string;
  readonly revision: number;
  readonly revision_id: string;
  readonly entry_id: string;
  readonly title: string;
  readonly status: MemoryRevisionStatus;
  readonly entry_status: MemoryEntryStatus;
  readonly owner_confirm: boolean;
  /** The owner delegated this key's group to PM Office (C-882). */
  readonly delegated: boolean;
  /** The entry's current confirmed revision. */
  readonly current?: {
    readonly revision: number;
    readonly decided_by_owner: boolean;
    readonly decided_at: string | null;
  };
}

export type DistillationMemoryReader = (
  refs: readonly DistillationMemoryRef[],
) => readonly (DistillationMemoryFact | undefined)[];

export function isDistillationOpen(d: Pick<CardDistillation, "status">) {
  return DISTILLATION_OPEN_STATUSES.includes(d.status);
}

/** The card's distillation still in progress, if any. */
export function openDistillation(
  card: Pick<Card, "distillations">,
): CardDistillation | undefined {
  return card.distillations?.find(isDistillationOpen);
}

const shortSha = (sha: string) => sha.slice(0, 12);

export function describeDistillationDoc(doc: DistillationDoc): string {
  return doc.commit
    ? `${doc.path}（提交 ${shortSha(doc.commit)}）`
    : `${doc.path}（改动说明，待落地）`;
}

/** The timeline line once the owner confirmed: “已提炼：…”. */
export function distillationEffectiveLine(
  number: number,
  memory: readonly (DistillationMemoryRef & { readonly entry_id: string })[],
  doc: DistillationDoc | undefined,
): string {
  const parts = [
    memory.map((m) => `${m.entry_id} ${m.key} r${m.revision}`).join("、"),
    ...(doc ? [`设计文档 ${describeDistillationDoc(doc)}`] : []),
  ];
  return `已提炼（#${number}）：${parts.join(" / ")}`;
}

/** Plain-text body of a draft, written to the timeline when PM submits it. */
export function distillationDraftLines(
  number: number,
  draft: Omit<DistillationDraft, "entry_id" | "by" | "at" | "review_watermark">,
): string[] {
  const list = (items: readonly string[]) =>
    items.length ? items.map((x) => `  - ${x}`) : ["  - 无"];
  return [
    `提炼草稿 #${number}（${draft.kind === "ui" ? "界面样式" : "规则"}）`,
    `适用范围：${draft.scope}`,
    `规则：${draft.rule}`,
    "正例：",
    ...list(draft.positive_examples),
    "反例：",
    ...list(draft.negative_examples),
    `来源卡：${draft.source_cards.join("、")}`,
    "受影响页面：",
    ...list(draft.affected_pages),
    `项目记忆：${draft.memory.map((m) => `${m.entry_id} ${m.key} r${m.revision}`).join("、")}`,
    ...(draft.doc
      ? [
          `设计文档：${describeDistillationDoc(draft.doc)}`,
          `  ${draft.doc.change}`,
        ]
      : []),
    ...(draft.images.length ? [`效果图：${draft.images.join("、")}`] : []),
  ];
}

/** Drafts waiting for the owner in Needs You, oldest first. */
export function distillationsAwaitingOwner(cards: readonly Card[]) {
  return cards
    .flatMap((card) =>
      card.status === "cancelled"
        ? []
        : (card.distillations ?? []).flatMap((x) =>
            x.status === "awaiting_owner" && x.draft
              ? [
                  {
                    card_id: card.id,
                    card_title: card.title,
                    number: x.number,
                    request: x.request,
                    draft: x.draft,
                    ...(x.design_check ? { design_check: x.design_check } : {}),
                    ...(x.returned ? { returned: x.returned } : {}),
                    updated_at: x.updated_at,
                  },
                ]
              : [],
          ),
    )
    .sort((a, b) => (a.updated_at < b.updated_at ? -1 : 1));
}

/** The open distillation whose draft names this memory proposal, if any. */
export function distillationOfMemoryRevision(
  cards: readonly Card[],
  key: string,
  revision: number,
): { readonly card_id: CardId; readonly number: number } | undefined {
  for (const card of cards) {
    const open = openDistillation(card);
    if (
      open?.draft?.memory.some((m) => m.key === key && m.revision === revision)
    )
      return { card_id: card.id, number: open.number };
  }
  return undefined;
}
