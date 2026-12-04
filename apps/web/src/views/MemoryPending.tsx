import {
  type MemoryConflict,
  memoryDriftText,
  memoryLastUsed,
  memoryLoadItems,
  memoryLongUnused,
  memoryReviewDue,
  memoryRuleContradictions,
  memorySourceDrifted,
} from "@cardigan/domain";
import { useState } from "react";
import { describeError } from "../api.js";
import { EmptyState, StatusTag, Time } from "../components/Foundation.js";
import {
  NeedsFormActions,
  NeedsFormFeedback,
  NeedsList,
  NeedsOpenAction,
  NeedsRow,
} from "../components/layout/NeedsRowLayout.js";
import {
  SettingsFact,
  SettingsFacts,
} from "../components/layout/SettingsLayout.js";
import { RequestFeedback } from "../components/RequestFeedback.js";
import { Button } from "../components/ui/button.js";
import {
  authorLabel,
  type MemoryClient,
  type MemoryListItem,
  type MemoryProposalItem,
  revisionStatus,
  usageText,
} from "../memory-api.js";
import type { useResource } from "../useResource.js";
import { MemoryRevisionDiff } from "./MemoryDiff.js";

type Proposals = ReturnType<
  typeof useResource<{ readonly proposals: readonly MemoryProposalItem[] }>
>;

const isDue = (item: MemoryListItem, today: string) =>
  memoryReviewDue(item, today);

/**
 * C-882: long unused, counted in whole days from the start of `today`; an
 * entry also due for review is listed once, under 到期复核.
 */
const isUnused = (item: MemoryListItem, today: string) =>
  !isDue(item, today) && memoryLongUnused(item, `${today}T00:00:00.000Z`);

/** C-884: rules of one key group that may contradict each other. */
const contradictions = (entries: readonly MemoryListItem[]): MemoryConflict[] =>
  memoryRuleContradictions(memoryLoadItems(entries));

/**
 * What the 待处理 view's switch label counts: open proposals, due entries,
 * (C-882) entries nobody has used for long and (C-884) entries whose cited
 * repository files changed, each entry once, plus rules that may
 * contradict each other.
 */
export function pendingCount(
  proposals: readonly MemoryProposalItem[],
  entries: readonly MemoryListItem[],
  today: string,
): number {
  return (
    proposals.filter((p) => p.revision.status === "proposed").length +
    entries.filter(
      (item) =>
        isDue(item, today) ||
        isUnused(item, today) ||
        memorySourceDrifted(item),
    ).length +
    contradictions(entries).length
  );
}

/**
 * C-885: everything waiting on memory, in Needs You rows: proposals PM
 * Office has not handled, proposals waiting for the owner, entries past
 * their review date and proposals that went stale lately. A proposal row
 * unfolds into the old/new comparison (images side by side) and the
 * owner's 确认 / 驳回, which take effect at once.
 */
