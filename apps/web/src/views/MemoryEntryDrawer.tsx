import {
  memoryDriftText,
  memoryLastUsed,
  wasEffective,
} from "@cardigan/domain";
import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, describeError } from "../api.js";
import { Drawer } from "../components/Drawer.js";
import { StatusTag, Time } from "../components/Foundation.js";
import { CardDetailLayout } from "../components/layout/CardDetailLayout.js";
import { DataTableCell } from "../components/layout/DataTableLayout.js";
import {
  SettingsConfirmDialog,
  SettingsDialogFields,
  SettingsFact,
  SettingsFacts,
  SettingsMarkdown,
  SettingsRowActions,
  SettingsSection,
  SettingsTable,
  settingsDrawerClassName,
} from "../components/layout/SettingsLayout.js";
import { RequestFeedback } from "../components/RequestFeedback.js";
import { Button } from "../components/ui/button.js";
import { Input } from "../components/ui/input.js";
import { SelectControl } from "../components/ui/select-control.js";
import { Switch } from "../components/ui/switch.js";
import {
  TableBody,
  TableHead,
  TableHeader,
  TableRow,
} from "../components/ui/table.js";
import { useDraftLeaveGuard } from "../components/useDraftLeaveGuard.js";
import {
  authorLabel,
  entryStatus,
  keyGroup,
  MEMORY_KIND_LABELS,
  MEMORY_LOAD_LABELS,
  MEMORY_NEW_ENTRY,
  type MemoryClient,
  type MemoryDetail,
  type MemoryRevision,
  revisionStatus,
  usageText,
} from "../memory-api.js";
import { useResource } from "../useResource.js";
import { appliesText, MemoryRevisionDiff, SourceList } from "./MemoryDiff.js";
import { MemoryEditForm } from "./MemoryEditForm.js";
import { MemoryGallery } from "./MemoryGallery.js";

/** One write at a time; the reply refreshes the detail and the list. */
function useMemoryWrite(onDone: () => void) {
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const sending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const run = useCallback(
    async (action: () => Promise<unknown>, done: string) => {
      if (sending.current) return;
      sending.current = true;
      setBusy(true);
      setError("");
      setMessage("");
      try {
        await action();
        if (alive.current) setMessage(done);
      } catch (cause) {
        if (alive.current) setError(describeError(cause));
      } finally {
        sending.current = false;
        if (alive.current) {
          setBusy(false);
          onDone();
        }
      }
    },
    [onDone],
  );
  return { busy, error, message, run };
}

/**
 * C-885: one memory entry in the card detail drawer frame. Reading shows the
 * current content, images, open proposals, the version history and a
 * comparison of any two versions; the owner's buttons (作废/恢复, 回退,
 * 确认/驳回, 需所有者确认) each submit at once. 编辑 swaps the content for
 * the edit form, which saves everything as one new version.
 */
