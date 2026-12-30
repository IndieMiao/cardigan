import {
  type Assignment,
  type Card,
  type CardId,
  type ProjectId,
  STANDING_ROLE_TOOLS,
  type ToolName,
} from "@cardigan/domain";
import { clearProjectGroup, Store, setProjectGroup } from "@cardigan/store";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeEach, expect, test } from "vitest";
import { memoryLogger } from "./log.js";
import { type RunningServer, startMcpServer } from "./server.js";
import { acceptingVerifierFor, NOW, serverCard } from "./test-support.js";

/**
 * C-1107 contract: a standing PM Office/Ops links this project's card to a
 * card of another project in its group with `update_card`. Other groups,
 * other roles and the other project's data stay out of reach; Agents read
 * links as full numbers only.
 */
const own = "p-own" as ProjectId;
const peer = "p-peer" as ProjectId;
const outside = "p-out" as ProjectId;
const C1 = "C-1" as CardId;
const C3 = "C-3" as CardId;

let store: Store;
let server: RunningServer;
let clients: Client[];
let sequence = 0;

const card = (project: ProjectId, id: CardId, patch: Partial<Card> = {}) =>
  ({ ...serverCard, project_id: project, id, ...patch }) as Card;

function assignment(id: string, patch: Partial<Assignment>): Assignment {
  return {
    id: id as never,
    scope: "standing",
    role_id: "pm",
    role_version: 1,
    status: "active",
    runtime_state: "idle",
    runtime_ref: null,
    machine_id: "local",
    mcp_token_id: `tok-${id}`,
    created_at: NOW,
    ...patch,
  } as Assignment;
}

const people: Record<string, Assignment> = {
  office: assignment("A-1", { standing_mode: "office" }),
  ops: assignment("A-2", { standing_mode: "ops" }),
  coder: assignment("A-3", {
    scope: "work_item",
    role_id: "coder",
    work_item_id: "W-1" as never,
  } as Partial<Assignment>),
  item_pm: assignment("A-4", {
    scope: "work_item",
    work_item_id: "W-1" as never,
  } as Partial<Assignment>),
  plain_pm: assignment("A-5", {}),
};

const peerDoc = () =>
  store.database
    .prepare("SELECT doc FROM cards WHERE project_id = ? ORDER BY id")
    .all(peer)
    .map((r) => String(r.doc));

beforeEach(async () => {
  store = Store.open({ dbPath: ":memory:" });
  clients = [];
  for (const [id, code] of [
    [own, "OWN"],
    [peer, "PEER"],
    [outside, "OUTS"],
  ] as const)
    store.createProject({ id, code, name: `${code} name` });
  store.uow.run((tx) => {
    tx.cards.put(own, card(own, C1));
    tx.work_items.put(own, {
      id: "W-1" as never,
      card_id: C1,
      title: "own item",
      kind: "produce",
      role_id: "coder",
      required: true,
      depends_on: [],
      completion_criteria: [],
      status: "in_progress",
      assignment_id: "A-3" as never,
    });
    for (const role of ["pm", "coder"])
      tx.roles.put(own, {
        role_id: role,
        role_version: 1,
        allowed_tools: STANDING_ROLE_TOOLS,
        capabilities: [],
      });
    for (const a of Object.values(people)) tx.assignments.put(own, a);
    tx.cards.put(peer, card(peer, C1, { title: "Peer API" }));
    // A peer card linking back to this project's C-1.
    tx.cards.put(
      peer,
      card(peer, C3, {
        title: "Peer consumer",
        cross_project_links: [
          {
            project_id: own,
            project_code: "OWN",
            card_id: C1,
            linked_by: "human:M-1",
            linked_at: NOW,
          },
        ],
      }),
    );
    tx.cards.put(outside, card(outside, C1, { title: "Outside card" }));
  });
  expect(
    setProjectGroup(store, () => ({ kind: "human" }), {
      name: "FNK",
      projects: [own, peer],
      at: NOW,
    }).ok,
  ).toBe(true);
  server = await startMcpServer({
    store,
    deliveryVerifier: acceptingVerifierFor,
    log: memoryLogger().log,
  });
});

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  await server.close();
  store.close();
});