export function MemoryPending({
  client,
  proposals,
  entries,
  today,
  onOpen,
  onChanged,
}: {
  client: MemoryClient;
  proposals: Proposals;
  entries: readonly MemoryListItem[];
  today: string;
  onOpen: (key: string) => void;
  onChanged: () => void;
}) {
  const all = proposals.data?.proposals ?? [];
  const pm = all.filter(
    (p) =>
      p.revision.status === "proposed" && p.revision.review_stage !== "owner",
  );
  const owner = all.filter(
    (p) =>
      p.revision.status === "proposed" && p.revision.review_stage === "owner",
  );
  const stale = all.filter((p) => p.revision.status === "stale").reverse();
  const due = entries.filter((item) => isDue(item, today));
  const unused = entries.filter((item) => isUnused(item, today));
  const drifted = entries.filter(memorySourceDrifted);
  const contradicting = contradictions(entries);
  const groups = [
    ["待所有者确认", owner],
    ["待确认提议", pm],
  ] as const;
  return (
    <>
      <RequestFeedback
        {...proposals}
        retry={proposals.reload}
        pendingMessage="正在加载待处理…"
      />
      {proposals.data &&
        owner.length +
          pm.length +
          drifted.length +
          contradicting.length +
          due.length +
          unused.length +
          stale.length ===
          0 && <EmptyState>没有待处理的记忆</EmptyState>}
      {groups.map(
        ([title, items]) =>
          items.length > 0 && (
            <NeedsList
              key={title}
              label={title}
              title={`${title}（${items.length}）`}
            >
              {items.map((item) => (
                <ProposalRow
                  key={item.revision.id}
                  client={client}
                  item={item}
                  onOpen={onOpen}
                  onChanged={onChanged}
                />
              ))}
            </NeedsList>
          ),
      )}
      {drifted.length > 0 && (
        <NeedsList label="来源有变" title={`来源有变（${drifted.length}）`}>
          {drifted.map((item) => (
            <NeedsRow
              key={item.entry.id}
              label={`来源有变 ${item.entry.key}`}
              ids={<code>{item.entry.key}</code>}
              title={item.current?.title ?? item.entry.key}
              summary={(item.drift ?? []).map(memoryDriftText).join("；")}
              time={<Time value={item.drift?.[0]?.detected_at} />}
              action={
                <Button
                  variant="primary"
                  aria-haspopup="dialog"
                  aria-label={`查看 ${item.entry.key}`}
                  onClick={() => onOpen(item.entry.key)}
                >
                  查看
                </Button>
              }
            />
          ))}
        </NeedsList>
      )}
      {contradicting.length > 0 && (
        <NeedsList
          label="规则可能矛盾"
          title={`规则可能矛盾（${contradicting.length}）`}
        >
          {contradicting.map((c) => (
            <NeedsRow
              key={c.line}
              label={`规则可能矛盾 ${c.key} ${c.against_key ?? ""}`}
              ids={
                <>
                  <code>{c.key}</code> <code>{c.against_key}</code>
                </>
              }
              title={c.line}
              action={
                <Button
                  variant="primary"
                  aria-haspopup="dialog"
                  aria-label={`查看 ${c.key}`}
                  onClick={() => onOpen(c.key)}
                >
                  查看
                </Button>
              }
            />
          ))}
        </NeedsList>
      )}
      {due.length > 0 && (
        <NeedsList label="到期复核" title={`到期复核（${due.length}）`}>
          {due.map((item) => (
            <NeedsRow
              key={item.entry.id}
              label={`到期复核 ${item.entry.key}`}
              ids={<code>{item.entry.key}</code>}
              title={item.current?.title ?? item.entry.key}
              summary={item.current?.summary}
              time={`复核日期 ${item.current?.review_after ?? ""}`}
              action={
                <Button
                  variant="primary"
                  aria-haspopup="dialog"
                  aria-label={`查看 ${item.entry.key}`}
                  onClick={() => onOpen(item.entry.key)}
                >
                  查看
                </Button>
              }
            />
          ))}
        </NeedsList>
      )}
      {unused.length > 0 && (
        <NeedsList label="长期未用" title={`长期未用（${unused.length}）`}>
          {unused.map((item) => (
            <NeedsRow
              key={item.entry.id}
              label={`长期未用 ${item.entry.key}`}
              ids={<code>{item.entry.key}</code>}
              title={item.current?.title ?? item.entry.key}
              summary={usageText(item)}
              time={
                memoryLastUsed(item.usage) ? (
                  <Time value={memoryLastUsed(item.usage)} />
                ) : (
                  "从未使用"
                )
              }
              action={
                <Button
                  variant="primary"
                  aria-haspopup="dialog"
                  aria-label={`查看 ${item.entry.key}`}
                  onClick={() => onOpen(item.entry.key)}
                >
                  查看
                </Button>
              }
            />
          ))}
        </NeedsList>
      )}
      {stale.length > 0 && (
        <NeedsList label="已过期提议" title={`已过期提议（${stale.length}）`}>
          {stale.map((item) => (
            <NeedsRow
              key={item.revision.id}
              muted
              label={`已过期提议 ${item.entry.key} r${item.revision.number}`}
              ids={
                <code>
                  {item.entry.key} r{item.revision.number}
                </code>
              }
              title={item.revision.title}
              summary={item.revision.reason}
              time={<Time value={item.revision.decided_at} />}
              status={<StatusTag {...revisionStatus(item.revision)} />}
              action={
                <Button
                  aria-haspopup="dialog"
                  aria-label={`查看 ${item.entry.key}`}
                  onClick={() => onOpen(item.entry.key)}
                >
                  查看
                </Button>
              }
            />
          ))}
        </NeedsList>
      )}
    </>
  );
}

function ProposalRow({
  client,
  item,
  onOpen,
  onChanged,
}: {
  client: MemoryClient;
  item: MemoryProposalItem;
  onOpen: (key: string) => void;
  onChanged: () => void;
}) {
  const { entry, revision, current } = item;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const name = `${entry.key} r${revision.number}`;
  const decide = async (verdict: "confirm" | "reject") => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await client.decide(revision.id, verdict);
    } catch (cause) {
      setError(describeError(cause));
    } finally {
      setBusy(false);
      onChanged();
    }
  };
  const change =
    revision.change === "retire"
      ? "提议作废"
      : current
        ? `修改 r${current.number} → r${revision.number}`
        : "新建";
  return (
    <NeedsRow
      label={`提议 ${name}`}
      ids={<code>{name}</code>}
      title={revision.title}
      summary={
        revision.owner_summary?.join(" ") ??
        `${change} · ${authorLabel(revision.author)}${revision.reason ? `：${revision.reason}` : ""}`
      }
      time={<Time value={revision.created_at} />}
      status={<StatusTag {...revisionStatus(revision)} />}
      action={<NeedsOpenAction name={`处理 ${name}`} />}
    >
      <SettingsFacts>
        <SettingsFact label="变更">{change}</SettingsFact>
        <SettingsFact label="提议人">
          {authorLabel(revision.author)}
        </SettingsFact>
        <SettingsFact label="理由">{revision.reason || "—"}</SettingsFact>
        {revision.owner_summary && (
          <SettingsFact label="概述">
            {revision.owner_summary.join(" ")}
          </SettingsFact>
        )}
      </SettingsFacts>
      {revision.change === "retire" ? (
        <p>
          {change}：{revision.reason || "—"}
        </p>
      ) : current ? (
        <MemoryRevisionDiff
          from={current}
          to={revision}
          fromTitle={`r${current.number}（当前）`}
          toTitle={`r${revision.number}（提议）`}
          assets={item.assets}
          href={client.assetHref}
        />
      ) : (
        <p>{revision.summary}</p>
      )}
      <NeedsFormActions>
        <Button aria-haspopup="dialog" onClick={() => onOpen(entry.key)}>
          打开记忆
        </Button>
        <Button disabled={busy} onClick={() => void decide("reject")}>
          驳回
        </Button>
        <Button
          variant="primary"
          disabled={busy}
          onClick={() => void decide("confirm")}
        >
          确认
        </Button>
      </NeedsFormActions>
      <NeedsFormFeedback>
        <RequestFeedback
          interactive
          pending={busy}
          pendingMessage="正在提交…"
          error={error}
        />
      </NeedsFormFeedback>
    </NeedsRow>
  );
}
