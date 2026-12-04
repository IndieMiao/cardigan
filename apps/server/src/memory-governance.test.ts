import type {
  Decision,
  Event,
  HumanAction,
  MemoryPrincipal,
} from "@cardigan/domain";
import {
  editMemoryEntry,
  getMemory,
  listMemoryEvents,
  Store,
} from "@cardigan/store";
import { expect, test } from "vitest";
import {
  card_id,
  NOW,
  project_id,
  seedProject,
} from "../../../packages/mcp-server/src/test-support.js";
import { MemoryGovernance } from "./memory-governance.js";

/**
 * C-882: the host's memory governance pass. A resolved decision touching
 * memory rings PM Office once with a timeline note; a verified publication
 * and a completed publish to-do each append one ledger line, traceable to
 * their timeline entry, once.
 */

const owner: MemoryPrincipal = { kind: "owner" };
const HOUR = 3_600_000;
const at = (ms: number) => new Date(Date.parse(NOW) + ms).toISOString();
const clock = (now: string) => ({ now: () => now });
const URL = "https://example.invalid/sensen/0.4.13/app.apk";
const DIGEST = "d".repeat(64);

function setup() {
  const store = Store.open({ dbPath: ":memory:" });
  store.createProject({ id: project_id });
  seedProject(store);
  editMemoryEntry(
    store,
    project_id,
    owner,
    {
      key: "art/palette",
      kind: "rule",
      title: "色板",
      summary: "主色 #6B8E5A",
      body: "C-21 色值。",
      sources: [{ kind: "card_entry", ref: `${card_id}#1` }],
    },
    NOW,
  );
  return store;
}

const decision = (id: string, over: Partial<Decision> = {}): Decision =>
  ({
    id,
    key: id,
    kind: "choose",
    card_id,
    raised_by: "assignment:A-1",
    question: "请你确认：色板改用暖灰",
    context: "现有色板偏冷。",
    options: [{ key: "warm", description: "改暖灰", impact: "地块边缘" }],
    recommended: "warm",
    affected_cards: [],
    affected_work_items: [],
    blocking: false,
    decider: "human",
    doc_refs: [],
    status: "resolved",
    resolution: {
      option: "warm",
      rationale: "按建议",
      resolved_by: "human",
      via: "needs_you",
      raw_quote: "",
      via_chain: [],
      at: NOW,
    },
    ...over,
  }) as Decision;

/** Append a card event with its timeline entry; returns the event. */
function append(
  store: Store,
  type: string,
  payload: Record<string, unknown>,
  created_at: string,
): Event {
  return store.uow.run((tx) => {
    const seq = tx.ids.nextEventSequence(project_id, card_id);
    const event: Event = {
      id: tx.ids.nextEventId(),
      seq,
      card_id,
      type,
      actor: { kind: "system", project_id },
      payload: payload as never,
      created_at,
    };
    tx.events.append(project_id, event);
    const id = tx.ids.nextTimelineEntryId(project_id, card_id);
    tx.timeline.put(project_id, {
      id,
      short_id: id,
      card_id,
      event_seq: seq,
      type: "system",
      author: "system",
      body: type,
      refs: [],
      mentions: [],
      retracted: false,
      created_at,
    });
    return event;
  });
}

function resolve(store: Store, q: Decision, created_at: string) {
  store.uow.run((tx) => tx.decisions.put(project_id, q));
  return append(store, "decision_resolved", { decision_id: q.id }, created_at);
}

const reminders = (store: Store) =>
  store.uow
    .read((tx) => tx.events.listAfter(project_id, card_id, 0))
    .filter((e) => e.type === "memory_update_suggested");