export function MemoryEntryDrawer({
  client,
  projectId,
  entryKey,
  refresh,
  onClose,
  onChanged,
  onCreated,
}: {
  client: MemoryClient;
  projectId: string;
  /** Undefined: a new entry. */
  entryKey: string | undefined;
  /** Bumped when the page sees this entry change (memory events). */
  refresh: number;
  onClose: () => void;
  /** Any write that changed memory: the page reloads its list. */
  onChanged: () => void;
  onCreated: (key: string) => void;
}) {
  const isNew = entryKey === undefined;
  const [editing, setEditing] = useState(isNew);
  const [dirty, setDirty] = useState(false);
  const [saves, setSaves] = useState(0);
  const load = useCallback(
    () =>
      entryKey === undefined
        ? Promise.resolve(undefined)
        : client.detail(entryKey),
    [client, entryKey],
  );
  const detail = useResource(load, refresh + saves);
  const data = detail.data;
  const changed = useCallback(() => {
    setSaves((n) => n + 1);
    onChanged();
  }, [onChanged]);
  const write = useMemoryWrite(changed);
  const [retiring, setRetiring] = useState(false);
  const [reason, setReason] = useState("");
  const [note, setNote] = useState("");
  const guard = useDraftLeaveGuard(
    editing && dirty,
    projectId,
    `memory:${entryKey ?? ""}`,
    () => setDirty(false),
    "放弃未保存的修改？",
    // Only this entry's drawer keeps the draft (other views of the page too).
    (route) =>
      route.kind === "memory" &&
      route.filters?.entry === (entryKey ?? MEMORY_NEW_ENTRY),
  );
  const close = () => {
    if (write.busy) return;
    guard.ask(onClose);
  };
  const key = data?.entry.key ?? entryKey ?? "";
  const title = isNew
    ? "新建记忆"
    : (data?.current?.title ?? data?.revisions[0]?.title ?? key);
  const busy = write.busy;
  return (
    <Drawer
      className={settingsDrawerClassName}
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
      title={isNew ? title : `${key} · ${title}`}
      description={isNew ? "新建记忆" : `记忆 ${key} 详情`}
      initialFocus="close"
      actions={
        data && !editing ? (
          <>
            {data.entry.status === "retired" ? (
              <Button
                disabled={busy}
                onClick={() =>
                  void write.run(() => client.restore(key), "已恢复")
                }
              >
                恢复
              </Button>
            ) : (
              data.entry.status === "active" && (
                <Button
                  disabled={busy}
                  aria-haspopup="dialog"
                  onClick={() => {
                    setReason("");
                    setRetiring(true);
                  }}
                >
                  作废
                </Button>
              )
            )}
            {data.entry.status !== "retired" && (
              <Button
                variant="primary"
                disabled={busy}
                onClick={() => {
                  setNote("");
                  setEditing(true);
                }}
              >
                编辑
              </Button>
            )}
          </>
        ) : undefined
      }
    >
      <CardDetailLayout
        className="card-page-drawer"
        aria-label={isNew ? "新建记忆" : `记忆 ${key}`}
      >
        <RequestFeedback message={note || write.message} />
        {!isNew && (
          <RequestFeedback
            {...detail}
            retry={detail.reload}
            pendingMessage="正在加载记忆…"
          />
        )}
        <RequestFeedback
          interactive
          pending={busy}
          pendingMessage="正在提交…"
          error={write.error}
        />
        {editing && (isNew || data) && (
          <MemoryEditForm
            client={client}
            detail={data}
            onDirtyChange={setDirty}
            onCancel={() =>
              guard.ask(() => (isNew ? onClose() : setEditing(false)))
            }
            onLatest={changed}
            onSaved={(revision, savedKey) => {
              setDirty(false);
              onChanged();
              if (isNew) onCreated(savedKey);
              else {
                setSaves((n) => n + 1);
                setEditing(false);
                setNote(`已保存为 r${revision}`);
              }
            }}
          />
        )}
        {data && !editing && (
          <EntryView
            client={client}
            projectId={projectId}
            detail={data}
            busy={busy}
            run={write.run}
          />
        )}
        {data && (
          <VersionSections
            client={client}
            detail={data}
            busy={busy || editing}
            run={write.run}
          />
        )}
        {guard.dialog}
      </CardDetailLayout>
      <SettingsConfirmDialog
        open={retiring}
        title={`作废 ${key}？`}
        description="可以恢复。"
        describe={false}
        cancelLabel="取消"
        confirmLabel="作废"
        destructive
        confirmDisabled={reason.trim() === ""}
        onCancel={() => setRetiring(false)}
        onConfirm={() => {
          setRetiring(false);
          void write.run(() => client.retire(key, reason.trim()), "已作废");
        }}
      >
        <SettingsDialogFields>
          <label>
            作废原因
            <Input value={reason} onChange={(e) => setReason(e.target.value)} />
          </label>
        </SettingsDialogFields>
      </SettingsConfirmDialog>
    </Drawer>
  );
}

