import {
  EXPERIMENT_ADOPT_PROMOTE,
  EXPERIMENT_PATCH_MIME,
} from "@cardigan/domain";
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
> &
  Partial<Pick<CardDetail, "experiment_versions">>;

const linkLabel = (text: string) => text.replace(/[[\]\\]/gu, "\\$&");

/**
 * C-947: a story that adopts a finished experiment: its conclusion (the report
 * the PM accepted), the system's patch attachment and a link back. C-1088:
 * when the owner chose to promote it, a development card promoted from the
 * last version (C-1087 `mode=promote`).
 */
export function experimentAdoptionDraft(
  {
    card,
    work_items,
    deliveries,
    attachments,
    experiment_versions,
  }: DraftRecords,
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
  const promote =
    experiment_versions?.conclusion?.option === EXPERIMENT_ADOPT_PROMOTE;
  const patchIds = patches.map((a) => a.id).join("、");
  return {
    title: `${promote ? "转正" : "采纳"}实验 ${card.id}：${card.title}`,
    goal: [
      ...(report ? [`实验结论：${report.summary}`] : []),
      ...(patches.length
        ? [
            promote
              ? `分支从实验最后一版的固定提交开始，变基到最新主线后照常审核合并（补丁附件：${patchIds}）`
              : `补丁附件：${patchIds}`,
          ]
        : []),
      `实验卡：[${card.id} ${linkLabel(card.title)}](${href})`,
    ].join("\n\n"),
    related_cards: [card.id],
    ...(promote ? { template_id: "dev" } : {}),
    adopt_experiment: { card_id: card.id, mode: promote ? "promote" : "redo" },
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
      label={
        props.detail.experiment_versions?.conclusion?.option ===
        EXPERIMENT_ADOPT_PROMOTE
          ? "按实验开开发卡"
          : "按实验开需求"
      }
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
