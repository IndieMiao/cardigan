import {
  type CardId,
  type Clock,
  type CommandState,
  type Decision,
  type Event,
  eventsOfType,
  MEMORY_DECISION_REMINDER_WINDOW_MS,
  MEMORY_UPDATE_SUGGESTED,
  type MemoryLedgerRecord,
  memoryDecisionReminderBody,
  memoryEntriesForDecision,
  type ProjectId,
  releaseChainOf,
  streamEventsBy,
} from "@cardigan/domain";
import { loadCommandState } from "@cardigan/mcp-server";
import {
  appendMemoryLedger,
  listMemory,
  recordNotification,
  type Store,
} from "@cardigan/store";
import type { StateLoader } from "./dispatch-state.js";

/**
 * C-882: layered memory M2, the host's part (plan §8 M2). One pass per
 * project on the dispatcher's tick:
 *
 * - A decision resolved in the last day that touches existing memory
 *   (`memoryEntriesForDecision`) gets one `memory_update_suggested` event on
 *   its card (or the project stream) with a timeline note, and PM Office on
 *   duty is rung. Once per resolution: the event is the durable marker.
 * - A verified test-package publication (`artifact_publication_verified`)
 *   and a completed publish-category to-do (`human_action_completed`) append
 *   one line to the project's fact ledger (`release/ledger`). Once per
 *   source event: the ledger write is idempotent on the event id.
 *
 * Advisory only: nothing here gates any work, and a failure is retried on a
 * later pass without blocking dispatch.
 */
export class MemoryGovernance {
  /** Source events already handled in this process, per project. */
  readonly #done = new Map<ProjectId, Set<string>>();
  readonly #warn: (line: string) => void;

  constructor(
    private readonly store: Store,
    private readonly clock: Clock,
    warn: (line: string) => void = () => {},
  ) {
    this.#warn = warn;
  }

  tick(project: ProjectId, loadState: StateLoader = loadCommandState): void {
    let done = this.#done.get(project);
    if (!done) {
      done = new Set();
      this.#done.set(project, done);
    }
    const state = this.store.uow.read((tx) => loadState(tx, project));
    const now = this.clock.now();
    this.#reminders(project, state, now, done);
    this.#ledger(project, state, now, done);
  }