function EntryView({
  client,
  projectId,
  detail,
  busy,
  run,
}: {
  client: MemoryClient;
  projectId: string;
  detail: MemoryDetail;
  busy: boolean;
  run: (action: () => Promise<unknown>, done: string) => Promise<void>;
}) {
  const { entry } = detail;
  const shown = detail.current ?? detail.revisions[0];
  const status = entryStatus(entry);
  const group = keyGroup(entry.key);
  const delegationLabel = `授权 PM 确认 ${group}/ 组`;
  const lastUsed = memoryLastUsed(detail.usage);
  return (
    <>
      <SettingsSection title="内容">
        <SettingsFacts>
          <SettingsFact label="键">
            <code>{entry.key}</code>
          </SettingsFact>
          <SettingsFact label="类型">
            {MEMORY_KIND_LABELS[entry.kind]}
          </SettingsFact>
          <SettingsFact label="状态">
            <StatusTag {...status} />
            {entry.retired_reason ? ` ${entry.retired_reason}` : ""}
          </SettingsFact>
          <SettingsFact label="当前版本">
            {detail.current ? `r${detail.current.number}` : "—"}
          </SettingsFact>
          {shown && (
            <>
              <SettingsFact label="加载方式">
                {MEMORY_LOAD_LABELS[shown.load]}
              </SettingsFact>
              <SettingsFact label="适用条件">
                {appliesText(shown.applies_to)}
              </SettingsFact>
              <SettingsFact label="来源">
                <SourceList projectId={projectId} sources={shown.sources} />
              </SettingsFact>
              {detail.drift && detail.drift.length > 0 && (
                <SettingsFact label="来源有变">
                  {detail.drift.map(memoryDriftText).join("；")}
                </SettingsFact>
              )}
              <SettingsFact label="复核日期">
                {shown.review_after ?? "—"}
              </SettingsFact>
            </>
          )}
          <SettingsFact label="需所有者确认">
            <Switch
              aria-label="需所有者确认"
              checked={entry.owner_confirm}
              aria-disabled={busy || undefined}
              onCheckedChange={(value) => {
                if (busy) return;
                void run(
                  () => client.setOwnerConfirm(entry.key, value),
                  value ? "已改为需所有者确认" : "已改为 PM 可确认",
                );
              }}
            />
          </SettingsFact>
          {/* C-882: delegation is a project grant; other layers stay the owner's. */}
          {entry.owner_confirm && group && entry.scope === "project" && (
            <SettingsFact label={delegationLabel}>
              <Switch
                aria-label={delegationLabel}
                checked={detail.owner_delegation === group}
                aria-disabled={busy || undefined}
                onCheckedChange={(value) => {
                  if (busy) return;
                  void run(
                    () => client.setDelegation(group, value),
                    value
                      ? `已授权 PM 确认 ${group}/ 组`
                      : `已收回 ${group}/ 组的授权`,
                  );
                }}
              />
            </SettingsFact>
          )}
          <SettingsFact label="使用">{usageText(detail)}</SettingsFact>
          <SettingsFact label="最近使用">
            {lastUsed ? <Time value={lastUsed} /> : "从未使用"}
          </SettingsFact>
          <SettingsFact label="更新时间">
            <Time value={entry.updated_at} />
          </SettingsFact>
        </SettingsFacts>
      </SettingsSection>
      {shown && (
        <>
          <SettingsSection title="摘要">
            <p>{shown.summary}</p>
          </SettingsSection>
          <SettingsSection title="正文">
            <SettingsMarkdown label="正文" source={shown.body} />
          </SettingsSection>
          {shown.assets.length > 0 && (
            <SettingsSection title="参考图">
              <MemoryGallery
                label="参考图"
                refs={shown.assets}
                assets={detail.assets}
                href={client.assetHref}
              />
            </SettingsSection>
          )}
        </>
      )}
    </>
  );
}

const revisionTitle = (r: MemoryRevision, current: MemoryRevision | null) =>
  `r${r.number}${r.id === current?.id ? "（当前）" : ""}`;

/**
 * Open proposals with the owner's 确认 / 驳回, the version history with
 * 回退到此版, and the comparison of any two versions.
 */
