import type { Card, CardId, DesignOutcome } from "@cardigan/domain";
import { expect, test } from "vitest";
import type { CardDetail, CardPage } from "../../../web/src/api.js";
import { call, webHarness } from "../../test-support/web.js";
import {
  NOW,
  project_id,
  seedWebProject,
} from "../../test-support/web-data.js";

const designCard = (id: string, outcome: DesignOutcome): Card => ({
  id: id as CardId,
  project_id,
  title: `Design ${id}`,
  goal: "Pick the filter layout",
  acceptance_criteria: [],
  source: { kind: "quote", text: "fictional request" },
  out_of_scope: [],
  related_cards: [],
  repo: "",
  base_branch: "main",
  priority: 1,
  status: "done",
  resolution: "done",
  template: "design",
  template_version: 1,
  created_by: "human",
  created_at: NOW,
  design_outcome: outcome,
});

const chosen: DesignOutcome = {
  followups: [{ kind: "memory", ref: "art/locked-components" }],
  conclusion: {
    option: "A",
    description: "Dropdown filters",
    requires_implementation: true,
    decision_id: "Q-5" as never,
    at: NOW,
  },
  undecided: {
    reason: "needs_implementation_card",
    decision_id: "Q-5" as never,
    at: NOW,
  },
  updated_by: "human",
  updated_at: NOW,
};

test("C-955 design cards carry their follow-up status; “按设计开实现卡” appends the new card on the server", async () => {
  const f = await webHarness({ password: "design-test-password" });
  try {
    seedWebProject(f.store, f.dataDir);
    f.store.uow.run((tx) => {
      tx.cards.put(project_id, designCard("C-10", chosen));
      tx.cards.put(project_id, {
        ...designCard("C-12", { ...chosen, undecided: undefined }),
        status: "in_progress",
        resolution: undefined,
      });
    });
    const cookie = await f.login("design-test-password");
    const root = `/api/projects/${project_id}`;
    const get = async <T>(path: string) =>
      (await call(f.port, root + path, { cookie })).json as T;
    const link = (card: string, body: unknown, key: string) =>
      call(f.port, `${root}/cards/${card}/design-followup`, {
        method: "POST",
        cookie,
        headers: {
          origin: `http://${f.hostHeader}`,
          "content-type": "application/json",
          "idempotency-key": key,
        },
        body: JSON.stringify(body),
      });
    const board = async () =>
      new Map(
        (await get<CardPage>("/cards?mode=board&view=summary")).cards.map(
          (c) => [c.id, c],
        ),
      );

    let cards = await board();
    // Only the finished, undecided design card is marked.
    expect(cards.get("C-10")?.design_undecided).toBe(true);
    expect(cards.get("C-12")).toBeDefined();
    expect(cards.get("C-12")?.design_undecided).toBeUndefined();
    expect(cards.get("C-3")?.design_undecided).toBeUndefined();
    const before = (await get<CardDetail>("/cards/C-10")).card;
    expect(before.design_followup).toEqual({
      status: "undecided",
      reason: "needs_implementation_card",
    });
    expect(before.design_outcome?.conclusion?.option).toBe("A");
    expect(
      (await get<CardDetail>("/cards/C-2")).card.design_followup,
    ).toBeUndefined();

    expect(
      (await link("C-10", { implementation_card: "C-3" }, "l-1")).status,
    ).toBe(200);
    // A replay and a second request add nothing twice.
    expect(
      (await link("C-10", { implementation_card: "C-3" }, "l-1")).status,
    ).toBe(200);
    expect(
      (await link("C-10", { implementation_card: "C-3" }, "l-2")).status,
    ).toBe(200);
    const after = (await get<CardDetail>("/cards/C-10")).card;
    expect(after.design_outcome?.followups).toEqual([
      { kind: "memory", ref: "art/locked-components" },
      { kind: "implementation_card", card_id: "C-3" },
    ]);
    expect(after.design_followup).toEqual({ status: "decided" });
    cards = await board();
    expect(cards.get("C-10")?.design_undecided).toBeUndefined();

    // Not a design card, an unknown card, a malformed body.
    const notDesign = await link("C-2", { implementation_card: "C-3" }, "l-3");
    expect(notDesign.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(notDesign.json)).toMatch(/设计卡/u);
    const missing = await link("C-10", { implementation_card: "C-99" }, "l-4");
    expect(missing.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(missing.json)).toMatch(/实现卡须是本项目的另一张卡/u);
    expect(
      (await link("C-10", { implementation_card: "C-3", extra: 1 }, "l-5"))
        .status,
    ).toBe(400);
  } finally {
    await f.close();
  }
});
