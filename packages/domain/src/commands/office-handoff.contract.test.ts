import { expect, test } from "vitest";
import type { Assignment, Card, Event } from "../entities.js";
import { postComment } from "./coordination.js";
import type { CommandPorts, CommandState } from "./core.js";
import {
  DEFAULT_OFFICE_HANDOFF_MS,
  maintainOfficeHandoffs,
  OFFICE_HANDED_TO_OPS,
  OFFICE_HANDOFF_STARTED,
} from "./office-handoff.js";
import { createCard } from "./pm.js";
import {
  actor,
  apply,
  fixture,
  human,
  id,
  now,
  ports,
  value,
} from "./test-fixtures.js";

const system = { kind: "system" as const, project_id: human.project_id };
const MINUTE = 60_000;
const OFFICE = id("assignment", 4);
const OPS = id("assignment", 5);

/** A-4 is the Office (external or not); A-5 is PM Ops unless `ops` is false. */
function setup({ external = true, ops = true } = {}) {
  const base = fixture();
  const office = base.assignments.find((a) => a.scope === "standing");
  if (!office) throw new Error("missing standing fixture");
  let state: CommandState = {
    ...base,
    assignments: [
      ...base.assignments.filter((a) => a !== office),
      { ...office, standing_mode: "office", external } as Assignment,
      ...(ops
        ? [{ ...office, id: OPS, standing_mode: "ops" } as Assignment]
        : []),
    ],
  };
  let t = Date.parse(now);
  const p: CommandPorts = {
    ...ports(),
    clock: { now: () => new Date(t).toISOString() },
  };
  const step = <T>(
    result: Parameters<
      typeof value<{ data: T } & Parameters<typeof apply>[1]>
    >[0],
  ) => {
    const x = value(result);
    state = apply(state, x);
    return x;
  };
  const story = (): Card =>
    step(
      createCard(
        state,
        human,
        {
          template_id: "story",
          title: "Story",
          goal: "Need",
          source: { kind: "quote", text: "Need" },
        },
        p,
      ),
    ).data as Card;
  const comment = (
    card_id: Card["id"],
    mentions: string[],
    who: Parameters<typeof postComment>[1] = human,
  ) => step(postComment(state, who, { card_id, body: "看一下", mentions }, p));
  const tick = (ms = DEFAULT_OFFICE_HANDOFF_MS) =>
    step(maintainOfficeHandoffs(state, system, p, ms)).events;
  return {
    story,
    comment,
    tick,
    advance: (ms: number) => {
      t += ms;
    },
    get state() {
      return state;
    },
    set state(next: CommandState) {
      state = next;
    },
  };
}

const handoffs = (events: readonly Event[]) =>
  events.filter((e) => e.type === OFFICE_HANDED_TO_OPS);

/** A started marker, then one minute later the work under test. */
function started(options?: Parameters<typeof setup>[0]) {
  const f = setup(options);
  expect(f.tick().map((e) => e.type)).toEqual([OFFICE_HANDOFF_STARTED]);
  f.advance(MINUTE);
  return f;
}

test("an unhandled new story card is handed to PM Ops once after the threshold, with a timeline record", () => {
  const f = started();
  const card = f.story();
  f.advance(DEFAULT_OFFICE_HANDOFF_MS - MINUTE);
  expect(f.tick()).toEqual([]);
  f.advance(MINUTE);
  const [handed, ...rest] = f.tick();
  expect(rest).toEqual([]);
  expect(handed).toMatchObject({
    type: OFFICE_HANDED_TO_OPS,
    card_id: card.id,
    actor: { kind: "system" },
    payload: {
      office_assignment_id: OFFICE,
      handoff_after_ms: DEFAULT_OFFICE_HANDOFF_MS,
    },
  });
  expect(f.state.timeline.at(-1)).toMatchObject({
    card_id: card.id,
    type: "system",
    author: "system",
  });
  expect(f.state.timeline.at(-1)?.body).toContain(
    "PM Office 未响应，转 PM Ops 处理",
  );
  // Never again: not on later ticks and not after the Office replies late.
  f.advance(DEFAULT_OFFICE_HANDOFF_MS);
  expect(f.tick()).toEqual([]);
  f.comment(card.id, [], actor(4, "pm"));
  f.advance(DEFAULT_OFFICE_HANDOFF_MS);
  expect(f.tick()).toEqual([]);
});