function VersionSections({
  client,
  detail,
  busy,
  run,
}: {
  client: MemoryClient;
  detail: MemoryDetail;
  busy: boolean;
  run: (action: () => Promise<unknown>, done: string) => Promise<void>;
}) {
  const { entry, current, revisions } = detail;
  const open = revisions.filter((r) => r.status === "proposed");
  const snapshot = { entry, revisions };
  const canRollBack = (r: MemoryRevision) =>
    entry.status === "active" &&
    entry.kind !== "fact" &&
    r.id !== current?.id &&
    wasEffective(snapshot, r);
  const [from, setFrom] = useState(() =>
    String(revisions[1]?.number ?? revisions[0]?.number ?? ""),
  );
  const [to, setTo] = useState(() =>
    String(current?.number ?? revisions[0]?.number ?? ""),
  );
  const pick = (n: string) => revisions.find((r) => String(r.number) === n);
  const fromRevision = pick(from);
  const toRevision = pick(to);
  const options = revisions.map((r) => (
    <option key={r.id} value={String(r.number)}>
      {revisionTitle(r, current)} {revisionStatus(r).label}
    </option>
  ));
  return (
    <>
      {open.map((proposal) => (
        <SettingsSection
          key={proposal.id}
          title={`待处理提议 r${proposal.number}`}
        >
          <SettingsFacts>
            <SettingsFact label="状态">
              <StatusTag {...revisionStatus(proposal)} />
            </SettingsFact>
            <SettingsFact label="提议人">
              {authorLabel(proposal.author)}
            </SettingsFact>
            <SettingsFact label="理由">{proposal.reason || "—"}</SettingsFact>
            {proposal.owner_summary && (
              <SettingsFact label="概述">
                {proposal.owner_summary.join(" ")}
              </SettingsFact>
            )}
          </SettingsFacts>
          {proposal.change === "retire" ? (
            <p>提议作废这条记忆</p>
          ) : current ? (
            <MemoryRevisionDiff
              from={current}
              to={proposal}
              fromTitle={`r${current.number}（当前）`}
              toTitle={`r${proposal.number}（提议）`}
              assets={detail.assets}
              href={client.assetHref}
            />
          ) : null}
          <SettingsRowActions>
            <Button
              disabled={busy}
              onClick={() =>
                void run(
                  () => client.decide(proposal.id, "reject"),
                  `已驳回 r${proposal.number}`,
                )
              }
            >
              驳回
            </Button>
            <Button
              variant="primary"
              disabled={busy}
              onClick={() =>
                void run(
                  () => client.decide(proposal.id, "confirm"),
                  `已确认 r${proposal.number}`,
                )
              }
            >
              确认
            </Button>
          </SettingsRowActions>
        </SettingsSection>
      ))}
      <SettingsSection title="版本历史">
        <SettingsTable aria-label="版本历史">
          <TableHeader>
            <TableRow>
              <TableHead>版本</TableHead>
              <TableHead>状态</TableHead>
              <TableHead>理由</TableHead>
              <TableHead>作者</TableHead>
              <TableHead>时间</TableHead>
              <TableHead>操作</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {revisions.map((r) => (
              <TableRow key={r.id} current={r.id === current?.id}>
                <DataTableCell nowrap data-record="lead">
                  {revisionTitle(r, current)}
                </DataTableCell>
                <DataTableCell nowrap data-label="状态">
                  <StatusTag {...revisionStatus(r)} />
                </DataTableCell>
                <DataTableCell data-label="理由">
                  {r.reason || "—"}
                </DataTableCell>
                <DataTableCell nowrap data-label="作者">
                  {authorLabel(r.author)}
                </DataTableCell>
                <DataTableCell nowrap data-label="时间">
                  <Time value={r.created_at} />
                </DataTableCell>
                <DataTableCell nowrap data-record="aside">
                  {canRollBack(r) && (
                    <Button
                      disabled={busy}
                      onClick={() =>
                        void run(
                          () => client.rollback(entry.key, r.id),
                          `已回退到 r${r.number} 的内容，生成了新版本`,
                        )
                      }
                    >
                      回退到 r{r.number}
                    </Button>
                  )}
                </DataTableCell>
              </TableRow>
            ))}
          </TableBody>
        </SettingsTable>
      </SettingsSection>
      {revisions.length > 1 && (
        <SettingsSection title="版本对比">
          <SettingsRowActions>
            <SelectControl
              aria-label="对比的旧版本"
              value={from}
              onValueChange={setFrom}
            >
              {options}
            </SelectControl>
            <SelectControl
              aria-label="对比的新版本"
              value={to}
              onValueChange={setTo}
            >
              {options}
            </SelectControl>
          </SettingsRowActions>
          {fromRevision && toRevision && (
            <MemoryRevisionDiff
              from={fromRevision}
              to={toRevision}
              assets={detail.assets}
              href={client.assetHref}
            />
          )}
        </SettingsSection>
      )}
    </>
  );
}

/** A save refused because the entry moved on (base_revision mismatch). */
export const isConflict = (cause: unknown) =>
  cause instanceof ApiError && cause.code === "stale_target";
