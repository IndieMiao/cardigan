/**
 * C-1018: Needs You counts ask for the notices twice on every read, and the
 * merge, timeline and reminder lookups behind its rows once per decision or
 * event. Notices are now derived once per snapshot (and once per reader for
 * read marks), merge confirmations skip a thrown rejection per closed card,
 * and a decision's first timeline entry comes from a per-timeline index.
 * Each is checked here against the previous code, kept verbatim as the
 * reference, on random snapshots; the cache tests check that a later
 * snapshot (a new notice, a read mark, another reader) is never served an
 * earlier answer.
 */
import { expect, test } from "vitest";
import type {
  Card,
  Decision,
  Delivery,
  Event,
  TimelineEntry,
} from "../entities.js";
import { eventsOfTypes } from "../event-index.js";
import type { DecisionId, EventId, MemberId } from "../ids.js";
import { activeOwner } from "../member.js";
import { PM_MERGE_STALL_KIND } from "../pm-merge-stall-attention.js";
import { attempt, type CommandState } from "./core.js";
import { ATTACHED_HUMAN_WAIT_OVERDUE } from "./host-ops-attached-wait.js";
import { currentMergeContext, mergeContext } from "./merge-context.js";
import { type Notice, notices } from "./notices.js";
import { stalledSystemMerges } from "./queries.js";
import {
  STORY_SUMMARY_ESCALATED,
  STORY_SUMMARY_HANDED_OFF,
  storySummaryEscalationOpen,
  storySummaryHandedOff,
} from "./story-summary-handoff.js";
import {
  card,
  fixture,
  fixtureMembers,
  id,
  now,
  subject,
} from "./test-fixtures.js";

/** Deterministic PRNG so failures are reproducible. */
function rng(seed: number) {
  let s = seed >>> 0;
  return (n: number) => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s % n;
  };
}

const decisionOf = (n: number, card_id: string): Decision =>
  ({
    id: id("decision", n),
    card_id,
    raised_by: "assignment:A-1",
    kind: "choose",
    category: "general",
    question: `Question ${n}`,
    context: "Context",
    options: [{ key: "merge", description: "Merge", impact: "Merged" }],
    recommended: "merge",
    affected_cards: [card_id],
    affected_work_items: [],
    blocking: false,
    decider: "human",
    doc_refs: [],
    status: "open",
  }) as unknown as Decision;

// ---- Reference semantics (the code before C-1018, verbatim) ----

const field = (e: Event, key: string) => {
  const value =
    typeof e.payload === "object" &&
    e.payload !== null &&
    !Array.isArray(e.payload)
      ? (e.payload as Record<string, unknown>)[key]
      : undefined;
  return typeof value === "string" ? value : undefined;
};
const officeWaitKey = (e: Event) =>
  field(e, "wait_key") ?? field(e, "source_entry_id");
