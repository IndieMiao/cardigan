/**
 * C-1006: card details read in their own workers and identical waiting reads
 * are read once, yet each member still sees only their own favorites and
 * granted projects; every detail and card page logs its cache hit or miss.
 */
import type { CardId, ProjectId } from "@cardigan/domain";
import { issueMemberInvitation } from "@cardigan/store";
import { afterEach, expect, test } from "vitest";
import { call, type WebHarness, webHarness } from "../../test-support/web.js";
import {
  NOW,
  project_id,
  seedWebProject,
} from "../../test-support/web-data.js";

const OWNER_PASSWORD = "owner password long enough";
const PASSWORD = "member password long enough";
const OTHER = "other-project" as ProjectId;
let h: WebHarness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const cookieOf = (response: { headers: Record<string, unknown> }) =>
  String(response.headers["set-cookie"]).split(";")[0] ?? "";

test("C-1006: members read the same cards at once and never see each other's favorites or projects; the log says hit or why not", async () => {
  const logs: Readonly<Record<string, unknown>>[] = [];
  const harness = await webHarness({
    password: OWNER_PASSWORD,
    allowMembers: true,
    diskStore: true,
    clock: { now: () => NOW },
    workbenchReads: {
      workers: 1,
      maxQueue: 64,
      timeoutMs: 30_000,
      slowWorkers: 1,
    },
    log: (event) => logs.push(event),
  });
  h = harness;
  seedWebProject(harness.store, harness.dataDir);
  expect(harness.store.createProject({ id: OTHER, code: "OTH" }).ok).toBe(true);
  const copy = (title: string) =>
    harness.store.uow.run((tx) => {
      const card = tx.cards.get(project_id, "C-1" as CardId);
      if (!card) throw new Error("missing fixture");
      tx.cards.put(OTHER, { ...card, project_id: OTHER, title });
    });
  copy("Other project's card");
  const owner = await harness.login(OWNER_PASSWORD);
  const { token } = harness.store.memberAccounts((db, now) =>
    issueMemberInvitation(
      db,
      { kind: "human" },
      { role: "member", grants: [{ project_id, role: "member" }] },
      now,
    ),
  );
  const origin = `http://127.0.0.1:${harness.port}`;
  const joined = await call(harness.port, "/api/invitations/accept", {
    method: "POST",
    body: JSON.stringify({
      token,
      name: "LISI",
      login: "lisi",
      password: PASSWORD,
    }),
    headers: { "content-type": "application/json", origin },
  });
  expect(joined.status).toBe(200);
  const member = cookieOf(joined);
  const favorite = await call(
    harness.port,
    `/api/projects/${project_id}/cards/C-1/favorite`,
    {
      cookie: member,
      method: "POST",
      body: JSON.stringify({ favorited: true }),
      headers: { "content-type": "application/json", origin },
    },
  );
  expect(favorite.status).toBe(200);

  const detail = (cookie: string, project: string = project_id) =>
    call(
      harness.port,
      `/api/projects/${project}/cards/C-1?section=overview&limit=20`,
      { cookie },
    );
  const board = (cookie: string) =>
    call(
      harness.port,
      `/api/projects/${project_id}/cards?view=summary&mode=board&limit=10`,
      { cookie },
    );
  const favorited = (json: unknown) =>
    (json as { favorited?: boolean }).favorited;
  const boardFavorited = (json: unknown) =>
    (json as { cards: { id: string; favorited: boolean }[] }).cards.find(
      (c) => c.id === "C-1",
    )?.favorited;
  for (let round = 0; round < 3; round++) {
    const [od1, md1, od2, md2, ob, mb, mo, oo] = await Promise.all([
      detail(owner),
      detail(member),
      detail(owner),
      detail(member),
      board(owner),
      board(member),
      detail(member, OTHER),
      detail(owner, OTHER),
    ]);
    for (const res of [od1, md1, od2, md2, ob, mb, oo])
      expect(res.status, res.body).toBe(200);
    expect([od1, od2].map((r) => favorited(r.json))).toEqual([false, false]);
    expect([md1, md2].map((r) => favorited(r.json))).toEqual([true, true]);
    expect(boardFavorited(ob.json)).toBe(false);
    expect(boardFavorited(mb.json)).toBe(true);
    // The member has no grant to the other project, whatever the owner reads.
    expect(mo.status).toBe(403);
    expect((oo.json as { card: { title: string } }).card.title).toBe(
      "Other project's card",
    );
  }

  // Every detail and card page logs its cache outcome.
  const last = (route: string) =>
    logs.filter((e) => e.event === "web_http" && e.route === route).at(-1);
  const DETAIL = "/api/projects/:project_id/cards/:id";
  const CARDS = "/api/projects/:project_id/cards";
  for (const line of logs.filter(
    (e) =>
      e.event === "web_http" &&
      (e.route === DETAIL || e.route === CARDS) &&
      e.status === 200,
  ))
    expect(line.cache_hit === true || typeof line.cache_miss === "string").toBe(
      true,
    );
  await detail(owner);
  // The detail reads in the slow worker, numbered after the project worker.
  expect(last(DETAIL)).toMatchObject({ cache_hit: true, read_worker: 1 });
  expect(last(DETAIL)).not.toHaveProperty("cache_miss");
  copy("Written in the other project");
  await detail(owner);
  expect(last(DETAIL)).toMatchObject({
    cache_hit: false,
    cache_miss: "write_other",
  });
  await board(owner);
  await board(owner);
  expect(last(CARDS)).toMatchObject({ cache_hit: true, read_worker: 0 });
});