test("a comment naming the Office is handed off when unhandled; Office replies or reads within the threshold keep it", () => {
  const f = started();
  const card = f.story();
  // The Office handled the story itself by posting on it.
  f.comment(card.id, [], actor(4, "pm"));
  const unanswered = f.comment(card.id, [OFFICE]).timeline[0];
  f.advance(DEFAULT_OFFICE_HANDOFF_MS);
  const events = f.tick();
  expect(handoffs(events)).toHaveLength(1);
  expect(events[0]).toMatchObject({
    card_id: card.id,
    payload: { source_entry_id: unanswered?.id },
  });
  expect(f.state.timeline.at(-1)?.refs).toEqual([
    { kind: "timeline_entry", id: unanswered?.id },
  ]);

  // Office replied on the card within the threshold.
  const replied = started();
  const c2 = replied.story();
  replied.comment(c2.id, [OFFICE]);
  replied.advance(MINUTE);
  replied.comment(c2.id, [], actor(4, "pm"));
  replied.advance(DEFAULT_OFFICE_HANDOFF_MS);
  expect(replied.tick()).toEqual([]);

  // Office read the update: its ACK cursor on the card reached the item.
  const read = started();
  const c3 = read.story();
  const asked = read.comment(c3.id, [OFFICE]).timeline[0];
  read.state = {
    ...read.state,
    cursors: [
      {
        assignment_id: OFFICE,
        card_id: c3.id,
        acked_seq: asked?.event_seq ?? 0,
      },
    ],
  };
  read.advance(DEFAULT_OFFICE_HANDOFF_MS);
  expect(read.tick()).toEqual([]);

  // A cursor short of the item does not count as reading it.
  const behind = started();
  const c4 = behind.story();
  const later = behind.comment(c4.id, [OFFICE]).timeline[0];
  behind.state = {
    ...behind.state,
    cursors: [
      {
        assignment_id: OFFICE,
        card_id: c4.id,
        acked_seq: (later?.event_seq ?? 1) - 1,
      },
    ],
  };
  behind.advance(DEFAULT_OFFICE_HANDOFF_MS);
  expect(handoffs(behind.tick()).map((e) => e.payload)).toMatchObject([
    { source_entry_id: later?.id },
  ]);
});

test("an open Office wait is handed off; a closed one is not", () => {
  const wait = (closed: boolean) => {
    const f = started();
    const card = f.story();
    f.comment(card.id, [], actor(4, "pm"));
    const at = new Date(Date.parse(now) + 2 * MINUTE).toISOString();
    const event = (type: string, seq: number): Event =>
      ({
        id: `wait-${type}`,
        project_id: human.project_id,
        card_id: card.id,
        seq,
        type,
        actor: system,
        payload: { wait_key: "H-1/", source_action_id: "H-1", since: at },
        created_at: at,
      }) as unknown as Event;
    f.state = {
      ...f.state,
      events: [
        ...f.state.events,
        event("office_wait_started", 50),
        ...(closed ? [event("office_wait_closed", 51)] : []),
      ],
    };
    f.advance(DEFAULT_OFFICE_HANDOFF_MS + MINUTE);
    return handoffs(f.tick());
  };
  expect(wait(false).map((e) => e.payload)).toMatchObject([
    { source_key: "wait:H-1/" },
  ]);
  expect(wait(true)).toEqual([]);
});

test("items from before the first tick are never replayed", () => {
  const f = setup();
  const old = f.story();
  f.comment(old.id, [OFFICE]);
  f.advance(DEFAULT_OFFICE_HANDOFF_MS * 100);
  expect(f.tick().map((e) => e.type)).toEqual([OFFICE_HANDOFF_STARTED]);
  f.advance(DEFAULT_OFFICE_HANDOFF_MS * 100);
  expect(f.tick()).toEqual([]);
});

test("an internal Office, or no PM Ops, changes nothing", () => {
  for (const options of [{ external: false }, { ops: false }]) {
    const f = setup(options);
    expect(f.tick()).toEqual([]);
    const card = f.story();
    f.comment(card.id, [OFFICE]);
    f.advance(DEFAULT_OFFICE_HANDOFF_MS * 10);
    expect(f.tick()).toEqual([]);
    expect(
      f.state.events.some((e) =>
        [OFFICE_HANDOFF_STARTED, OFFICE_HANDED_TO_OPS].includes(e.type),
      ),
    ).toBe(false);
  }
});

test("the threshold is configurable", () => {
  const f = started();
  f.story();
  f.advance(2 * MINUTE);
  expect(handoffs(f.tick(MINUTE))).toHaveLength(1);
});
