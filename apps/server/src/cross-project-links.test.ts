import {
  type CardId,
  CROSS_PROJECT_LINK_CHANGED,
  type Event,
  updateCard,
} from "@cardigan/domain";
import {
  crossProjectLinkPort,
  loadCommandState,
  persistEffect,
  unwrap,
} from "@cardigan/mcp-server";
import { clearProjectGroup, setProjectGroup } from "@cardigan/store";
import { expect, test } from "vitest";
import { m3Fixture } from "../test-support/m3-acceptance.js";
import { routeProjectEvents } from "./dispatch-inbox.js";
import { runSystemRules } from "./system-rules.js";

test("C-1107: the other card's merge and cancellation reach PM Ops once, on the linking card", async () => {
  const own = m3Fixture("own-project");
  const peer = m3Fixture("peer-project", own.store);
  try {
    const store = own.store;
    expect(
      setProjectGroup(store, () => ({ kind: "human" }), {
        name: "G",
        projects: [own.id, peer.id],
        at: own.clock.now(),
      }).ok,
    ).toBe(true);
    const code = store.projectCode(peer.id);
    expect(code).toBeTruthy();
    const number = `${code}-${peer.card.id}`;
    store.uow.run((tx) => {
      const effect = unwrap(
        updateCard(
          loadCommandState(tx, own.id),
          {
            kind: "human",
            project_id: own.id,
            member_id: "M-1",
            project_role: "owner",
            via: "cli",
          },
          { card_id: own.card.id, cross_project_links: { add: [number] } },
          {
            clock: own.clock,
            ids: tx.ids,
            cross_project: crossProjectLinkPort(store, own.id),
          },
        ),
      );
      persistEffect(tx, own.id, effect);
    });
    const before = own.state();
    const pass = async () => {
      for (let i = 0; i < 2; i++) {
        runSystemRules(store, own.id, own.clock);
        await routeProjectEvents(store, own.id, own.clock);
      }
    };
    const notices = () =>
      own.state().events.filter((e) => e.type === CROSS_PROJECT_LINK_CHANGED);
    await pass();
    expect(notices()).toEqual([]);

    // The peer card merges: one notice on the linking card, rung to PM Ops.
    store.uow.run((tx) =>
      tx.events.append(peer.id, {
        id: tx.ids.nextEventId(),
        card_id: peer.card.id,
        seq: tx.ids.nextEventSequence(peer.id, peer.card.id),
        type: "card_merged",
        actor: { kind: "system", project_id: peer.id },
        created_at: own.clock.now(),
        payload: {},
      } as Event),
    );
    await pass();
    expect(notices().map((e) => e.payload)).toEqual([
      expect.objectContaining({ card_id: own.card.id, changes: ["merged"] }),
    ]);
    const timeline = own
      .state()
      .timeline.filter((t) => t.body.includes(`${number} 已合并`));
    expect(timeline.map((t) => t.card_id)).toEqual([own.card.id]);
    for (const e of notices()) {
      const notes = store
        .listNotifications({ project_id: own.id })
        .filter((n) => n.event_id === e.id);
      expect(notes).toHaveLength(1);
      expect(notes[0]?.recipient).toMatchObject({ kind: "pm_ops" });
    }
    // Scheduling state of the linking card is untouched.
    const card = own.state().cards.find((c) => c.id === own.card.id);
    const was = before.cards.find((c) => c.id === own.card.id);
    expect(card?.status).toBe(was?.status);
    expect(card?.depends_on_cards).toEqual(was?.depends_on_cards);
    expect(own.state().work_items).toEqual(before.work_items);

    // Out of the group: the cancellation is not noticed …
    expect(
      clearProjectGroup(store, () => ({ kind: "human" }), {
        name: "G",
        at: own.clock.now(),
      }).ok,
    ).toBe(true);
    peer.apply((s, a, p) =>
      updateCard(
        s,
        a,
        { card_id: peer.card.id as CardId, status: "cancelled" },
        p,
      ),
    );
    await pass();
    expect(notices()).toHaveLength(1);
    expect(
      own.state().cards.find((c) => c.id === own.card.id)?.cross_project_links,
    ).toHaveLength(1);
    // … and back in the group it is, once.
    expect(
      setProjectGroup(store, () => ({ kind: "human" }), {
        name: "G",
        projects: [own.id, peer.id],
        at: own.clock.now(),
      }).ok,
    ).toBe(true);
    await pass();
    expect(
      notices().map((e) => (e.payload as { changes: string[] }).changes),
    ).toEqual([["merged"], ["cancelled"]]);
  } finally {
    own.close();
  }
});