function noticeIndex(
  events: readonly Event[],
  readBy: (actor: Event["actor"]) => boolean,
) {
  const recovered = new Set<string | undefined>();
  const overdue = new Set<string | undefined>();
  const closed = new Set<string | undefined>();
  const ids = new Set<string>();
  // C-671: from the type index, so notices on closed cards count in `slim`.
  for (const e of eventsOfTypes(events, [
    "standing_pm_recovery_started",
    "office_wait_overdue",
    "office_wait_closed",
    "notices_read",
  ])) {
    if (e.actor.kind === "system") {
      if (e.type === "standing_pm_recovery_started")
        recovered.add(field(e, "source_recovery_event_id"));
      if (e.type === "office_wait_overdue") overdue.add(officeWaitKey(e));
      if (e.type === "office_wait_closed") closed.add(officeWaitKey(e));
    }
    if (
      e.type === "notices_read" &&
      readBy(e.actor) &&
      typeof e.payload === "object" &&
      e.payload !== null &&
      "notice_ids" in e.payload &&
      Array.isArray(e.payload.notice_ids)
    )
      for (const id of e.payload.notice_ids)
        if (typeof id === "string") ids.add(id);
  }
  return { read: ids, recovered, overdue, closed };
}
function noticeBody(e: Event) {
  const notice = field(e, "notice");
  if (notice) return notice;
  const option = field(e, "option_description") || field(e, "option") || "";
  const rationale = field(e, "rationale");
  return rationale ? `${option}。理由：${rationale}` : option;
}
/** Delegated events without a decision resolution, and the option they stand for. */
const noticeOnlyEvents = new Map([
  ["merge_changes_requested", "request_changes"],
  ["merge_check_requeued", "recheck"],
  // C-591: PM held a system-held merge confirmation.
  ["merge_confirmation_snoozed", "hold"],
]);
/** C-177: system alerts shown as notices; they resolve nothing. */
const systemNoticeEvents = new Map([
  [PM_MERGE_STALL_KIND, "stalled"],
  ["launch_model_changed", "主机启动模型已更改"],
  ["host_disk_space_low", "主机磁盘可用空间不足"],
  // C-666: a remote worker's free space fell below the threshold; one
  // reclaim of released Assignments' directories was started.
  ["worker_disk_space_low", "远程 worker 磁盘可用空间不足"],
  // C-656: /tmp or swap over threshold, with the largest users.
  ["host_memory_pressure", "主机 /tmp 或 swap 用量过高"],
  // C-390: human maintenance window began, timed out, ended or needs recovery.
  ["host_maintenance_notice", "主机维护"],
  ["launch_reload_failed", "主机启动配置重载失败"],
  ["host_role_upgraded", "默认角色已自动升级"],
  ["host_role_overlay_migrated", "定制角色已迁移为默认包加附加规则"],
  ["host_role_upgrade_deferred", "角色升级等待系统排查"],
  ["standing_role_rotated", "常驻会话已自动轮换"],
  ["standing_pm_rotated", "常驻 PM 已轮换"],
  ["standing_pm_recovered", "常驻 PM 已安排自动恢复"],
  ["standing_pm_recovery_started", "常驻 PM 已恢复执行"],
  ["standing_pm_stall_restarted", "常驻 PM 停滞，已自动重开会话"],
  ["standing_pm_stall_escalated", "常驻 PM 停滞已升级主机运维"],
  ["standing_pm_stall_handoff_delivered", "常驻 PM 停滞升级已转主机运维"],
  ["office_wait_started", "等待 PM Office"],
  ["office_wait_overdue", "PM Office 等待超时"],
  // C-968: a registered skill pack failed verification and was not installed.
  ["skill_pack_rejected", "技能包核验不通过，未装"],
  // C-600: a rebuilt session still had no native Card tools.
  ["mcp_session_failed", "会话 MCP 初始化失败"],
  // C-678: a session-ending host action waits for an attached human.
  [ATTACHED_HUMAN_WAIT_OVERDUE, "Agent 终端有人连着，动作在等待断开"],
  // C-762: a settled story waits on an external Office, then on PM Ops.
  [STORY_SUMMARY_ESCALATED, "需求总结待提交"],
  [STORY_SUMMARY_HANDED_OFF, "需求总结已转交 PM Ops"],
]);
/** Every type a notice can come from. */
const NOTICE_TYPES = [
  "card_hold_set",
  "card_hold_released",
  "human_action_completed",
  "ext_message_failed",
  "decision_resolved",
  "decision_provisionally_resolved",
  ...noticeOnlyEvents.keys(),
  ...systemNoticeEvents.keys(),
];
/**
 * C-988 (ADR 0013 §8): whose read marks count. Each member has their own; a
 * mark written before members carried an ID (C-987) belongs to the owner
 * recorded at migration (else the current owner). Without a reader, the
 * current administrator's view.
 */
function noticeReader(
  state: Pick<CommandState, "members" | "legacy_human_member_id">,
  reader: MemberId | undefined,
): (actor: Event["actor"]) => boolean {
  const owner = activeOwner(state.members)?.id;
  const who = reader ?? owner;
  const legacy = state.legacy_human_member_id ?? owner;
  return (actor) =>
    actor.kind === "human" &&
    (typeof actor.member_id === "string"
      ? actor.member_id === who
      : legacy !== undefined && legacy === who);
}