  #reminders(
    project: ProjectId,
    state: CommandState,
    now: string,
    done: Set<string>,
  ) {
    const since = Date.parse(now) - MEMORY_DECISION_REMINDER_WINDOW_MS;
    const fresh = eventsOfType(state.events, "decision_resolved").filter(
      (e) => !done.has(e.id) && !(Date.parse(e.created_at) < since),
    );
    if (fresh.length === 0) return;
    let items: ReturnType<typeof listMemory> | undefined;
    for (const event of fresh) {
      const id = (event.payload as { decision_id?: unknown } | null)
        ?.decision_id;
      const q = state.decisions.find((d) => d.id === id);
      if (!q?.resolution) {
        done.add(event.id);
        continue;
      }
      items ??= listMemory(this.store, project);
      const { matches, omitted } = memoryEntriesForDecision(q, items);
      if (matches.length === 0) {
        done.add(event.id);
        continue;
      }
      try {
        remindOffice(this.store, project, q, event, matches, omitted, now);
        done.add(event.id);
      } catch (error) {
        this.#warn(
          `拍板 ${q.id} 的记忆提醒未写入，下次重试：${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  #ledger(
    project: ProjectId,
    state: CommandState,
    now: string,
    done: Set<string>,
  ) {
    // Only to-dos raised as publications count; skip the scan without any.
    const publishActions = new Set<unknown>(
      state.human_actions
        .filter((h) => h.category === "publish" && h.status === "done")
        .map((h) => h.id),
    );
    const sources = [
      ...eventsOfType(state.events, "artifact_publication_verified"),
      ...(publishActions.size > 0
        ? eventsOfType(state.events, "human_action_completed").filter((e) =>
            publishActions.has(
              (e.payload as { human_action_id?: unknown } | null)
                ?.human_action_id,
            ),
          )
        : []),
    ]
      .filter((e) => !done.has(e.id))
      // Lines go in time order, also when history is filled in at once.
      .sort((a, b) =>
        a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0,
      );
    for (const event of sources) {
      const record = ledgerRecord(state, event);
      if (!record) {
        done.add(event.id);
        continue;
      }
      try {
        const outcome = appendMemoryLedger(this.store, project, record, now);
        if (!outcome.appended)
          this.#warn(
            `项目 ${project} 的发版台账 ${outcome.key} 未追加（${LEDGER_SKIP[outcome.reason]}）：${record.entry_ref}`,
          );
        done.add(event.id);
      } catch (error) {
        // A record the rules refuse would be refused again: report it once.
        done.add(event.id);
        this.#warn(
          `项目 ${project} 的发版台账追加失败：${record.entry_ref}：${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }
}

const LEDGER_SKIP = {
  owner_confirm: "台账需所有者确认，系统不代写",
  retired: "台账已作废",
  not_fact: "该键不是 fact 类记忆",
  pending: "台账还没有生效版本",
  full: "台账续写份数已到上限",
} as const;

/** The timeline entry (`C-29#40`) of a card event, if it has one. */
function entryRef(state: CommandState, event: Event): string | undefined {
  if (!event.card_id) return undefined;
  return state.timeline.find(
    (t) => t.card_id === event.card_id && t.event_seq === event.seq,
  )?.short_id;
}

/** What a source event appends to the ledger; undefined when it adds nothing. */
export function ledgerRecord(
  state: CommandState,
  event: Event,
): MemoryLedgerRecord | undefined {
  const ref = entryRef(state, event);
  if (!ref) return undefined;
  const p = (event.payload ?? {}) as Record<string, unknown>;
  if (event.type === "artifact_publication_verified") {
    // `result` is `<url> · <size> bytes · SHA-256 <hex>` (publish_artifact).
    const parts = String(p.result ?? "").split(" · ");
    const url = parts[0] ?? "";
    const sha256 = /^SHA-256 ([0-9a-f]{64})$/u.exec(parts[2] ?? "")?.[1];
    if (
      !/^https:\/\//u.test(url) ||
      !sha256 ||
      typeof p.version !== "string" ||
      typeof p.versionCode !== "number" ||
      typeof p.decision_id !== "string" ||
      typeof p.attachment_id !== "string"
    )
      return undefined;
    const q = state.decisions.find((d) => d.id === p.decision_id);
    return {
      source: "publication",
      event_id: event.id,
      entry_ref: ref,
      at: event.created_at,
      decision_id: p.decision_id,
      attachment_id: p.attachment_id,
      version: p.version,
      version_code: p.versionCode,
      url,
      sha256,
      source_commit: releaseChainOf(q)?.source_commit ?? null,
    };
  }
  if (event.type === "human_action_completed") {
    const action = state.human_actions.find((h) => h.id === p.human_action_id);
    // Only to-dos raised as publications (e.g. a production deployment).
    if (action?.category !== "publish") return undefined;
    return {
      source: "human_action",
      event_id: event.id,
      entry_ref: ref,
      at: event.created_at,
      human_action_id: action.id,
      result:
        action.result?.text ?? (typeof p.result === "string" ? p.result : ""),
    };
  }
  return undefined;
}

/**
 * Append the reminder for one resolution and ring PM Office on duty, unless
 * an earlier pass (or another process) already did. One transaction.
 */
function remindOffice(
  store: Store,
  project: ProjectId,
  q: Decision,
  resolved: Event,
  matches: ReturnType<typeof memoryEntriesForDecision>["matches"],
  omitted: number,
  now: string,
) {
  const card = q.card_id as CardId | undefined;
  const body = memoryDecisionReminderBody(q, matches, omitted);
  store.uow.run((tx) => {
    const already = streamEventsBy(tx.events, project, card, "decision_id", [
      q.id,
    ]).some(
      (e) =>
        e.type === MEMORY_UPDATE_SUGGESTED &&
        (e.payload as { resolution_event_id?: unknown } | null)
          ?.resolution_event_id === resolved.id,
    );
    if (already) return;
    const seq = tx.ids.nextEventSequence(project, card);
    const event: Event = {
      id: tx.ids.nextEventId(),
      seq,
      ...(card ? { card_id: card } : {}),
      type: MEMORY_UPDATE_SUGGESTED,
      actor: { kind: "system", project_id: project },
      created_at: now,
      payload: {
        decision_id: q.id,
        resolution_event_id: resolved.id,
        entries: matches.map((m) => ({
          key: m.key,
          revision: m.revision,
          reasons: [...m.reasons],
        })),
        omitted,
        ...(card ? {} : { body }),
      },
    };
    tx.events.append(project, event);
    if (card) {
      const id = tx.ids.nextTimelineEntryId(project, card);
      tx.timeline.put(project, {
        id,
        short_id: id,
        card_id: card,
        event_seq: seq,
        type: "system",
        author: "system",
        decision_id: q.id,
        body,
        refs: [{ kind: "decision", id: q.id }],
        mentions: [],
        retracted: false,
        created_at: now,
      });
    }
    recordNotification(store.database, {
      project_id: project,
      event_id: event.id,
      seq,
      kind: "decision",
      at: now,
      recipient: { kind: "pm_office" },
      ...(card ? { card_id: card } : {}),
    });
  });
}
