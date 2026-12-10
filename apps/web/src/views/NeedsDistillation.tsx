import type { MemoryRevision } from "@cardigan/domain";
import { DISTILLATION_LIMITS } from "@cardigan/domain";
import { type ReactNode, useMemo, useRef, useState } from "react";
import {
  type CardiganClient,
  describeWriteError,
  type NeedsDistillation,
} from "../api.js";
import { AttachmentList } from "../components/AttachmentGrid.js";
import { StatusTag, Time } from "../components/Foundation.js";
import { IdTag } from "../components/IdTag.js";
import {
  NeedsFormActions,
  NeedsFormFeedback,
  NeedsOpenAction,
  NeedsRow,
} from "../components/layout/NeedsRowLayout.js";
import {
  SettingsDialogFields,
  SettingsFact,
  SettingsFacts,
  SettingsSection,
} from "../components/layout/SettingsLayout.js";
import { CardLink } from "../components/Operations.js";
import { RequestFeedback } from "../components/RequestFeedback.js";
import { Button } from "../components/ui/button.js";
import { Input } from "../components/ui/input.js";
import { Textarea } from "../components/ui/textarea.js";
import { httpMemory, type MemoryClient } from "../memory-api.js";
import { routeHash } from "../route.js";

type Text = {
  readonly title: string;
  readonly summary: string;
  readonly body: string;
};
/** One memory proposal of the draft, as the owner edits it. */
type Editing = {
  readonly key: string;
  readonly label: string;
  readonly revision: MemoryRevision;
  /** The entry's current confirmed version the edit is written on. */
  readonly base: number | null;
  readonly text: Text;
};

const textOf = (r: Text): Text => ({
  title: r.title,
  summary: r.summary,
  body: r.body,
});
const changed = (e: Editing) =>
  JSON.stringify(e.text) !== JSON.stringify(textOf(e.revision));
const firstLine = (text: string) => {
  const line = (text.split("\n").find((l) => l.trim()) ?? "").trim();
  return line.length > 80 ? `${line.slice(0, 79)}…` : line;
};
const list = (items: readonly string[]) => (items.length ? items : ["无"]);

/**
 * C-959: a distillation draft waiting for the owner. The details show what
 * would take effect (scope, rule, examples, source cards, affected pages,
 * memory entries, design document, images). 确认 makes it effective; 修改文字
 * edits the memory proposals' title, summary and body, which are saved as
 * the owner's version just before the confirmation; 退回重写 sends it back
 * to PM Office with a reason. Nothing is written before those buttons; a
 * failure stays next to them for a retry.
 */
