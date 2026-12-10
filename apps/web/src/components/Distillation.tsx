import type { CardDistillation, DistillationStatus } from "@cardigan/domain";
import { DISTILLATION_LIMITS, openDistillation } from "@cardigan/domain";
import { useEffect, useRef, useState } from "react";
import {
  ApiError,
  type CardiganClient,
  type CardView,
  describeWriteError,
} from "../api.js";
import { routeHash } from "../route.js";
import { StatusTag } from "./Foundation.js";
import { IdBadge } from "./IdTag.js";
import {
  DetailFact,
  DetailFactGroup,
  DetailFacts,
  DetailMuted,
} from "./layout/CardDetailLayout.js";
import { DialogFeedback } from "./layout/DialogFeedbackLayout.js";
import { RequestFeedback } from "./RequestFeedback.js";
import { Button } from "./ui/button.js";
import {
  Dialog,
  DialogBody,
  DialogClose,
  DialogContent,
  DialogFields,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./ui/dialog.js";
import { Textarea } from "./ui/textarea.js";

/**
 * C-959: how a card's “提炼成规范” reads to the owner. The status tag reuses
 * the card status colours: in progress, under review, waiting for you, done
 * and cancelled.
 */
export const DISTILLATION_STATUS: Record<
  DistillationStatus,
  { readonly status: string; readonly label: string }
> = {
  requested: { status: "in_progress", label: "整理中" },
  design_review: { status: "review", label: "设计核对中" },
  awaiting_owner: { status: "open", label: "待你确认" },
  effective: { status: "done", label: "已生效" },
  discarded: { status: "cancelled", label: "已放弃" },
};

/** Whether the card may be distilled: any card that was not cancelled. */
export function canDistill(card: Pick<CardView, "status">): boolean {
  return card.status !== "cancelled";
}

/**
 * C-959: “提炼成规范” in the card's action buttons. With a distillation in
 * progress the button shows its progress instead and starts nothing: a
 * draft waiting for the owner leads to Needs You, otherwise to the progress
 * in the overview.
 */
export function DistillAction({
  card,
  client,
  projectId,
  disabled = false,
  onSaved,
  onReveal,
}: {
  card: CardView;
  client: CardiganClient;
  projectId: string;
  disabled?: boolean;
  onSaved: () => void;
  /** Shows the overview's “提炼成规范” section. */
  onReveal: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [message, setMessage] = useState("");
  const trigger = useRef<HTMLButtonElement>(null);
  const current = openDistillation(card);
  // A request made meanwhile (another tab) closes the dialog for good.
  const started = current !== undefined;
  useEffect(() => {
    if (started) setOpen(false);
  }, [started]);
  if (!canDistill(card)) return null;
  const label = current && DISTILLATION_STATUS[current.status].label;
  const entry = !current ? (
    <Button
      ref={trigger}
      type="button"
      variant="ghost"
      aria-haspopup="dialog"
      disabled={disabled}
      onClick={() => {
        setMessage("");
        setOpen(true);
      }}
    >
      提炼成规范
    </Button>
  ) : current.status === "awaiting_owner" ? (
    <Button asChild variant="ghost">
      <a
        href={routeHash({ kind: "needs-you", projectId })}
        aria-label={`提炼 #${current.number} ${label}，到 Needs You 处理`}
      >
        提炼{label}
      </a>
    </Button>
  ) : (
    <Button
      type="button"
      variant="ghost"
      aria-label={`查看提炼 #${current.number} 进度：${label}`}
      onClick={onReveal}
    >
      提炼{label}
    </Button>
  );
  // The notice outlives the entry turning into the progress after the re-read.
  return (
    <>
      {entry}
      <RequestFeedback message={message} />
      <Dialog open={open && !current} onOpenChange={setOpen}>
        {open && !current && (
          <DistillDialog
            card={card}
            client={client}
            projectId={projectId}
            close={(sent) => {
              setOpen(false);
              if (sent) {
                setMessage("已发起提炼");
                onSaved();
              }
            }}
            restoreFocus={() => trigger.current?.focus()}
            refresh={onSaved}
          />
        )}
      </Dialog>
    </>
  );
}

/**
 * The request: one optional line for PM Office. Written only on 提交;
 * closing drops the text. A failure stays in the dialog with its reason.
 */
function DistillDialog({
  card,
  client,
  projectId,
  close,
  restoreFocus,
  refresh,
}: {
  card: CardView;
  client: CardiganClient;
  projectId: string;
  close: (sent: boolean) => void;
  restoreFocus: () => void;
  /** Re-reads the card after a refusal (e.g. a request from another tab). */
  refresh: () => void;
}) {
  const [note, setNote] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const sending = useRef(false);
  // Same text, same key: a retry after a lost reply asks only once.
  const keys = useRef(new Map<string, string>());
  const text = note.trim();
  const tooLong = text.length > DISTILLATION_LIMITS.request;
  return (
    <DialogContent
      aria-describedby={undefined}
      onEscapeKeyDown={(event) => {
        if (pending) event.preventDefault();
      }}
      onInteractOutside={(event) => {
        if (pending) event.preventDefault();
      }}
      onCloseAutoFocus={(event) => {
        event.preventDefault();
        restoreFocus();
      }}
    >
      <form
        aria-label="提炼成规范"
        onSubmit={async (event) => {
          event.preventDefault();
          if (sending.current || tooLong) return;
          sending.current = true;
          setPending(true);
          setError("");
          const key = keys.current.get(text) ?? crypto.randomUUID();
          keys.current.set(text, key);
          try {
            await client.requestDistillation(projectId, card.id, text, key);
            close(true);
          } catch (cause) {
            setError(describeWriteError(cause));
            if (cause instanceof ApiError && cause.status === 409) refresh();
          } finally {
            sending.current = false;
            setPending(false);
          }
        }}
      >
        <DialogHeader>
          <DialogTitle>
            提炼成规范 <IdBadge id={card.id} />
          </DialogTitle>
        </DialogHeader>
        <DialogBody>
          <DialogFields>
            <label>
              要求（可选）
              <Textarea
                rows={3}
                value={note}
                disabled={pending}
                aria-invalid={tooLong || undefined}
                submitShortcut={pending || tooLong ? undefined : true}
                onChange={(e) => setNote(e.target.value)}
              />
            </label>
          </DialogFields>
          <DialogFeedback>
            <RequestFeedback
              interactive
              pending={pending}
              pendingMessage="正在提交…"
              error={
                error ||
                (tooLong
                  ? `要求最多 ${DISTILLATION_LIMITS.request} 字`
                  : undefined)
              }
            />
          </DialogFeedback>
        </DialogBody>
        <DialogFooter>
          <DialogClose asChild>
            <Button size="regular" disabled={pending}>
              取消
            </Button>
          </DialogClose>
          <Button
            type="submit"
            size="regular"
            variant="emphasis"
            disabled={pending || tooLong}
          >
            提交
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  );
}

const shortSha = (sha: string) => sha.slice(0, 12);

/** One distillation's outcome: the memory entries and the design document. */
function Outcome({
  item,
  projectId,
}: {
  item: CardDistillation;
  projectId: string;
}) {
  const memoryHref = (key: string) =>
    routeHash({ kind: "memory", projectId, filters: { entry: key } });
  if (item.status === "effective" && item.effective)
    return (
      <>
        {item.effective.memory.map((m) => (
          <DetailFactGroup key={`${m.key}@${m.revision}`}>
            <a href={memoryHref(m.key)}>
              {m.entry_id} {m.key} r{m.revision}
            </a>
          </DetailFactGroup>
        ))}
        {item.effective.doc && (
          <DetailFactGroup>
            设计文档 <code>{item.effective.doc.path}</code>
            {item.effective.doc.commit ? (
              <DetailMuted>
                {" "}
                提交 <code>{shortSha(item.effective.doc.commit)}</code>
              </DetailMuted>
            ) : (
              <DetailMuted>（待落地）</DetailMuted>
            )}
          </DetailFactGroup>
        )}
      </>
    );
  if (item.status === "awaiting_owner")
    return (
      <DetailFactGroup>
        <a href={routeHash({ kind: "needs-you", projectId })}>
          到 Needs You 确认
        </a>
      </DetailFactGroup>
    );
  if (item.status === "requested" && item.returned)
    return <DetailFactGroup>已退回：{item.returned.note}</DetailFactGroup>;
  if (item.status === "discarded" && item.discarded?.note)
    return <DetailFactGroup>{item.discarded.note}</DetailFactGroup>;
  return null;
}

/**
 * C-959: the card's distillations, newest first, in the overview: progress
 * (整理中, 设计核对中, 待你确认, 已生效, 已放弃) and, once effective, links to
 * the memory entries and the design document's commit. The server's record
 * is the truth; the page shows what it last read.
 */
export function DistillationProgress({
  card,
  projectId,
}: {
  card: CardView;
  projectId: string;
}) {
  const items = [...(card.distillations ?? [])].reverse();
  if (!items.length) return null;
  return (
    <section className="card-purpose" aria-label="提炼成规范" tabIndex={-1}>
      <h2>提炼成规范</h2>
      <DetailFacts compact>
        {items.map((item) => {
          const { status, label } = DISTILLATION_STATUS[item.status];
          return (
            <DetailFact key={item.number} label={`#${item.number}`}>
              <DetailFactGroup>
                {item.request || <DetailMuted>—</DetailMuted>}
                <StatusTag status={status} label={label} />
              </DetailFactGroup>
              <Outcome item={item} projectId={projectId} />
            </DetailFact>
          );
        })}
      </DetailFacts>
    </section>
  );
}
