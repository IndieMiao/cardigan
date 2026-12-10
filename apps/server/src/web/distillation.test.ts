import type {
  Card,
  CardDistillation,
  CardId,
  MemoryPrincipal,
} from "@cardigan/domain";
import { decideMemory, getMemory, proposeMemory } from "@cardigan/store";
import { expect, test } from "vitest";
import { call, webHarness } from "../../test-support/web.js";
import {
  NOW,
  project_id,
  seedWebProject,
} from "../../test-support/web-data.js";

/**
 * C-958: the owner's “提炼成规范” routes. A request opens one distillation per
 * card; confirming a draft makes its memory proposals effective in the same
 * transaction, and a proposal that can no longer be confirmed rolls back the
 * whole confirmation.
 */
const pm: MemoryPrincipal = {
  kind: "pm_office",
  assignment_id: "A-1",
  role_id: "pm",
};

const doneCard = (id: string, distillations?: CardDistillation[]): Card => ({
  id: id as CardId,
  project_id,
  title: `Card ${id}`,
  goal: "Combine items into an order",
  acceptance_criteria: [],
  source: { kind: "quote", text: "fictional request" },
  out_of_scope: [],
  related_cards: [],
  repo: "",
  base_branch: "main",
  priority: 1,
  status: "done",
  resolution: "done",
  template: "dev",
  created_by: "human",
  created_at: NOW,
  ...(distillations ? { distillations } : {}),
});

const awaiting = (key: string): CardDistillation =>
  ({
    number: 1,
    status: "awaiting_owner",
    request: "提炼成全 app 的提交样式",
    requested_at: NOW,
    request_entry_id: "C-21#1",
    draft: {
      kind: "rule",
      scope: "提交类弹窗",
      rule: "提交按钮固定在底部",
      positive_examples: ["组合单"],
      negative_examples: ["按钮随内容滚动"],
      source_cards: ["C-21"],
      affected_pages: ["背包页"],
      memory: [{ key, revision: 1, entry_id: "MEM-1", title: "提交样式" }],
      images: [],
      entry_id: "C-21#2",
      by: "assignment:A-1",
      at: NOW,
      review_watermark: 0,
    },
    event_id: "0".repeat(26),
    updated_at: NOW,
  }) as unknown as CardDistillation;

test("C-958 owner routes: one open request per card; confirmation and memory take effect together", async () => {
  const f = await webHarness({ password: "distill-test-password" });
  try {
    seedWebProject(f.store, f.dataDir);
    const propose = (key: string) =>
      proposeMemory(
        f.store,
        project_id,
        pm,
        {
          key,
          kind: "rule",
          owner_confirm: true,
          title: "提交样式",
          summary: "提交按钮固定在底部",
          body: "适用范围：提交类弹窗",
          load: "on_match",
          sources: [{ kind: "card_entry", ref: "C-21#1" }],
          reason: "所有者要求提炼",
        },
        NOW,
      );
    propose("ui/submit");
    propose("ui/order");
    f.store.uow.run((tx) => {
      tx.cards.put(project_id, doneCard("C-20"));
      tx.cards.put(project_id, doneCard("C-21", [awaiting("ui/submit")]));
      tx.cards.put(project_id, doneCard("C-22", [awaiting("ui/order")]));
    });
    const cookie = await f.login("distill-test-password");
    const root = `/api/projects/${project_id}`;
    let key = 0;
    const post = (card: string, op: string, body: unknown) =>
      call(f.port, `${root}/cards/${card}/${op}`, {
        method: "POST",
        cookie,
        headers: {
          origin: `http://${f.hostHeader}`,
          "content-type": "application/json",
          "idempotency-key": `k-${++key}`,
        },
        body: JSON.stringify(body),
      });
    const card = (id: string) =>
      f.store.uow
        .read((tx) => tx.cards.list(project_id))
        .find((c) => c.id === id);

    // Request: once, then refused while it is open.
    const first = await post("C-20", "distill", {
      note: "提炼成全 app 的提交样式",
    });
    expect(first.status).toBe(200);
    expect(card("C-20")?.distillations?.[0]).toMatchObject({
      number: 1,
      status: "requested",
      request: "提炼成全 app 的提交样式",
    });
    const second = await post("C-20", "distill", {});
    expect(second.status).toBe(409);
    expect(card("C-20")?.distillations).toHaveLength(1);

    // Needs You lists the drafts waiting for the owner.
    const needs = (await call(f.port, `${root}/needs-you`, { cookie }))
      .json as {
      distillation_confirmations: { card_id: string; number: number }[];
    };
    expect(
      needs.distillation_confirmations.map((d) => [d.card_id, d.number]),
    ).toEqual([
      ["C-21", 1],
      ["C-22", 1],
    ]);
    // C-959: the 待拍板 tab lists and counts them; other tabs do not.
    const section = async (name: string) =>
      (
        (await call(f.port, `${root}/needs-you?section=${name}`, { cookie }))
          .json as {
          distillation_confirmations: { image_attachments: unknown[] }[];
        }
      ).distillation_confirmations;
    const decisionsTab = (
      await call(f.port, `${root}/needs-you?section=decisions`, { cookie })
    ).json as {
      decisions: unknown[];
      story_proposals: unknown[];
    };
    expect(await section("decisions")).toHaveLength(2);
    expect((await section("decisions"))[0]?.image_attachments).toEqual([]);
    expect(await section("merges")).toEqual([]);
    const counts = (await call(f.port, `${root}/needs-you/counts`, { cookie }))
      .json as {
      total_pending: number;
      tabs: { decisions: { count: number; attention: number } };
      distillation_confirmations: number;
    };
    expect(counts.distillation_confirmations).toBe(2);
    expect(
      counts.tabs.decisions.count -
        decisionsTab.decisions.length -
        decisionsTab.story_proposals.length,
    ).toBe(2);

    // Not effective before the owner confirms.
    expect(getMemory(f.store, project_id, "ui/submit")?.entry.status).toBe(
      "pending",
    );
    const confirmed = await post("C-21", "distillation-decision", {
      number: 1,
      verdict: "confirm",
    });
    expect(confirmed.status).toBe(200);
    expect(confirmed.json).toMatchObject({ status: "effective" });
    const memory = getMemory(f.store, project_id, "ui/submit");
    expect(memory?.entry.status).toBe("active");
    expect(memory?.revisions.find((r) => r.number === 1)?.status).toBe(
      "confirmed",
    );
    expect(card("C-21")?.distillations?.[0]?.status).toBe("effective");
    const timeline = f.store.getUpdates({
      project_id,
      card_id: "C-21" as CardId,
    }).timeline;
    expect(timeline.at(-1)?.body).toContain("已提炼（#1）：MEM-1 ui/submit r1");

    // A proposal PM rejected meanwhile refuses the confirmation; nothing changes.
    const order = getMemory(f.store, project_id, "ui/order");
    const revision = order?.revisions.find((r) => r.number === 1)?.id as string;
    decideMemory(
      f.store,
      project_id,
      { kind: "owner" },
      { revision_id: revision, verdict: "reject" },
      NOW,
    );
    const refused = await post("C-22", "distillation-decision", {
      number: 1,
      verdict: "confirm",
    });
    expect(refused.status).toBe(409);
    expect(card("C-22")?.distillations?.[0]?.status).toBe("awaiting_owner");
    expect(getMemory(f.store, project_id, "ui/order")?.entry.status).toBe(
      "pending",
    );
  } finally {
    await f.close();
  }
});