test("a resolved decision touching memory rings PM Office once, with a timeline note", () => {
  const store = setup();
  try {
    const resolved = resolve(store, decision("Q-5"), at(HOUR));
    // Not about any memory: no reminder.
    resolve(store, decision("Q-6", { card_id: "C-9" as never }), at(HOUR));
    // Resolved before the window: history is not replayed.
    resolve(store, decision("Q-4"), at(-2 * 24 * HOUR));
    const governance = new MemoryGovernance(store, clock(at(2 * HOUR)));
    governance.tick(project_id);
    governance.tick(project_id);
    new MemoryGovernance(store, clock(at(3 * HOUR))).tick(project_id);

    const events = reminders(store);
    expect(events).toHaveLength(1);
    expect(events[0]?.payload).toEqual({
      decision_id: "Q-5",
      resolution_event_id: resolved.id,
      entries: [
        { key: "art/palette", revision: 1, reasons: [`来源引用 ${card_id}#1`] },
      ],
      omitted: 0,
    });
    const note = store.uow
      .read((tx) => tx.timeline.list(project_id))
      .find((t) => t.event_seq === events[0]?.seq && t.card_id === card_id);
    expect(note).toMatchObject({
      type: "system",
      author: "system",
      decision_id: "Q-5",
      refs: [{ kind: "decision", id: "Q-5" }],
    });
    expect(note?.body).toContain("拍板 Q-5 已有结论（warm）");
    expect(note?.body).toContain("art/palette r1「色板」");
    const notifications = store.listNotifications({
      project_id,
      recipient_kind: "pm_office",
    });
    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toMatchObject({
      event_id: events[0]?.id,
      card_id,
      status: "pending",
    });
  } finally {
    store.close();
  }
});

test("a verified publication appends one ledger line traceable to its record", () => {
  const store = setup();
  try {
    const verified = append(
      store,
      "artifact_publication_verified",
      {
        attachment_id: "attachment-5",
        decision_id: "Q-7",
        version: "0.4.13",
        versionCode: 2026120401,
        result: `${URL} · 1234 bytes · SHA-256 ${DIGEST}`,
      },
      at(HOUR),
    );
    const ref = store.uow
      .read((tx) => tx.timeline.list(project_id))
      .find((t) => t.event_seq === verified.seq)?.short_id;
    new MemoryGovernance(store, clock(at(2 * HOUR))).tick(project_id);
    new MemoryGovernance(store, clock(at(3 * HOUR))).tick(project_id);
    const ledger = getMemory(store, project_id, "release/ledger");
    expect(ledger?.current?.number).toBe(1);
    expect(ledger?.current?.body).toBe(
      `- 2026-01-01 01:00 UTC 外发 0.4.13（versionCode 2026120401）· 签后 SHA-256 ${DIGEST} · 源提交 未记录 · ${URL} · 记录 ${ref} · 授权 Q-7`,
    );
    expect(
      listMemoryEvents(store, project_id).filter(
        (e) => e.type === "memory_ledger_appended",
      ),
    ).toEqual([
      expect.objectContaining({
        payload: expect.objectContaining({
          source_event_id: verified.id,
          entry_ref: ref,
        }),
      }),
    ]);
  } finally {
    store.close();
  }
});

test("a completed publish to-do appends its result; other to-dos do not", () => {
  const store = setup();
  try {
    const action = (id: string, category: HumanAction["category"]) =>
      ({
        id,
        key: id,
        card_id,
        requested_by: "assignment:A-1",
        category,
        instructions: "正式服部署",
        why_human: "需要人操作",
        expected_return: "部署结果",
        blocked_work_items: [],
        status: "done",
        result: { text: "正式服已部署 0.4.13", attachments: [], at: NOW },
      }) as unknown as HumanAction;
    store.uow.run((tx) => {
      tx.human_actions.put(project_id, action("H-1", "publish"));
      tx.human_actions.put(project_id, action("H-2", "general"));
    });
    append(store, "human_action_completed", { human_action_id: "H-2" }, NOW);
    const done = append(
      store,
      "human_action_completed",
      { human_action_id: "H-1" },
      NOW,
    );
    new MemoryGovernance(store, clock(at(HOUR))).tick(project_id);
    const ref = store.uow
      .read((tx) => tx.timeline.list(project_id))
      .find((t) => t.event_seq === done.seq)?.short_id;
    expect(getMemory(store, project_id, "release/ledger")?.current?.body).toBe(
      `- 2026-01-01 00:00 UTC 待办 H-1 结项：正式服已部署 0.4.13 · 记录 ${ref}`,
    );
  } finally {
    store.close();
  }
});