/** Newest first; one notice per delegated resolution, even for multi-card decisions. */
function referenceNotices(
  state: CommandState,
  reader?: MemberId,
): readonly Notice[] {
  const { read, recovered, overdue, closed } = noticeIndex(
    state.events,
    noticeReader(state, reader),
  );
  const decisions = new Map(state.decisions.map((q) => [q.id, q]));
  const seen = new Set<string>();
  const out: Notice[] = [];
  // seq is per card stream (§6.1); order across cards by time, then by the
  // time-ordered event id, so a newer notice is never pushed out by older ones.
  // C-671: candidates come from the type index (the sort below fixes the order).
  const candidates = eventsOfTypes(state.events, NOTICE_TYPES).filter(
    (e) =>
      ["card_hold_set", "card_hold_released"].includes(e.type) ||
      (e.type === "human_action_completed" &&
        e.actor.kind !== "human" &&
        !!field(e, "result")) ||
      e.type === "ext_message_failed" ||
      systemNoticeEvents.has(e.type) ||
      ((e.type === "decision_resolved" ||
        e.type === "decision_provisionally_resolved" ||
        noticeOnlyEvents.has(e.type)) &&
        (field(e, "via") === "delegated" ||
          (e.actor.kind === "system" &&
            e.type === "decision_resolved" &&
            field(e, "via") === "system_rule"))),
  );
  const chronological = candidates.sort(
    (a, b) =>
      Date.parse(a.created_at) - Date.parse(b.created_at) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  for (const e of chronological) {
    if (e.type === "human_action_completed" && e.actor.kind !== "human") {
      out.push({
        id: e.id,
        kind: "human_action",
        card_id: e.card_id ?? null,
        decision_id: null,
        question: `${field(e, "human_action_id")} ${e.actor.kind === "system" ? "系统已核销" : "后台已完成"}`,
        option: "已完成",
        resolved_by:
          e.actor.kind === "assignment"
            ? `assignment:${e.actor.assignment_id}`
            : "system",
        body: field(e, "result") ?? "",
        proxy_authority: null,
        at: e.created_at,
        read: read.has(e.id),
      });
      continue;
    }
    if (
      ["card_hold_set", "card_hold_released"].includes(e.type) &&
      (e.actor.kind === "human" ||
        (e.actor.kind === "assignment" && e.actor.role_id === "pm"))
    ) {
      out.push({
        id: e.id,
        kind: "decision",
        card_id: e.card_id ?? null,
        decision_id: null,
        question: "卡片暂停",
        option: e.type === "card_hold_set" ? "已暂停" : "已解除暂停",
        resolved_by: e.actor.kind === "human" ? "human" : "pm",
        body: noticeBody(e),
        proxy_authority: null,
        at: e.created_at,
        read: read.has(e.id),
      });
      continue;
    }
    if (e.type === "standing_pm_recovered" && recovered.has(e.id)) continue;
    // C-762: listed only while the story still waits for its summary.
    if (
      (e.type === STORY_SUMMARY_ESCALATED ||
        e.type === STORY_SUMMARY_HANDED_OFF) &&
      (!storySummaryEscalationOpen(state, e) ||
        (e.type === STORY_SUMMARY_ESCALATED &&
          !!e.card_id &&
          storySummaryHandedOff(state.events, e.card_id)))
    )
      continue;
    if (e.type === "office_wait_started" && overdue.has(officeWaitKey(e)))
      continue;
    if (
      ["office_wait_started", "office_wait_overdue"].includes(e.type) &&
      closed.has(officeWaitKey(e))
    )
      continue;
    if (
      e.type === "ext_message_failed" &&
      e.actor.kind === "system" &&
      e.payload &&
      typeof e.payload === "object" &&
      "final" in e.payload &&
      e.payload.final === true
    ) {
      out.push({
        id: e.id,
        kind: "external_message",
        card_id: e.card_id ?? null,
        decision_id: null,
        question: "外部提醒未能送达，请在工作台查看待办",
        option: "",
        resolved_by: "system",
        body: "外部提醒已停止重试。原事项仍可在工作台处理。",
        proxy_authority: null,
        at: e.created_at,
        read: read.has(e.id),
      });
      continue;
    }
    const systemNotice =
      systemNoticeEvents.has(e.type) && e.actor.kind === "system";
    if (
      !systemNotice &&
      (![
        "decision_resolved",
        "decision_provisionally_resolved",
        // P2a-1 §2.6: PM Ops returned or rechecked after a failed merge check.
        ...noticeOnlyEvents.keys(),
      ].includes(e.type) ||
        !(
          field(e, "via") === "delegated" ||
          (e.actor.kind === "system" &&
            e.type === "decision_resolved" &&
            field(e, "via") === "system_rule")
        ))
    )
      continue;
    const decision_id = field(e, "decision_id") as DecisionId | undefined;
    if (!decision_id && !systemNotice) continue;
    const q = decision_id ? decisions.get(decision_id) : undefined;
    const key = `${decision_id ?? e.id}/${e.type}/${e.created_at}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      id: e.id,
      kind: q?.trigger === "merge_confirmation" ? "merge" : "decision",
      card_id: q?.card_id ?? e.card_id ?? null,
      decision_id: decision_id ?? null,
      question: q?.question ?? "",
      option:
        systemNoticeEvents.get(e.type) ??
        noticeOnlyEvents.get(e.type) ??
        field(e, "option") ??
        "",
      resolved_by: e.actor.kind === "system" ? "system" : "pm",
      body: noticeBody(e),
      proxy_authority: field(e, "proxy_authority") ?? null,
      at: e.created_at,
      read: read.has(e.id),
    });
  }
  return out.reverse();
}

// ---- Random snapshots ----

const NOTICE_EVENT_TYPES = [
  "card_hold_set",
  "card_hold_released",
  "human_action_completed",
  "ext_message_failed",
  "decision_resolved",
  "decision_provisionally_resolved",
  "merge_changes_requested",
  "merge_check_requeued",
  "merge_confirmation_snoozed",
  PM_MERGE_STALL_KIND,
  "launch_model_changed",
  "standing_pm_recovered",
  "standing_pm_recovery_started",
  "office_wait_started",
  "office_wait_overdue",
  "office_wait_closed",
  ATTACHED_HUMAN_WAIT_OVERDUE,
  STORY_SUMMARY_ESCALATED,
  STORY_SUMMARY_HANDED_OFF,
  "story_children_settled",
  "comment_posted",
] as const;

function randomState(seed: number): CommandState {
  const pick = rng(seed);
  const base = fixture();
  const cards: Card[] = [];
  for (let i = 1, count = 2 + pick(6); i <= count; i++)
    cards.push({
      ...card(i),
      status:
        (["in_progress", "awaiting_merge", "done"] as const)[pick(3)] ?? "done",
    });
  const decisions: Decision[] = [];
  for (let q = 1, count = pick(7); q <= count; q++)
    decisions.push({
      ...decisionOf(q, id("card", 1 + pick(cards.length))),
      ...(pick(2) === 0 ? { trigger: "merge_confirmation" as const } : {}),
    });
  const actors: Event["actor"][] = [
    { kind: "system", project_id: base.project_id },
    // A mark from before members carried an id (C-987).
    { kind: "human", project_id: base.project_id } as unknown as Event["actor"],
    {
      kind: "human",
      project_id: base.project_id,
      member_id: "M-1",
    } as Event["actor"],
    {
      kind: "human",
      project_id: base.project_id,
      member_id: "M-2",
    } as Event["actor"],
    {
      kind: "assignment",
      project_id: base.project_id,
      assignment_id: id("assignment", 1),
      role_id: "pm",
      role_version: 1,
      allowed_tools: [],
      capabilities: [],
    },
  ];
  const events: Event[] = [];
  const times = [now, "2026-01-02T00:00:00.000Z", "2026-01-01T12:00:00.000Z"];
  for (let i = 0, count = pick(60); i < count; i++) {
    const type = NOTICE_EVENT_TYPES[pick(NOTICE_EVENT_TYPES.length)] ?? "";
    const earlier = events.length ? events[pick(events.length)] : undefined;
    const payload: Record<string, unknown> = {
      ...(pick(2) === 0 ? { decision_id: id("decision", 1 + pick(7)) } : {}),
      ...(pick(3) === 0
        ? { via: "delegated" }
        : pick(3) === 0
          ? { via: "system_rule" }
          : {}),
      ...(pick(2) === 0 ? { option: "merge" } : {}),
      ...(pick(3) === 0 ? { rationale: "why" } : {}),
      ...(pick(3) === 0 ? { notice: "note" } : {}),
      ...(pick(2) === 0 ? { result: "done" } : {}),
      ...(pick(2) === 0 ? { final: true } : {}),
      ...(pick(2) === 0 ? { wait_key: `w${pick(4)}` } : {}),
      ...(pick(4) === 0 ? { source_entry_id: `w${pick(4)}` } : {}),
      ...(earlier && pick(3) === 0
        ? { source_recovery_event_id: earlier.id }
        : {}),
      ...(pick(3) === 0 ? { settled_event_id: earlier?.id } : {}),
    };
    events.push({
      id: `${String(i + 1).padStart(26, "0")}` as EventId,
      seq: i + 1,
      type,
      actor: actors[pick(actors.length)] ?? actors[0],
      payload,
      // Equal times fall back to the id; an unparsable time sorts by id too.
      created_at: pick(15) === 0 ? "not a time" : (times[pick(3)] ?? now),
      ...(pick(4) === 0 ? {} : { card_id: id("card", 1 + pick(cards.length)) }),
    } as Event);
  }
  // Read marks on some of the notices, by members and by the legacy owner.
  for (let i = 0, count = pick(4); i < count && events.length; i++)
    events.push({
      id: `${String(events.length + 1).padStart(26, "0")}` as EventId,
      seq: events.length + 1,
      type: "notices_read",
      actor: actors[1 + pick(3)] ?? actors[1],
      payload: {
        notice_ids: [events[pick(events.length)]?.id, 7, "unknown"],
      },
      created_at: now,
    } as Event);
  return {
    ...base,
    members: fixtureMembers(),
    ...(pick(2) === 0 ? { legacy_human_member_id: "M-2" as MemberId } : {}),
    cards,
    decisions,
    events,
  };
}

const READERS = [undefined, "M-1", "M-2", "M-3"] as (MemberId | undefined)[];

test("C-1018: snapshot notices match the previous derivation for every reader", () => {
  let listed = 0;
  let read = 0;
  for (let seed = 1; seed <= 600; seed++) {
    const state = randomState(seed);
    for (const reader of READERS) {
      const expected = referenceNotices(state, reader);
      listed += expected.length;
      read += expected.filter((n) => n.read).length;
      // Twice: the second answer comes from the snapshot's cache.
      expect(notices(state, reader), `seed ${seed} ${reader}`).toEqual(
        expected,
      );
      expect(notices(state, reader), `seed ${seed} ${reader}`).toEqual(
        expected,
      );
    }
  }
  expect(listed).toBeGreaterThan(500);
  expect(read).toBeGreaterThan(20);
});

test("C-1018: a later snapshot's notices and read marks are never served from an earlier one", () => {
  const random = randomState(11);
  const state = { ...random, decisions: [decisionOf(1, id("card", 1))] };
  const resolution = (n: number): Event =>
    ({
      id: `${String(900 + n).padStart(26, "0")}`,
      seq: 900 + n,
      type: "decision_resolved",
      actor: { kind: "system", project_id: state.project_id },
      payload: { decision_id: id("decision", 1), via: "system_rule" },
      // One resolution per instant: notices list each decision event once.
      created_at: `2026-02-0${n}T00:00:00.000Z`,
      card_id: id("card", 1),
    }) as unknown as Event;
  const first = { ...state, events: [...state.events, resolution(1)] };
  const before = notices(first, "M-1" as MemberId);
  expect(before[0]?.id).toBe(resolution(1).id);
  expect(before[0]?.read).toBe(false);
  // A new notice arrives: a new event array.
  const second = { ...first, events: [...first.events, resolution(2)] };
  expect(notices(second, "M-1" as MemberId)[0]?.id).toBe(resolution(2).id);
  // M-1 marks the first one read; M-2's marks stay its own.
  const marked = {
    ...second,
    events: [
      ...second.events,
      {
        id: `${String(999).padStart(26, "0")}`,
        seq: 999,
        type: "notices_read",
        actor: {
          kind: "human",
          project_id: state.project_id,
          member_id: "M-1",
        },
        payload: { notice_ids: [resolution(1).id] },
        created_at: "2026-02-02T00:00:00.000Z",
      } as unknown as Event,
    ],
  };
  const mine = notices(marked, "M-1" as MemberId);
  expect(mine.find((n) => n.id === resolution(1).id)?.read).toBe(true);
  expect(
    notices(marked, "M-2" as MemberId).find((n) => n.id === resolution(1).id)
      ?.read,
  ).toBe(false);
  // The earlier snapshots keep their own answers.
  expect(
    notices(second, "M-1" as MemberId).find((n) => n.id === resolution(1).id)
      ?.read,
  ).toBe(false);
  expect(notices(first, "M-1" as MemberId)).toBe(before);
  // A decision's new question is a new decision list.
  const renamed = {
    ...marked,
    decisions: marked.decisions.map((q) => ({ ...q, question: "renamed" })),
  };
  expect(
    notices(renamed, "M-1" as MemberId).find((n) => n.id === resolution(1).id)
      ?.question,
  ).toBe("renamed");
});

test("C-1018: the non-throwing merge context answers as mergeContext does", () => {
  let found = 0;
  for (let seed = 1; seed <= 300; seed++) {
    const pick = rng(seed);
    const base = fixture();
    const status = (["awaiting_merge", "done", "in_progress"] as const)[
      pick(3)
    ];
    const cards = base.cards.map((c, i) =>
      i === 0 && status ? { ...c, status } : c,
    );
    const completion = (n: number): Delivery => ({
      id: id("delivery", n),
      work_item_id: id("work_item", 1 + pick(3)),
      run_id: id("run", 1),
      kind: pick(4) === 0 ? "code" : "card_completion",
      summary: "Ready",
      subject,
      evidence: [],
      attachments: [],
      known_gaps: [],
      requested_verifiers: [],
      status:
        (["accepted", "submitted", "superseded"] as const)[pick(3)] ??
        "accepted",
    });
    const state: CommandState = {
      ...base,
      cards: pick(6) === 0 ? [] : cards,
      deliveries: Array.from({ length: pick(4) }, (_, n) => completion(n + 1)),
    };
    for (const card_id of [id("card", 1), id("card", 2), id("card", 9)]) {
      const expected = attempt(() => mergeContext(state, card_id));
      const actual = currentMergeContext(state, card_id);
      if (expected.ok) {
        found++;
        expect(actual?.card).toBe(expected.value.card);
        expect(actual?.target).toBe(expected.value.target);
      } else expect(actual, `seed ${seed} ${card_id}`).toBeUndefined();
    }
  }
  expect(found).toBeGreaterThan(10);
});

test("C-1018: a stalled system merge's opening time comes from its first timeline entry", () => {
  const base = fixture();
  const awaiting = { ...card(5), status: "awaiting_merge" as const };
  const decision = {
    ...decisionOf(50, awaiting.id),
    decider: "system",
    trigger: "merge_confirmation",
    status: "open",
  } as Decision;
  const entry = (n: number, seq: number, at: string): TimelineEntry =>
    ({
      id: `${awaiting.id}#${n}`,
      short_id: `${awaiting.id}#${n}`,
      card_id: awaiting.id,
      event_seq: seq,
      type: "system",
      author: "system",
      body: "",
      refs: [],
      mentions: [],
      retracted: false,
      created_at: at,
      decision_id: decision.id,
    }) as unknown as TimelineEntry;
  const state: CommandState = {
    ...base,
    cards: [...base.cards, awaiting],
    decisions: [decision],
    events: [],
    // Out of order, with a tie on the lowest seq: the first of them counts.
    timeline: [
      entry(3, 7, "2026-01-01T03:00:00.000Z"),
      entry(1, 2, "2026-01-01T01:00:00.000Z"),
      entry(2, 2, "2026-01-01T02:00:00.000Z"),
    ],
  };
  // Opened 01:00: stalled from 01:30, not before.
  expect(stalledSystemMerges(state, "2026-01-01T01:29:59.999Z")).toEqual([]);
  expect(
    stalledSystemMerges(state, "2026-01-01T01:30:00.000Z").map((q) => q.id),
  ).toEqual([decision.id]);
  // A new timeline (a new snapshot) with an earlier entry moves it.
  const earlier = {
    ...state,
    timeline: [...state.timeline, entry(4, 1, "2026-01-01T00:00:00.000Z")],
  };
  expect(
    stalledSystemMerges(earlier, "2026-01-01T00:30:00.000Z").map((q) => q.id),
  ).toEqual([decision.id]);
  expect(stalledSystemMerges(state, "2026-01-01T00:30:00.000Z")).toEqual([]);
});
