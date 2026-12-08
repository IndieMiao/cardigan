import {
  type Assignment,
  type CardId,
  type CommandState,
  eventsOfType,
  type Notification,
  type ProjectId,
  type PromptBinding,
  type Run,
  type Runtime,
  type RuntimeObservation,
  type RuntimeRef,
  retirementOwnsSession,
  runsOf,
  systemEndedTurn,
} from "@cardigan/domain";
import {
  boundIdlePrompt,
  recordWakeRefusal,
  sessionHarness,
  turnSessionKey,
} from "@cardigan/host";
import { loadCommandState } from "@cardigan/mcp-server";
import { payloadString, payloadStrings } from "@cardigan/router";
import {
  type BellAttempt,
  moveNotification,
  type Store,
  type StoreTransactionContext,
} from "@cardigan/store";
import {
  alertAudience,
  dispatchAlert,
  hostOpsAlertRecipient,
} from "./dispatch-alert.js";
import type { StandingResolver } from "./dispatch-inbox.js";

export function keptPromptBinding(
  project: ProjectId,
  a: Assignment,
  harness: Run["harness"],
): PromptBinding | undefined {
  if (
    a.idle_retirement?.phase === "waiting" &&
    a.idle_retirement.evidence?.reason === "kept_terminal" &&
    retirementOwnsSession(a) &&
    (harness === "codex" || harness === "claude-code")
  )
    return { project_id: project, assignment_id: a.id, harness };
}

/** C-922: default spacing of bound-prompt reads for one continuing turn. */
export const CONTINUING_PROMPT_INTERVAL_MS = 30_000;

/**
 * C-922 (C-921 R-14332): an Agent may end its harness turn while its Run is
 * still running, e.g. to wait for a precheck bell. hc reports `unknown` for
 * Claude Code and Codex (C-838), so the continuing-turn guard never found an
 * idle state and deferred the bell until host ops escalation. The bound empty
 * editor (C-626/C-838/C-849) is the idle evidence then; the adapter repeats it
 * inside the send slot. Reads are spaced per turn so a working session is not
 * read on every dispatcher pass.
 */
export class ContinuingTurnPrompt {
  private readonly next = new Map<string, number>();
  constructor(
    private readonly runtime: Pick<Runtime, "observe_prompt">,
    private readonly intervalMs = CONTINUING_PROMPT_INTERVAL_MS,
  ) {}
  async observe(
    state: CommandState,
    a: Assignment,
    turn: Run,
    ref: RuntimeRef,
    observed: RuntimeObservation,
    at: string,
  ): Promise<PromptBinding | undefined> {
    if (
      observed.process !== "alive" ||
      observed.agent !== "unknown" ||
      observed.kept ||
      !this.runtime.observe_prompt
    )
      return;
    const harness = sessionHarness(state, a);
    if (harness !== "claude-code" && harness !== "codex") return;
    const now = Date.parse(at);
    for (const [key, due] of this.next) if (due <= now) this.next.delete(key);
    const key = `${state.project_id}/${a.id}/${turn.id}`;
    if (this.next.has(key)) return;
    this.next.set(key, now + this.intervalMs);
    const binding = {
      project_id: state.project_id,
      assignment_id: a.id,
      harness,
    } as const;
    return (await boundIdlePrompt(this.runtime, ref, binding))
      ? binding
      : undefined;
  }
}

/** C-922: the delivery basis of a bell typed into a continuing turn's empty editor. */
export function recordContinuingPromptBell(
  store: Store,
  owner: Assignment,
  attempt: BellAttempt,
  turn: Run,
  notes: readonly Notification[],
  at: string,
) {
  store.uow.run((tx) => {
    const state = loadCommandState(tx, attempt.project_id);
    const card =
      notes[0]?.card_id ??
      state.work_items.find((w) => w.id === owner.work_item_id)?.card_id;
    dispatchAlert(tx, store, state, at, {
      assignment: owner,
      card_id: card,
      run_id: turn.id,
      type: "continuing_turn_bell_sent",
      reason: "continuing_turn",
      activity_source: "bound_idle_prompt",
      notification_ids: attempt.notification_ids,
      audience: "activity_log",
    });
  });
}

