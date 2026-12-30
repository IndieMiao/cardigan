import { useState } from "react";
import {
  type CardiganClient,
  type CardOutcomeView as CardOutcome,
  type CardTemplateInfo,
  type CardView,
  describeError,
} from "../api.js";
import { routeHash } from "../route.js";
import { TemplateTag } from "./layout/TemplateTagLayout.js";
import { RequestFeedback } from "./RequestFeedback.js";
import { TemplateTagFor } from "./TemplateMarker.js";
import { Button } from "./ui/button.js";

/** C-1086: the “实验待决定” filter and its siblings, as the server names them. */
export const EXPERIMENT_FILTERS = [
  { value: "pending", label: "实验待决定" },
  { value: "adopted", label: "实验已采纳" },
  { value: "abandoned", label: "实验未采纳" },
  { value: "superseded", label: "实验已被取代" },
] as const;

const FILTER_KINDS: Readonly<Record<string, CardOutcome["kind"]>> = {
  pending: "experiment_pending",
  adopted: "experiment_adopted",
  abandoned: "experiment_abandoned",
  superseded: "experiment_superseded",
};

/** Client-side mirror of the server's `experiment` filter. */
export function inExperimentFilter(
  card: Pick<CardView, "outcome">,
  filter: string,
): boolean {
  return !filter || card.outcome?.kind === FILTER_KINDS[filter];
}

/** C-1086: how a done card ended, in the words the done column shows. */
export function cardOutcomeParts(
  outcome: CardOutcome,
): readonly [string, string?] {
  switch (outcome.kind) {
    case "merged":
      return ["已合并"];
    case "experiment_pending":
      return ["实验·待你决定"];
    case "experiment_adopted":
      return ["实验·已采纳→", outcome.card_id];
    case "experiment_abandoned":
      return ["实验·未采纳"];
    case "experiment_superseded":
      return ["已被 ", outcome.card_id];
  }
}

export function cardOutcomeLabel(outcome: CardOutcome): string {
  const [text, cardId] = cardOutcomeParts(outcome);
  return outcome.kind === "experiment_superseded"
    ? `${text}${cardId} 取代`
    : `${text}${cardId ?? ""}`;
}

/**
 * C-1086: a done card's ending beside its status; a builtin experiment still
 * running keeps its plain “实验” tag (C-947). With `projectId` the card it
 * names is a link (the detail; the board card is itself a link).
 */
export function CardOutcomeTag({
  card,
  info,
  projectId,
}: {
  card: Pick<CardView, "template" | "template_version" | "outcome">;
  info?: CardTemplateInfo | null | undefined;
  projectId?: string;
}) {
  const outcome = card.outcome;
  if (!outcome) return <TemplateTagFor card={card} info={info} />;
  const [text, cardId] = cardOutcomeParts(outcome);
  const linked =
    cardId && projectId ? (
      <a href={routeHash({ kind: "card", projectId, cardId })}>{cardId}</a>
    ) : (
      cardId
    );
  return (
    <TemplateTag outcome={outcome.kind}>
      {text}
      {linked}
      {outcome.kind === "experiment_superseded" ? " 取代" : null}
    </TemplateTag>
  );
}

/**
 * C-1086: the owner gives up a finished, undecided experiment, or takes that
 * back. Adopted or replaced versions are already decided, and so is one the
 * owner closed with C-1088's “不采纳，结束实验” answer (no `abandoned` mark to undo).
 */
export function AbandonExperimentButton({
  card,
  client,
  projectId,
  disabled = false,
  onSaved,
}: {
  card: Pick<CardView, "id" | "outcome" | "abandoned">;
  client: CardiganClient;
  projectId: string;
  disabled?: boolean;
  onSaved: () => void;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const kind = card.outcome?.kind;
  if (
    !client.setExperimentAbandoned ||
    (kind !== "experiment_pending" &&
      !(kind === "experiment_abandoned" && card.abandoned))
  )
    return null;
  const abandon = kind === "experiment_pending";
  return (
    <>
      <Button
        type="button"
        variant="ghost"
        disabled={disabled}
        aria-disabled={pending || undefined}
        onClick={async () => {
          if (pending) return;
          setPending(true);
          setError("");
          try {
            await client.setExperimentAbandoned?.(projectId, card.id, abandon);
            onSaved();
          } catch (cause) {
            setError(
              `${abandon ? "未能标为未采纳" : "未能撤销未采纳"}：${describeError(cause)}`,
            );
          } finally {
            setPending(false);
          }
        }}
      >
        {abandon ? "标为未采纳" : "撤销未采纳"}
      </Button>
      <RequestFeedback
        interactive
        pending={pending}
        pendingMessage="保存中…"
        error={error}
      />
    </>
  );
}
