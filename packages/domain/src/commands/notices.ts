import type { Actor, Card, Decision, Event } from "../entities.js";
import { eventsOfType, eventsOfTypes } from "../event-index.js";
import type { CardId, DecisionId, EventId, MemberId } from "../ids.js";
import { activeOwner } from "../member.js";
import { PM_MERGE_STALL_KIND } from "../pm-merge-stall-attention.js";
import {
  type CommandPorts,
  type CommandState,
  command,
  ensure,
} from "./core.js";
import { ATTACHED_HUMAN_WAIT_OVERDUE } from "./host-ops-attached-wait.js";
import {
  STORY_SUMMARY_ESCALATED,
  STORY_SUMMARY_HANDED_OFF,
  storySummaryEscalationOpen,
  storySummaryHandedOff,
} from "./story-summary-handoff.js";

/**
 * Needs You "知会" (§7.4): every delegated resolution (PM Ops on project
 * authorization, PM merge confirmation, timed auto-merge, PM returning or
 * rechecking a merge whose check failed) becomes a
 * non-blocking notice derived from its resolution event; a PM-held merge
 * confirmation left open too long (C-177) adds a system notice. Read state is an
 * append-only `notices_read` event, so no stored entity is needed.
 */
export interface Notice {
  readonly id: EventId;
  readonly kind: "merge" | "decision" | "external_message" | "human_action";
  readonly card_id: CardId | null;
  readonly decision_id: DecisionId | null;
  readonly question: string;
  readonly option: string;
  readonly resolved_by: string;
  readonly body: string;
  readonly proxy_authority: string | null;
  readonly at: string;
  readonly read: boolean;
}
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
/** Reader-independent facts that hide or close a notice. */
function noticeIndex(events: readonly Event[]) {
  const recovered = new Set<string | undefined>();
  const overdue = new Set<string | undefined>();
  const closed = new Set<string | undefined>();
  // C-671: from the type index, so notices on closed cards count in `slim`.
  for (const e of eventsOfTypes(events, [
    "standing_pm_recovery_started",
    "office_wait_overdue",
    "office_wait_closed",
  ])) {
    if (e.actor.kind !== "system") continue;
    if (e.type === "standing_pm_recovery_started")
      recovered.add(field(e, "source_recovery_event_id"));
    if (e.type === "office_wait_overdue") overdue.add(officeWaitKey(e));
    if (e.type === "office_wait_closed") closed.add(officeWaitKey(e));
  }
  return { recovered, overdue, closed };
}
/** The notice ids one reader has marked read. */
function readMarks(
  events: readonly Event[],
  readBy: (actor: Event["actor"]) => boolean,
) {
  const ids = new Set<string>();
  for (const e of eventsOfType(events, "notices_read"))
    if (
      readBy(e.actor) &&
      typeof e.payload === "object" &&
      e.payload !== null &&
      "notice_ids" in e.payload &&
      Array.isArray(e.payload.notice_ids)
    )
      for (const id of e.payload.notice_ids)
        if (typeof id === "string") ids.add(id);
  return ids;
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
) {
  const owner = activeOwner(state.members)?.id;
  const who = reader ?? owner;
  const legacy = state.legacy_human_member_id ?? owner;
  return {
    /** Readers with equal keys share every read mark. */
    key: JSON.stringify([who ?? null, legacy ?? null]),
    readBy: (actor: Event["actor"]) =>
      actor.kind === "human" &&
      (typeof actor.member_id === "string"
        ? actor.member_id === who
        : legacy !== undefined && legacy === who),
  };
}

type UnreadNotice = Omit<Notice, "read">;
interface NoticeSnapshot {
  readonly list: readonly UnreadNotice[];
  readonly readers: Map<string, readonly Notice[]>;
}
/**
 * C-1018: snapshot lists are immutable (C-221: every write yields new
 * arrays), so one snapshot's notices are derived once from its events,
 * decisions and cards, and each reader's view once from its read marks.
 * Needs You counts ask for them twice on every read; production histories
 * hold thousands of candidates.
 */
const snapshots = new WeakMap<
  readonly Event[],
  WeakMap<readonly Decision[], WeakMap<readonly Card[], NoticeSnapshot>>
>();
const READERS_PER_SNAPSHOT = 16;

function noticeSnapshot(
  state: Pick<CommandState, "events" | "decisions" | "cards">,
): NoticeSnapshot {
  let byDecisions = snapshots.get(state.events);
  if (!byDecisions) {
    byDecisions = new WeakMap();
    snapshots.set(state.events, byDecisions);
  }
  let byCards = byDecisions.get(state.decisions);
  if (!byCards) {
    byCards = new WeakMap();
    byDecisions.set(state.decisions, byCards);
  }
  let snapshot = byCards.get(state.cards);
  if (!snapshot) {
    snapshot = { list: noticeList(state), readers: new Map() };
    byCards.set(state.cards, snapshot);
  }
  return snapshot;
}

/** Newest first; one notice per delegated resolution, even for multi-card decisions. */
export function notices(
  state: CommandState,
  reader?: MemberId,
): readonly Notice[] {
  const snapshot = noticeSnapshot(state);
  const { key, readBy } = noticeReader(state, reader);
  const known = snapshot.readers.get(key);
  if (known) return known;
  const read = readMarks(state.events, readBy);
  const value = Object.freeze(
    snapshot.list.map((notice) => ({ ...notice, read: read.has(notice.id) })),
  );
  if (snapshot.readers.size >= READERS_PER_SNAPSHOT) snapshot.readers.clear();
  snapshot.readers.set(key, value);
  return value;
}

/** Every reader's notices, newest first, without read marks. */
function noticeList(
  state: Pick<CommandState, "events" | "decisions" | "cards">,
): readonly UnreadNotice[] {
  const { recovered, overdue, closed } = noticeIndex(state.events);
  const decisions = new Map(state.decisions.map((q) => [q.id, q]));
  const seen = new Set<string>();
  const out: UnreadNotice[] = [];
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
  // C-1018: parse each time once; the comparator ran it O(n log n) times.
  const chronological = candidates
    .map((e) => ({ e, at: Date.parse(e.created_at) }))
    .sort(
      (a, b) => a.at - b.at || (a.e.id < b.e.id ? -1 : a.e.id > b.e.id ? 1 : 0),
    );
  for (const { e } of chronological) {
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
    });
  }
  return out.reverse();
}
/** Human-only; marking is idempotent and never blocks or changes any decision. */
export function markNoticesRead(
  state: CommandState,
  actor: Actor,
  p: { readonly notice_ids: readonly string[] },
  ports: CommandPorts,
) {
  return command(state, actor, "mark_notices_read", ports, (d) => {
    ensure(
      actor.kind === "human",
      "unauthorized",
      "Only the human can mark notices as read",
    );
    ensure(
      Array.isArray(p.notice_ids) && p.notice_ids.length > 0,
      "validation_failed",
      "notice_ids is required",
    );
    // C-988: read marks are per member.
    const all = notices(
      state,
      actor.kind === "human" ? actor.member_id : undefined,
    );
    const unread = p.notice_ids.filter((id) => {
      const notice = all.find((n) => n.id === id);
      ensure(notice, "not_found", `Notice ${id} was not found`);
      return !notice.read;
    });
    if (unread.length)
      d.emit("notices_read", undefined, { notice_ids: [...new Set(unread)] });
    return { notice_ids: unread };
  });
}
