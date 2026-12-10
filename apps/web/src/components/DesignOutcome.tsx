import { describeDesignFollowup } from "@cardigan/domain";
import { useCallback, useRef, useState } from "react";
import {
  type CardDetail,
  type CardiganClient,
  describeWriteError,
} from "../api.js";
import { routeHash } from "../route.js";
import { DraftCardButton, type DraftRecords } from "./AdoptExperiment.js";
import type { CreateCardDraft } from "./CreateCardButton.js";
import { IdTag } from "./IdTag.js";
import {
  DetailFact,
  DetailFactGroup,
  DetailFacts,
} from "./layout/CardDetailLayout.js";
import { RequestFeedback } from "./RequestFeedback.js";
import { Button } from "./ui/button.js";

const linkLabel = (text: string) => text.replace(/[[\]\\]/gu, "\\$&");

/**
 * C-955: an implementation card for a design card's chosen scheme: the
 * scheme, the design files of the accepted delivery and a link back. Opened
 * from the ui template, which brings the design director's acceptance.
 */
export function designImplementationDraft(
  { card, work_items, deliveries, attachments }: DraftRecords,
  projectId: string,
): CreateCardDraft {
  const producers = new Set(
    work_items.filter((w) => w.kind === "produce").map((w) => w.id),
  );
  const designs = deliveries.filter(
    (d) => producers.has(d.work_item_id) && d.kind !== "card_completion",
  );
  const design =
    designs.findLast((d) => d.status === "accepted") ??
    designs.findLast((d) => d.status !== "superseded");
  // As the domain's delivery files (C-809): those the delivery lists (a
  // designer uploads first, then names them on submit_delivery), then those
  // uploaded onto it; only this card's own, each once.
  const own = new Set(attachments.map((a) => a.id));
  const files = design
    ? [
        ...new Set([
          ...(design.attachments ?? []),
          ...attachments
            .filter(
              (a) =>
                a.attach_to.kind === "delivery" && a.attach_to.id === design.id,
            )
            .map((a) => a.id),
        ]),
      ].filter((id) => own.has(id))
    : [];
  const chosen = card.design_outcome?.conclusion;
  const href = routeHash({ kind: "card", projectId, cardId: card.id });
  return {
    title: `实现设计 ${card.id}：${card.title}`,
    goal: [
      ...(chosen
        ? [`选定方案：${chosen.description}（${chosen.option}）`]
        : []),
      ...(files.length ? [`设计稿附件：${files.join("、")}`] : []),
      `设计卡：[${card.id} ${linkLabel(card.title)}](${href})`,
    ].join("\n\n"),
    related_cards: [card.id],
    template_id: "ui",
    ...(card.state_and_save ? { state_and_save: card.state_and_save } : {}),
  };
}

/** Whether “按设计开实现卡” applies: a design card that chose a code change. */
export function designNeedsImplementation(card: CardDetail["card"]): boolean {
  return (
    !!card.design_followup &&
    card.status !== "cancelled" &&
    !!card.design_outcome?.conclusion?.requires_implementation
  );
}

export interface DesignLink {
  /** A created implementation card the design card does not name yet. */
  readonly unlinked: string | undefined;
  readonly pending: boolean;
  readonly error: string;
  readonly link: (implementationCard: string) => Promise<boolean>;
  readonly retry: () => void;
}

/**
 * C-955: after the implementation card exists, write it into the design
 * card's follow-ups. A failure keeps the card number for a retry.
 */
export function useDesignLink({
  client,
  projectId,
  cardId,
  onLinked,
}: {
  client: CardiganClient;
  projectId: string;
  cardId: string;
  onLinked: (implementationCard: string) => void;
}): DesignLink {
  // Keyed by the design card: the page may move on to another card.
  const [failed, setUnlinked] = useState<{
    readonly card: string;
    readonly id: string;
  }>();
  const unlinked = failed?.card === cardId ? failed.id : undefined;
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const busy = useRef(false);
  const link = useCallback(
    async (implementationCard: string) => {
      if (busy.current) return false;
      busy.current = true;
      setPending(true);
      setError("");
      try {
        await client.linkDesignImplementation(
          projectId,
          cardId,
          implementationCard,
        );
        setUnlinked(undefined);
        onLinked(implementationCard);
        return true;
      } catch (cause) {
        setUnlinked({ card: cardId, id: implementationCard });
        setError(
          `${implementationCard} 未关联到本卡：${describeWriteError(cause)}`,
        );
        return false;
      } finally {
        busy.current = false;
        setPending(false);
      }
    },
    [client, projectId, cardId, onLinked],
  );
  return {
    unlinked,
    pending,
    error,
    link,
    retry: () => {
      if (unlinked) void link(unlinked);
    },
  };
}

/** C-955: “按设计开实现卡” on a design card whose chosen scheme changes code. */
export function DesignImplementationButton({
  detail,
  client,
  projectId,
  disabled,
  link,
  onCreated,
}: {
  detail: CardDetail;
  client: CardiganClient;
  projectId: string;
  disabled?: boolean;
  link: DesignLink;
  /** The card exists; called before the follow-up is written. */
  onCreated: () => void;
}) {
  return (
    <DraftCardButton
      label="按设计开实现卡"
      makeDraft={designImplementationDraft}
      detail={detail}
      client={client}
      projectId={projectId}
      disabled={disabled}
      onCreated={(created) => {
        onCreated();
        void link.link(created);
      }}
    />
  );
}

/** C-955: a design card's chosen scheme and where its result goes. */
export function DesignConclusion({
  detail,
  projectId,
  link,
}: {
  detail: CardDetail;
  projectId: string;
  link: DesignLink;
}) {
  const { card, relations } = detail;
  const status = card.design_followup;
  if (!status) return null;
  const outcome = card.design_outcome;
  const chosen = outcome?.conclusion;
  const title = (id: string) => relations.cards.find((c) => c.id === id)?.title;
  const cardLink = (id: string) => {
    const name = title(id);
    return (
      <IdTag
        id={id}
        label=""
        detail={name ? `${id} ${name}` : id}
        href={routeHash({ kind: "card", projectId, cardId: id })}
      />
    );
  };
  const followups = outcome?.followups ?? [];
  const unlinked =
    link.unlinked &&
    !followups.some(
      (f) => f.kind === "implementation_card" && f.card_id === link.unlinked,
    )
      ? link.unlinked
      : undefined;
  return (
    <section className="card-purpose" aria-label="设计结论">
      <h2>设计结论</h2>
      <DetailFacts compact>
        <DetailFact label="选定方案">{chosen?.description ?? "—"}</DetailFact>
        <DetailFact label="后续去向">
          {status.status === "undecided" && (
            <DetailFactGroup>未定</DetailFactGroup>
          )}
          {followups.map((f) => (
            <DetailFactGroup key={describeDesignFollowup(f)}>
              {f.kind === "implementation_card" ? (
                <>实现卡 {cardLink(f.card_id)}</>
              ) : (
                describeDesignFollowup(f)
              )}
            </DetailFactGroup>
          ))}
          {unlinked && (
            <DetailFactGroup>
              实现卡 {cardLink(unlinked)} 未关联{" "}
              <Button
                variant="ghost"
                aria-disabled={link.pending || undefined}
                onClick={link.retry}
              >
                重试
              </Button>
            </DetailFactGroup>
          )}
          <RequestFeedback
            interactive
            pending={link.pending}
            error={link.error}
          />
        </DetailFact>
      </DetailFacts>
    </section>
  );
}
