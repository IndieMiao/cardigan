/**
 * C-1107: the Workbench reads both ends of a card's cross-project links.
 * The other end in a project the viewer has no grant for reads as its full
 * number and `access: "forbidden"` only — no title, status or group fact.
 */
import type { Card, CardId, ProjectId } from "@cardigan/domain";
import {
  issueMemberInvitation,
  type Store,
  setProjectGroup,
} from "@cardigan/store";
import { afterEach, expect, test } from "vitest";
import { call, type WebHarness, webHarness } from "../../test-support/web.js";
import { project_id, seedWebProject } from "../../test-support/web-data.js";

const OWNER_PASSWORD = "owner password long enough";
const PASSWORD = "member password long enough";
const HIDDEN = "hidden-project" as ProjectId;
const SHOWN = "shown-project" as ProjectId;
const NOW = "2026-12-30T00:00:00.000Z";
const harnesses: WebHarness[] = [];
afterEach(async () => {
  for (const harness of harnesses.splice(0)) await harness.close();
});

const link = (project: ProjectId, code: string, card: string) => ({
  project_id: project,
  project_code: code,
  card_id: card as CardId,
  linked_by: "human:M-1" as const,
  linked_at: NOW,
});

function seed(store: Store) {
  for (const [id, code] of [
    [HIDDEN, "HID"],
    [SHOWN, "SHW"],
  ] as const)
    expect(store.createProject({ id, code }).ok).toBe(true);
  store.uow.run((tx) => {
    const base = tx.cards.get(project_id, "C-1" as CardId) as Card;
    const own = tx.cards.get(project_id, "C-1" as CardId) as Card;
    tx.cards.put(project_id, {
      ...own,
      cross_project_links: [
        link(HIDDEN, "HID", "C-7"),
        link(SHOWN, "SHW", "C-8"),
        link(SHOWN, "SHW", "C-99"),
      ],
    });
    tx.cards.put(HIDDEN, {
      ...base,
      id: "C-7" as CardId,
      project_id: HIDDEN,
      title: "Secret plan",
      status: "in_progress",
    });
    tx.cards.put(HIDDEN, {
      ...base,
      id: "C-9" as CardId,
      project_id: HIDDEN,
      title: "Secret consumer",
      cross_project_links: [
        link(project_id, store.projectCode(project_id) ?? "", "C-1"),
      ],
    });
    tx.cards.put(SHOWN, {
      ...base,
      id: "C-8" as CardId,
      project_id: SHOWN,
      title: "Shown API",
      status: "in_progress",
    });
    tx.events.append(SHOWN, {
      id: tx.ids.nextEventId(),
      card_id: "C-8" as CardId,
      seq: tx.ids.nextEventSequence(SHOWN, "C-8" as CardId),
      type: "card_merged",
      actor: { kind: "system", project_id: SHOWN },
      created_at: NOW,
      payload: {},
    });
  });
  expect(
    setProjectGroup(store, () => ({ kind: "human" }), {
      name: "G",
      projects: [project_id, HIDDEN],
      at: NOW,
    }).ok,
  ).toBe(true);
}

async function start() {
  const h = await webHarness({
    password: OWNER_PASSWORD,
    allowMembers: true,
    overrides: { loginFailureDelayMs: 1 },
    stream: { pollMs: 10, heartbeatMs: 1_000, sessionCheckMs: 20 },
  });
  harnesses.push(h);
  seedWebProject(h.store, h.dataDir);
  seed(h.store);
  return h;
}

const post = (h: WebHarness, path: string, body: unknown) =>
  call(h.port, path, {
    method: "POST",
    body: JSON.stringify(body),
    headers: {
      "content-type": "application/json",
      origin: `http://127.0.0.1:${h.port}`,
    },
  });
const cookieOf = (response: { headers: Record<string, unknown> }) =>
  String(response.headers["set-cookie"]).split(";")[0] ?? "";

async function member(h: WebHarness) {
  const { token } = h.store.memberAccounts((db, now) =>
    issueMemberInvitation(
      db,
      { kind: "human" },
      {
        role: "member",
        grants: [
          { project_id, role: "member" },
          { project_id: SHOWN, role: "member" },
        ],
      },
      now,
    ),
  );
  const response = await post(h, "/api/invitations/accept", {
    token,
    name: "ALICE",
    login: "alice",
    password: PASSWORD,
  });
  expect(response.status).toBe(200);
  return cookieOf(response);
}

const detail = async (h: WebHarness, cookie: string) => {
  const response = await call(h.port, `/api/projects/${project_id}/cards/C-1`, {
    cookie,
  });
  expect(response.status).toBe(200);
  return response as {
    json: {
      card: Record<string, unknown>;
      relations: { cross_project: { links: unknown[]; linked_by: unknown[] } };
    };
    body: string;
  };
};

test("a viewer without a grant sees only the number and the forbidden mark", async () => {
  const h = await start();
  const alice = await member(h);
  const seen = await detail(h, alice);
  expect(seen.json.relations.cross_project).toEqual({
    links: [
      { id: "HID-C-7", access: "forbidden" },
      {
        id: "SHW-C-8",
        access: "granted",
        same_group: false,
        project_id: SHOWN,
        local_id: "C-8",
        title: "Shown API",
        status: "in_progress",
        merged: true,
      },
      { id: "SHW-C-99", access: "missing", same_group: false },
    ],
    linked_by: [{ id: "HID-C-9", access: "forbidden" }],
  });
  expect(JSON.stringify(seen.json)).not.toContain("Secret");
  // The stored rows (which name the other project) stay off the card.
  expect(seen.json.card.cross_project_links).toBeUndefined();
  expect(seen.json.card.cross_project_link_count).toBe(3);
});

test("the administrator sees both ends with title, status and group", async () => {
  const h = await start();
  const admin = cookieOf(
    await post(h, "/api/login", { password: OWNER_PASSWORD }),
  );
  const seen = await detail(h, admin);
  expect(seen.json.relations.cross_project.links[0]).toEqual({
    id: "HID-C-7",
    access: "granted",
    same_group: true,
    project_id: HIDDEN,
    local_id: "C-7",
    title: "Secret plan",
    status: "in_progress",
    merged: false,
  });
  expect(seen.json.relations.cross_project.linked_by).toEqual([
    expect.objectContaining({
      id: "HID-C-9",
      access: "granted",
      same_group: true,
      title: "Secret consumer",
    }),
  ]);
});

test("the card list carries the link count, not the rows", async () => {
  const h = await start();
  const alice = await member(h);
  const response = await call(h.port, `/api/projects/${project_id}/cards`, {
    cookie: alice,
  });
  const cards = (response.json as { cards: Record<string, unknown>[] }).cards;
  const own = cards.find((c) => c.id === "C-1");
  expect(own?.cross_project_link_count).toBe(3);
  expect(own?.cross_project_links).toBeUndefined();
});
