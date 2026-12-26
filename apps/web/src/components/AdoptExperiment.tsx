import { EXPERIMENT_PATCH_MIME } from "@cardigan/domain";
import { useRef, useState } from "react";
import { type CardDetail, type CardiganClient, describeError } from "../api.js";
import { routeHash } from "../route.js";
import { CreateCardDialog, type CreateCardDraft } from "./CreateCardDialog.js";
import { RequestFeedback } from "./RequestFeedback.js";
import { Button } from "./ui/button.js";

/** The records a prefilled draft reads from this card. */
export type DraftRecords = Pick<
  CardDetail,
  "card" | "work_items" | "deliveries" | "attachments"
>;

const linkLabel = (text: string) => text.replace(/[[\]\\]/gu, "\\$&");

/**
 * C-947: a story that adopts a finished experiment: its conclusion (the report
 * the PM accepted), the system's patch attachment and a link back.
 */
export function experimentAdoptionDraft(
  { card, work_items, deliveries, attachments }: DraftRecords,
  projectId: string,
): CreateCardDraft {
  const producers = new Set(
    work_items.filter((w) => w.kind === "produce").map((w) => w.id),
  );
  const reports = deliveries.filter(
    (d) => producers.has(d.work_item_id) && d.kind !== "card_completion",
  );
  const report =
    reports.findLast((d) => d.status === "accepted") ??
    reports.findLast((d) => d.status !== "superseded");
  const patches = report
    ? attachments.filter(
        (a) =>
          a.attach_to.kind === "delivery" &&
          a.attach_to.id === report.id &&
          a.mime === EXPERIMENT_PATCH_MIME &&
          a.uploaded_by === "system",
      )
    : [];
  const href = routeHash({ kind: "card", projectId, cardId: card.id });
  return {
    title: `采纳实验 ${card.id}：${card.title}`,
    goal: [
      ...(report ? [`实验结论：${report.summary}`] : []),
      ...(patches.length
        ? [`补丁附件：${patches.map((a) => a.id).join("、")}`]
        : []),
      `实验卡：[${card.id} ${linkLabel(card.title)}](${href})`,
    ].join("\n\n"),
    related_cards: [card.id],
    adopt_experiment: { card_id: card.id, mode: "redo" },
  };
}

/** C-947: “按实验开需求” on a finished experiment card. */
export function AdoptExperimentButton(props: {
  detail: CardDetail;
  client: CardiganClient;
  projectId: string;
  disabled?: boolean;
  onCreated: (cardId: string) => void;
}) {
  return (
    <DraftCardButton
      {...props}
      label="按实验开需求"
      makeDraft={experimentAdoptionDraft}
    />
  );
}

/**
 * C-947 / C-955: a card action that opens the new-card dialog prefilled from
 * this card's records (read first when the page holds only the overview).
 */
export function DraftCardButton({
  label,
  makeDraft,
  detail,
  client,
  projectId,
  disabled = false,
  onCreated,
}: {
  label: string;
  makeDraft: (records: DraftRecords, projectId: string) => CreateCardDraft;
  detail: CardDetail;
  client: CardiganClient;
  projectId: string;
  disabled?: boolean | undefined;
  onCreated: (cardId: string) => void;
}) {
  const [draft, setDraft] = useState<CreateCardDraft>();
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const trigger = useRef<HTMLButtonElement>(null);
  const loading = useRef(false);
  const cardId = detail.card.id;
  return (
    <>
      <Button
        ref={trigger}
        type="button"
        variant="ghost"
        disabled={disabled}
        aria-disabled={pending || undefined}
        onClick={async () => {
          if (loading.current) return;
          loading.current = true;
          setPending(true);
          setError("");
          try {
            // The overview head carries no records; read them for the draft.
            const records =
              detail.overview && client.cardPanel
                ? {
                    ...detail,
                    ...(await client.cardPanel(projectId, cardId, "timeline")),
                  }
                : detail;
            setDraft(makeDraft(records, projectId));
            setOpen(true);
          } catch (cause) {
            setError(describeError(cause));
          } finally {
            loading.current = false;
            setPending(false);
          }
        }}
      >
        {label}
      </Button>
      <RequestFeedback interactive pending={pending} error={error} />
      {draft && (
        <CreateCardDialog
          key={JSON.stringify(draft)}
          open={open}
          setOpen={setOpen}
          draft={draft}
          projectId={projectId}
          client={client}
          restoreFocus={() => trigger.current?.focus()}
          onCreated={onCreated}
        />
      )}
    </>
  );
}