/** CandidateIndex groups unread retries by their original Run, separately from new work. */
export function previousInboxTurn(
  state: CommandState,
  owner: Assignment,
  notes: readonly Notification[],
) {
  const note = notes[0];
  const reminder =
    note?.attempts &&
    note.run_id &&
    runsOf(state.runs, owner.id).find(
      (r) => r.id === note.run_id && r.status === "completed",
    );
  if (reminder) return { turn: reminder, reason: "unread_reminder" } as const;
  const turn = owner.runtime_ref && systemEndedTurn(state, owner);
  if (turn) return { turn, reason: "system_finished_turn" } as const;
}

/** Exclude only notices already claimed by this system-ended turn's own deadline. */
export function systemTurnWaitingNotes(state: CommandState, owner: Assignment) {
  const turn = owner.runtime_ref && systemEndedTurn(state, owner);
  return new Set(
    turn
      ? eventsOfType(state.events, "bell_wake_deferred")
          .filter(
            (e) =>
              payloadString(e.payload, "assignment_id") === owner.id &&
              payloadString(e.payload, "run_id") === turn.id &&
              payloadString(e.payload, "reason") === "system_finished_turn",
          )
          .flatMap((e) => payloadStrings(e.payload, "notification_ids"))
      : [],
  );
}

/** Commit the deadline with the positive non-write receipt, not when its next retry is due. */
export function settleRefusedWake(
  store: Store,
  attempt: BellAttempt,
  owner: Assignment,
  at: string,
  observation: string,
  timeoutMs: number,
  standing?: StandingResolver,
) {
  recordWakeRefusal(store, attempt, owner, at, (tx, turn) => {
    const notes = store.listNotifications({
      project_id: attempt.project_id,
      ids: attempt.notification_ids,
      statuses: ["pending", "belled", "delivery_failed"],
    });
    if (attempt.notification_ids.length && !notes.length) return;
    recordTurnWait(tx, store, loadCommandState(tx, attempt.project_id), at, {
      owner,
      turn,
      reason: "first_write_guard",
      observation,
      notes,
      timeoutMs,
      standing,
    });
  });
}