async function connect(
  who: keyof typeof people,
  allowed: readonly ToolName[] = STANDING_ROLE_TOOLS,
) {
  const a = people[who] as Assignment;
  const issued = store.issueToken({
    id: a.mcp_token_id,
    project_id: own,
    assignment_id: a.id,
    role: { role_version: 1, allowed_tools: allowed },
  });
  const client = new Client({ name: "cross-project-test", version: "1" });
  clients.push(client);
  await client.connect(
    new StreamableHTTPClientTransport(new URL(server.url), {
      requestInit: { headers: { Authorization: `Bearer ${issued.token}` } },
    }),
  );
  return client;
}

const call = (client: Client, name: string, args: object) =>
  client.callTool({
    name,
    arguments: { idempotency_key: `k-${++sequence}`, ...args },
  });
const error = (result: Awaited<ReturnType<typeof call>>) =>
  (result.structuredContent as { error?: { code: string; message: string } })
    ?.error;
const link = (client: Client, add?: string[], remove?: string[]) =>
  call(client, "update_card", {
    card_id: "C-1",
    cross_project_links: {
      ...(add ? { add } : {}),
      ...(remove ? { remove } : {}),
    },
  });
const getCard = async (client: Client) =>
  (
    (await call(client, "get_card", { card_id: "C-1" })).structuredContent as {
      card: Record<string, unknown>;
    }
  ).card;
const ownCard = () =>
  store.uow.read((tx) => tx.cards.get(own, C1)) as Card | undefined;

test.each(["office", "ops"] as const)(
  "PM %s links a same-group card; Agents read it as a full number only",
  async (who) => {
    const before = peerDoc();
    const pm = await connect(who);
    const result = await link(pm, ["PEER-C-1"]);
    expect(result.isError, JSON.stringify(result.structuredContent)).not.toBe(
      true,
    );
    expect(ownCard()?.cross_project_links).toEqual([
      expect.objectContaining({
        project_id: peer,
        project_code: "PEER",
        card_id: C1,
      }),
    ]);
    // The other project is not written.
    expect(peerDoc()).toEqual(before);
    const coder = await connect("coder");
    const seen = await getCard(coder);
    expect(seen.cross_project_links).toEqual([
      {
        card_id: "PEER-C-1",
        same_group: true,
        linked_by: `assignment:${people[who]?.id}`,
        linked_at: expect.any(String),
      },
    ]);
    expect(seen.cross_project_linked_by).toEqual([
      { card_id: "PEER-C-3", same_group: true, linked_at: NOW },
    ]);
    // Neither the other card's title nor its project id reaches the Agent.
    expect(JSON.stringify(seen)).not.toContain("Peer API");
    expect(JSON.stringify(seen)).not.toContain(peer);
  },
);

test("only same-group cards can be linked; nothing else is read or written", async () => {
  const pm = await connect("ops");
  for (const bad of ["OUTS-C-1", "OWN-C-1", "PEER-C-99", "C-1", "NOPE-C-1"]) {
    const result = await link(pm, [bad]);
    expect(result.isError, bad).toBe(true);
    expect(error(result)?.code, bad).toBe("validation_failed");
  }
  expect(ownCard()?.cross_project_links).toBeUndefined();
});

test.each(["coder", "item_pm", "plain_pm"] as const)(
  "%s cannot link, even with update_card in its Token",
  async (who) => {
    const result = await link(await connect(who), ["PEER-C-1"]);
    expect(result.isError).toBe(true);
    expect(ownCard()?.cross_project_links).toBeUndefined();
  },
);

test("after leaving the group the link stays, reads as not in the group, and can only be removed", async () => {
  const pm = await connect("ops");
  expect((await link(pm, ["PEER-C-1"])).isError).not.toBe(true);
  expect(
    clearProjectGroup(store, () => ({ kind: "human" }), {
      name: "FNK",
      at: NOW,
    }).ok,
  ).toBe(true);
  const seen = await getCard(pm);
  expect(seen.cross_project_links).toEqual([
    expect.objectContaining({ card_id: "PEER-C-1", same_group: false }),
  ]);
  expect(seen.cross_project_linked_by).toEqual([
    expect.objectContaining({ card_id: "PEER-C-3", same_group: false }),
  ]);
  const again = await link(pm, ["PEER-C-3"]);
  expect(error(again)?.code).toBe("validation_failed");
  expect((await link(pm, undefined, ["PEER-C-1"])).isError).not.toBe(true);
  expect(ownCard()?.cross_project_links).toBeUndefined();
});
