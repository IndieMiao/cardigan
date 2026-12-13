import type { CardId } from "@cardigan/domain";
import { afterEach, expect, test } from "vitest";
import { call, type WebHarness, webHarness } from "../../test-support/web.js";
import { project_id, seedWebProject } from "../../test-support/web-data.js";
import { requestRoute } from "./http.js";

/** C-982: a person's card favorites through the Workbench API. */
const PASSWORD = "favorites-password";
let h: WebHarness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

let now = Date.parse("2026-03-01T00:00:00.000Z");
const clock = { now: () => new Date(now).toISOString() };

async function setup(options: { readWorkers?: boolean } = {}) {
  h = await webHarness({
    password: PASSWORD,
    clock,
    // C-644: the heavy reads in a read worker, on the disk store.
    ...(options.readWorkers
      ? {
          diskStore: true,
          workbenchReads: { workers: 1, maxQueue: 16, timeoutMs: 30_000 },
        }
      : {}),
  });
  const harness = h;
  seedWebProject(harness.store, harness.dataDir);
  harness.store.uow.run((tx) => {
    const card = tx.cards.get(project_id, "C-2");
    if (!card) throw new Error("missing fixture");
    tx.cards.put(project_id, {
      ...card,
      id: "C-4" as CardId,
      title: "Dropped idea",
      status: "cancelled",
      resolution: "cancelled",
    });
  });
  harness.store.createProject({ id: "p-other" });
  harness.store.uow.run((tx) => {
    const card = tx.cards.get(project_id, "C-1");
    if (!card) throw new Error("missing fixture");
    tx.cards.put("p-other" as typeof project_id, {
      ...card,
      project_id: "p-other" as typeof project_id,
    });
  });
  const cookie = await harness.login(PASSWORD);
  const path = (project: string, suffix: string) =>
    `/api/projects/${encodeURIComponent(project)}${suffix}`;
  const favorite = (
    card: string,
    favorited: unknown,
    options: { project?: string; headers?: Record<string, string> } = {},
  ) =>
    call(
      harness.port,
      path(options.project ?? project_id, `/cards/${card}/favorite`),
      {
        cookie,
        method: "POST",
        body: JSON.stringify({ favorited }),
        headers: {
          "content-type": "application/json",
          origin: `http://${harness.hostHeader}`,
          ...options.headers,
        },
      },
    );
  const list = async (project: string = project_id) => {
    const res = await call(harness.port, path(project, "/favorites"), {
      cookie,
    });
    expect(res.status).toBe(200);
    return res.json as {
      project_id: string;
      cards: Record<string, unknown>[];
    };
  };
  const counts = () => ({
    events: Number(
      harness.store.database.prepare("SELECT count(*) AS n FROM events").get()
        ?.n,
    ),
    timeline: Number(
      harness.store.database.prepare("SELECT count(*) AS n FROM timeline").get()
        ?.n,
    ),
  });
  return { harness, cookie, path, favorite, list, counts };
}

test("favorite and unfavorite are idempotent and write no event or timeline entry", async () => {
  const { favorite, list, counts } = await setup();
  const before = counts();
  expect(await list()).toEqual({ project_id, cards: [] });

  const first = await favorite("C-1", true);
  expect(first.status).toBe(200);
  expect(first.json).toEqual({
    project_id,
    card_id: "C-1",
    favorited: true,
    favorited_at: "2026-03-01T00:00:00.000Z",
  });
  now += 60_000;
  const again = await favorite("C-1", true);
  expect(again.status).toBe(200);
  expect(again.json).toEqual(first.json);

  const off = {
    project_id,
    card_id: "C-1",
    favorited: false,
    favorited_at: null,
  };
  for (let i = 0; i < 2; i++) {
    const res = await favorite("C-1", false);
    expect(res.status).toBe(200);
    expect(res.json).toEqual(off);
  }
  // A card never favorited unfavorites to the same answer.
  expect((await favorite("C-2", false)).json).toEqual({
    ...off,
    card_id: "C-2",
  });
  expect(await list()).toEqual({ project_id, cards: [] });
  expect(counts()).toEqual(before);
});

test("the list holds this project's favorites, newest first, finished and cancelled cards included", async () => {
  const { favorite, list } = await setup();
  for (const card of ["C-1", "C-3", "C-4", "C-2"]) {
    now += 1_000;
    expect((await favorite(card, true)).status).toBe(200);
  }
  now += 1_000;
  expect((await favorite("C-1", true, { project: "p-other" })).status).toBe(
    200,
  );
  const { cards } = await list();
  expect(cards.map((c) => [c.id, c.status])).toEqual([
    ["C-2", "in_progress"],
    ["C-4", "cancelled"],
    ["C-3", "done"],
    ["C-1", "in_progress"],
  ]);
  const [latest] = cards;
  expect(Object.keys(latest ?? {}).sort()).toEqual([
    "favorited_at",
    "id",
    "priority",
    "status",
    "title",
    "updated_at",
  ]);
  expect(cards.find((c) => c.id === "C-1")).toMatchObject({
    title: "Prepare the release",
    priority: expect.any(Number),
    updated_at: expect.any(String),
  });
  expect((await list("p-other")).cards.map((c) => c.id)).toEqual(["C-1"]);

  // Unfavoriting a finished card is the only way it leaves the list.
  expect((await favorite("C-3", false)).status).toBe(200);
  expect((await list()).cards.map((c) => c.id)).toEqual(["C-2", "C-4", "C-1"]);
});