/** Durable per-notification deadline. A restart or a new note in this stream cannot reset an older wait. */
export function recordTurnWait(
  tx: StoreTransactionContext,
  store: Store,
  state: CommandState,
  at: string,
  input: {
    owner: Assignment;
    turn: Run;
    reason:
      | "continuing_turn"
      | "system_finished_turn"
      | "unread_reminder"
      | "first_write_guard";
    observation: string;
    notes: readonly Notification[];
    queued_run_id?: Run["id"];
    observed_exit?: true;
    timeoutMs: number;
    standing?: StandingResolver | undefined;
  },
) {
  const { owner, turn, notes, reason, observation } = input;
  const card =
    notes[0]?.card_id ??
    (notes.length
      ? undefined
      : state.work_items.find((w) => w.id === owner.work_item_id)?.card_id);
  const ids = notes.map((n) => n.id);
  const matching = (type: string) =>
    eventsOfType(state.events, type).filter(
      (e) =>
        e.card_id === card &&
        payloadString(e.payload, "reason") === reason &&
        payloadString(e.payload, "run_id") === turn.id &&
        (ids.length > 0 ||
          payloadString(e.payload, "queued_run_id") === input.queued_run_id),
    );
  const waits = matching("bell_wake_deferred");
  const first = new Map<string, string>();
  for (const e of waits)
    for (const id of payloadStrings(e.payload, "notification_ids"))
      first.set(id, e.created_at);
  const common = {
    assignment: owner,
    card_id: card,
    run_id: turn.id,
    reason,
    activity_source: observation,
    ...(!ids.length && input.queued_run_id
      ? { queued_run_id: input.queued_run_id }
      : {}),
  };
  // Waiting for an idle client and preserving an already exited session are
  // different jobs. Route the latter immediately, without changing the timer
  // for a live/unknown terminal or giving a possibly stale observation stop authority.
  if (
    input.observed_exit &&
    reason === "system_finished_turn" &&
    input.queued_run_id
  ) {
    const session_key = turnSessionKey(owner);
    const seen = matching("bell_turn_recovery_due").some(
      (e) =>
        payloadString(e.payload, "queued_run_id") === input.queued_run_id &&
        payloadString(e.payload, "session_key") === session_key &&
        payloadString(e.payload, "activity_source") === "observed_local_exit",
    );
    if (!seen)
      dispatchAlert(tx, store, state, at, {
        ...common,
        type: "bell_turn_recovery_due",
        activity_source: "observed_local_exit",
        queued_run_id: input.queued_run_id,
        session_key,
        notification_ids: ids,
        audience: "activity_log",
      });
    return;
  }
  const unseen = ids.filter((id) => !first.has(id));
  const emptyWait = waits.find(
    (e) => !payloadStrings(e.payload, "notification_ids").length,
  );
  if (unseen.length || (!ids.length && !emptyWait)) {
    dispatchAlert(tx, store, state, at, {
      ...common,
      type: "bell_wake_deferred",
      notification_ids: unseen,
      audience: "activity_log",
    });
  }
  const expired = (since: string | undefined) =>
    since !== undefined &&
    Date.parse(at) - Date.parse(since) >= input.timeoutMs;
  const overdue = ids.filter((id) => expired(first.get(id)));
  if (
    !overdue.length &&
    (ids.length ||
      !expired(emptyWait?.created_at) ||
      matching("bell_wake_escalated").some(
        (e) => !payloadStrings(e.payload, "notification_ids").length,
      ))
  )
    return;
  // Keep the unread rows dispatchable: a replacement must ring the original seqs.
  if (reason === "system_finished_turn") {
    const previous = matching("bell_turn_recovery_due");
    const recorded = new Set(
      previous.flatMap((e) => payloadStrings(e.payload, "notification_ids")),
    );
    const newIds = overdue.filter((id) => !recorded.has(id));
    if (newIds.length || (!ids.length && !previous.length))
      dispatchAlert(tx, store, state, at, {
        ...common,
        type: "bell_turn_recovery_due",
        notification_ids: newIds,
        session_key: turnSessionKey(owner),
        // An empty bell belongs to an already queued Run. Never stop it.
        audience: newIds.length ? "activity_log" : "ops",
      });
    return;
  }
  handoffUnread(
    tx,
    store,
    state,
    at,
    { ...common, type: "bell_wake_escalated" },
    overdue,
    notes,
    input.standing,
  );
}

/** Transfer the original rows and notify a different recipient in the same transaction. */
export function handoffUnread(
  tx: StoreTransactionContext,
  store: Store,
  state: CommandState,
  at: string,
  incident: {
    assignment: Assignment;
    card_id: CardId | undefined;
    type: "standing_inbox_stalled" | "bell_wake_escalated";
    reason: string;
    run_id?: Run["id"];
    activity_source?: string;
  },
  ids: readonly string[],
  notes: readonly Notification[],
  standing?: StandingResolver,
) {
  for (const id of ids)
    moveNotification(store.database, {
      project_id: state.project_id,
      id,
      event: "needs_attention",
      at,
    });
  dispatchAlert(tx, store, state, at, {
    ...incident,
    notification_ids: ids,
    notifyHostOps: true,
    audience: hostOpsAlertRecipient(state, incident.assignment)
      ? "host_ops_only"
      : alertAudience(incident.assignment, state, standing, notes),
  });
}