export function DistillationRow({
  item,
  client,
  projectId,
  memory: given,
  cardRef,
  done,
}: {
  item: NeedsDistillation;
  client: CardiganClient;
  projectId: string;
  memory?: MemoryClient | undefined;
  /** The row's card link (RowCard). */
  cardRef: ReactNode;
  /** Re-reads Needs You after a write. */
  done: () => void;
}) {
  const memory = useMemo(
    () => given ?? httpMemory(projectId),
    [given, projectId],
  );
  const { draft, number, card_id: cardId } = item;
  const name = `提炼 ${cardId} #${number}`;
  const [mode, setMode] = useState<"view" | "edit" | "return">("view");
  const [editing, setEditing] = useState<readonly Editing[]>();
  const [loading, setLoading] = useState(false);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const sending = useRef(false);
  // A retry after a lost reply decides only once; edits already saved as the
  // owner's version are not saved again (their base has moved on).
  const keys = useRef(new Map<string, string>());
  const saved = useRef(new Set<string>());
  const key = (request: string) => {
    const known = keys.current.get(request);
    if (known) return known;
    const fresh = crypto.randomUUID();
    keys.current.set(request, fresh);
    return fresh;
  };
  const cardHref = (anchor?: string) =>
    routeHash({
      kind: "card",
      projectId,
      cardId,
      ...(anchor ? { anchor } : {}),
    });
  const startEdit = async () => {
    setMode("edit");
    setError("");
    if (editing) return;
    setLoading(true);
    try {
      const details = await Promise.all(
        draft.memory.map((m) => memory.detail(m.key)),
      );
      setEditing(
        draft.memory.map((m, i) => {
          const detail = details[i];
          const revision = detail?.revisions.find(
            (r) => r.number === m.revision,
          );
          if (!detail || !revision)
            throw new Error(`没有找到记忆提议 ${m.key} r${m.revision}`);
          return {
            key: m.key,
            label: `${m.entry_id} ${m.key} r${m.revision}`,
            revision,
            base: detail.current?.number ?? null,
            text: textOf(revision),
          };
        }),
      );
    } catch (cause) {
      setMode("view");
      setError(`未能读取记忆提议：${describeWriteError(cause)}`);
    } finally {
      setLoading(false);
    }
  };
  const write = async (run: () => Promise<void>) => {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setError("");
    try {
      await run();
      done();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };
  const fail = (prefix: string, cause: unknown): never => {
    throw new Error(`${prefix}${describeWriteError(cause)}`);
  };
  const confirm = () =>
    write(async () => {
      const edits =
        mode === "edit"
          ? (editing ?? []).filter(
              (e) => !saved.current.has(e.key) && changed(e),
            )
          : [];
      for (const e of edits) {
        const r = e.revision;
        try {
          await memory.save(e.key, {
            ...e.text,
            load: r.load,
            applies_to: r.applies_to,
            assets: r.assets,
            sources: r.sources.map(({ kind, ref }) => ({ kind, ref })),
            review_after: r.review_after,
            reason: `${name} 确认前所有者修改`,
            base_revision: e.base,
          });
        } catch (cause) {
          fail(`未能保存 ${e.label} 的修改：`, cause);
        }
        saved.current.add(e.key);
      }
      try {
        await client.decideDistillation(
          projectId,
          cardId,
          { number, verdict: "confirm" },
          key(`confirm@${number}`),
        );
      } catch (cause) {
        fail(saved.current.size ? "修改已保存，确认未完成：" : "", cause);
      }
    });
  const sendBack = () =>
    write(async () => {
      const reason = note.trim();
      try {
        await client.decideDistillation(
          projectId,
          cardId,
          { number, verdict: "return", note: reason },
          key(`return@${number}:${reason}`),
        );
      } catch (cause) {
        fail("", cause);
      }
    });
  const update = (index: number, field: keyof Text, value: string) =>
    setEditing((rows) =>
      rows?.map((row, j) =>
        j === index ? { ...row, text: { ...row.text, [field]: value } } : row,
      ),
    );
  const reason = note.trim();
  const returnInvalid = !reason || reason.length > DISTILLATION_LIMITS.note;
  const edited = mode === "edit" && (editing ?? []).some(changed);
  return (
    <NeedsRow
      label={`确认提炼 ${cardId} #${number}`}
      ids={
        <>
          {cardRef}
          <IdTag
            id={draft.entry_id}
            label="提炼草稿"
            href={cardHref(`entry-${draft.entry_id}`)}
          />
        </>
      }
      title={`确认提炼 #${number}：${draft.kind === "ui" ? "界面样式" : "规则"}`}
      summary={firstLine(draft.rule)}
      time={<Time value={item.updated_at} />}
      status={<StatusTag status="open" label="待确认" />}
      action={<NeedsOpenAction name={`处理 ${name}`} />}
    >
      <SettingsFacts>
        {item.request && (
          <SettingsFact label="提炼要求">{item.request}</SettingsFact>
        )}
        <SettingsFact label="适用范围">{draft.scope}</SettingsFact>
        <SettingsFact label="规则">{draft.rule}</SettingsFact>
        <SettingsFact label="正例">
          {list(draft.positive_examples).join("；")}
        </SettingsFact>
        <SettingsFact label="反例">
          {list(draft.negative_examples).join("；")}
        </SettingsFact>
        <SettingsFact label="来源卡">
          {draft.source_cards.map((id, i) => (
            <span key={id}>
              {i > 0 && "、"}
              <CardLink projectId={projectId} id={id} label="" />
            </span>
          ))}
        </SettingsFact>
        <SettingsFact label="受影响页面">
          {list(draft.affected_pages).join("；")}
        </SettingsFact>
        <SettingsFact label="项目记忆">
          {draft.memory.map((m, i) => (
            <span key={`${m.key}@${m.revision}`}>
              {i > 0 && "、"}
              <a
                href={routeHash({
                  kind: "memory",
                  projectId,
                  filters: { entry: m.key },
                })}
              >
                {m.entry_id} {m.key} r{m.revision}
              </a>{" "}
              {m.title}
            </span>
          ))}
        </SettingsFact>
        {draft.doc && (
          <SettingsFact label="设计文档">
            <code>{draft.doc.path}</code>
            {draft.doc.commit ? (
              <>
                {" "}
                提交 <code>{draft.doc.commit.slice(0, 12)}</code>
              </>
            ) : (
              "（待落地）"
            )}
            ：{draft.doc.change}
          </SettingsFact>
        )}
        {item.design_check && (
          <SettingsFact label="设计核对">
            <IdTag id={item.design_check.review_id} label="审核" /> 已通过
          </SettingsFact>
        )}
      </SettingsFacts>
      {!!item.image_attachments?.length && (
        <AttachmentList
          attachments={item.image_attachments}
          label="效果图"
          flow
          ordered
        />
      )}
      {mode === "edit" &&
        editing?.map((e, i) => (
          <SettingsSection key={e.key} title={e.label}>
            <SettingsDialogFields>
              <label>
                标题
                <Input
                  value={e.text.title}
                  disabled={busy || saved.current.has(e.key)}
                  onChange={(event) => update(i, "title", event.target.value)}
                />
              </label>
              <label>
                摘要
                <Textarea
                  rows={2}
                  value={e.text.summary}
                  disabled={busy || saved.current.has(e.key)}
                  onChange={(event) => update(i, "summary", event.target.value)}
                />
              </label>
              <label>
                正文
                <Textarea
                  rows={6}
                  value={e.text.body}
                  disabled={busy || saved.current.has(e.key)}
                  onChange={(event) => update(i, "body", event.target.value)}
                />
              </label>
            </SettingsDialogFields>
          </SettingsSection>
        ))}
      {mode === "return" && (
        <SettingsDialogFields>
          <label>
            退回原因
            <Textarea
              rows={3}
              required
              value={note}
              disabled={busy}
              aria-invalid={
                reason.length > DISTILLATION_LIMITS.note || undefined
              }
              onChange={(event) => setNote(event.target.value)}
            />
          </label>
        </SettingsDialogFields>
      )}
      <div data-needs-focus="">
        <NeedsFormActions>
          {mode === "return" ? (
            <>
              <Button
                disabled={busy}
                onClick={() => {
                  setMode(editing ? "edit" : "view");
                  setError("");
                }}
              >
                取消
              </Button>
              <Button
                variant="primary"
                disabled={busy || returnInvalid}
                onClick={() => void sendBack()}
              >
                退回 PM 重写
              </Button>
            </>
          ) : (
            <>
              {mode === "edit" ? (
                <Button
                  disabled={busy}
                  onClick={() => {
                    setMode("view");
                    setEditing(undefined);
                    setError("");
                  }}
                >
                  放弃修改
                </Button>
              ) : (
                <Button
                  disabled={busy || loading}
                  onClick={() => void startEdit()}
                >
                  修改文字
                </Button>
              )}
              <Button
                disabled={busy || loading}
                onClick={() => {
                  setMode("return");
                  setError("");
                }}
              >
                退回重写
              </Button>
              <Button
                variant="primary"
                disabled={busy || loading}
                onClick={() => void confirm()}
              >
                {edited ? "保存修改并确认" : "确认"}
              </Button>
            </>
          )}
        </NeedsFormActions>
      </div>
      <NeedsFormFeedback>
        <RequestFeedback
          interactive
          pending={busy || loading}
          pendingMessage={loading ? "正在读取记忆…" : "正在提交…"}
          error={
            error ||
            (mode === "return" && reason.length > DISTILLATION_LIMITS.note
              ? `退回原因最多 ${DISTILLATION_LIMITS.note} 字`
              : undefined)
          }
        />
      </NeedsFormFeedback>
    </NeedsRow>
  );
}