test.each([
  ["inline", false],
  ["read worker", true],
])(
  "the card list and the card detail carry the favorite mark and refresh when it changes (%s)",
  async (_mode, readWorkers) => {
    const { harness, cookie, path, favorite } = await setup({ readWorkers });
    const cardsPath = path(project_id, "/cards?view=summary&sort=id&limit=50");
    const cards = async () => {
      const res = await call(harness.port, cardsPath, { cookie });
      expect(res.status).toBe(200);
      return res.json as {
        snapshot_version: string;
        cards: { id: string; favorited: boolean }[];
      };
    };
    const detail = async (card: string) => {
      const res = await call(harness.port, path(project_id, `/cards/${card}`), {
        cookie,
      });
      expect(res.status).toBe(200);
      return res.json as { favorited: boolean; card: { id: string } };
    };
    const version = async () =>
      (
        (
          await call(
            harness.port,
            path(project_id, "/cards/version?view=summary&sort=id&limit=50"),
            { cookie },
          )
        ).json as { snapshot_version: string }
      ).snapshot_version;

    const before = await cards();
    expect(before.cards.map((c) => [c.id, c.favorited])).toEqual([
      ["C-1", false],
      ["C-2", false],
      ["C-3", false],
      ["C-4", false],
    ]);
    expect(await detail("C-3")).toMatchObject({
      favorited: false,
      card: { id: "C-3" },
    });
    const unchanged = await version();
    expect(unchanged).toBe(before.snapshot_version);

    await favorite("C-3", true);
    const changed = await version();
    expect(changed).not.toBe(unchanged);
    const after = await cards();
    expect(after.snapshot_version).toBe(changed);
    expect(after.cards.filter((c) => c.favorited).map((c) => c.id)).toEqual([
      "C-3",
    ]);
    expect((await detail("C-3")).favorited).toBe(true);
    // The overview carries the card's head and so the mark; other sections
    // answer only their own part.
    expect((await detail("C-3?section=overview")).favorited).toBe(true);
    expect(await detail("C-3?section=attachments")).not.toHaveProperty(
      "favorited",
    );
    expect((await detail("C-1")).favorited).toBe(false);

    // Repeating the same favorite leaves the version alone.
    await favorite("C-3", true);
    expect(await version()).toBe(changed);

    // A delta against the previous version carries the card whose mark changed.
    const delta = await call(
      harness.port,
      `${cardsPath}&since_version=${encodeURIComponent(changed)}`,
      { cookie },
    );
    expect(delta.json).toMatchObject({ snapshot_version: changed });
    await favorite("C-3", false);
    const next = await call(
      harness.port,
      `${cardsPath}&since_version=${encodeURIComponent(changed)}`,
      { cookie },
    );
    expect(next.json).toMatchObject({
      delta: true,
      cards: [{ id: "C-3", favorited: false }],
    });
    expect((await detail("C-3")).favorited).toBe(false);
  },
);

test("Agent tokens and anonymous callers are refused; bad requests are rejected", async () => {
  const { harness, cookie, path, favorite } = await setup();
  const token = harness.store.issueToken({
    project_id,
    assignment_id: "A-1" as never,
    role: { role_version: 1, allowed_tools: ["whoami", "get_card"] },
  });
  const bearer = { authorization: `Bearer ${token.token}` };
  const routes = [
    { suffix: "/favorites", method: "GET" },
    { suffix: "/cards/C-1/favorite", method: "POST" },
  ];
  for (const { suffix, method } of routes) {
    const body =
      method === "POST" ? JSON.stringify({ favorited: true }) : undefined;
    const headers = {
      ...(body ? { "content-type": "application/json" } : {}),
      origin: `http://${harness.hostHeader}`,
    };
    // Bearer alone, and a logged-in browser that also carries one.
    for (const withCookie of [false, true])
      expect(
        (
          await call(harness.port, path(project_id, suffix), {
            ...(withCookie ? { cookie } : {}),
            method,
            ...(body ? { body } : {}),
            headers: { ...headers, ...bearer },
          })
        ).status,
      ).toBe(403);
    expect(
      (
        await call(harness.port, path(project_id, suffix), {
          method,
          ...(body ? { body } : {}),
          headers,
        })
      ).status,
    ).toBe(401);
  }
  expect(
    harness.store.database
      .prepare("SELECT count(*) AS n FROM card_favorites")
      .get()?.n,
  ).toBe(0);

  expect((await favorite("C-404", true)).status).toBe(404);
  expect((await favorite("C-1", "yes")).status).toBe(400);
  const extra = await call(
    harness.port,
    path(project_id, "/cards/C-1/favorite"),
    {
      cookie,
      method: "POST",
      body: JSON.stringify({ favorited: true, at: "2020-01-01" }),
      headers: {
        "content-type": "application/json",
        origin: `http://${harness.hostHeader}`,
      },
    },
  );
  expect(extra.status).toBe(400);
  expect(
    (
      await call(harness.port, path(project_id, "/cards/C-1/favorite"), {
        cookie,
      })
    ).status,
  ).toBe(405);
  expect(
    (await call(harness.port, path("p-missing", "/favorites"), { cookie }))
      .status,
  ).toBe(404);
  expect(requestRoute("/api/projects/p/favorites")).toBe(
    "/api/projects/:project_id/favorites",
  );
  expect(requestRoute("/api/projects/p/cards/C-1/favorite")).toBe(
    "/api/projects/:project_id/cards/:id/favorite",
  );
});
