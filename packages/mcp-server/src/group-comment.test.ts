import {
  type Assignment,
  type Card,
  type CardId,
  type ProjectId,
  STANDING_ROLE_TOOLS,
  type TimelineEntry,
  type ToolName,
} from "@cardigan/domain";
import { clearProjectGroup, Store, setProjectGroup } from "@cardigan/store";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeEach, expect, test } from "vitest";
import { authenticate } from "./auth.js";
import { memoryLogger } from "./log.js";
import { type RunningServer, startMcpServer } from "./server.js";
import { acceptingVerifierFor, NOW, serverCard } from "./test-support.js";
import { postGroupCommentTool } from "./tools/group-comment.js";

/**
 * C-1108 contract: a standing PM Office/Ops leaves a comment on a card of
 * another project in its group and names that project's PM Office or Ops.
 * The comment shows the source project and the speaker; non-group
 * projects, other roles and sensitive cards are refused, nothing else is
 * written, and the comment reaches only the named PM.
 */
const own = "p-own" as ProjectId;
const peer = "p-peer" as ProjectId;
const outside = "p-out" as ProjectId;
const open = "C-1" as CardId;
const secret = "C-2" as CardId;

let store: Store;
let server: RunningServer;
let clients: Client[];
let sequence = 0;
const tokens = new Map<string, string>();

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
  office: assignment("A-1", {
    standing_mode: "office",
    employee_id: "E-1" as never,
  }),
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
  host_ops: assignment("A-5", { role_id: "host_ops" }),
  legacy_pm: assignment("A-6", {}),
};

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
    tx.employees.put({
      id: "E-1",
      name: "王熙凤",
      title: "项目经理",
      bio: "",
      avatar: null,
      role_id: "pm",
      launch_profile_ref: null,
      status: "active",
      created_at: NOW,
      updated_at: NOW,
    });
    tx.cards.put(own, card(own, open, { title: "Own card" }));
    for (const role of ["pm", "coder", "host_ops"])
      tx.roles.put(own, {
        role_id: role,
        role_version: 1,
        allowed_tools: STANDING_ROLE_TOOLS,
        capabilities: [],
      });
    for (const a of Object.values(people)) tx.assignments.put(own, a);
    // The peer project: its own Office (also A-1) and Ops, a coder on C-1,
    // an open card and a sensitive one.
    tx.cards.put(peer, card(peer, open, { title: "Peer API" }));
    tx.cards.put(
      peer,
      card(peer, secret, { title: "Peer secret", sensitive: true }),
    );
    tx.cards.put(outside, card(outside, open, { title: "Outside card" }));
    tx.assignments.put(peer, assignment("A-1", { standing_mode: "office" }));
    tx.assignments.put(peer, assignment("A-2", { standing_mode: "ops" }));
    tx.assignments.put(
      peer,
      assignment("A-3", {
        scope: "work_item",
        role_id: "coder",
        work_item_id: "W-1" as never,
      } as Partial<Assignment>),
    );
    tx.assignments.put(outside, assignment("A-1", { standing_mode: "office" }));
    const first = tx.ids.nextTimelineEntryId(peer, open);
    tx.timeline.put(peer, {
      id: first,
      short_id: first,
      card_id: open,
      event_seq: 1,
      type: "comment",
      body: "peer question",
      refs: [],
      mentions: [],
      author: "human",
      retracted: false,
      created_at: NOW,
    });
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
  tokens.clear();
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
  tokens.set(who, issued.token);
  const client = new Client({ name: "group-comment-test", version: "1" });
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
async function ok<T = Record<string, unknown>>(
  client: Client,
  name: string,
  args: object,
): Promise<T> {
  const result = await call(client, name, args);
  expect(result.isError, JSON.stringify(result.structuredContent)).not.toBe(
    true,
  );
  return result.structuredContent as T;
}
const peerComments = () =>
  store.uow.read((tx) =>
    tx.timeline.list(peer).filter((e) => e.group_source !== undefined),
  );
/** Everything except the peer's timeline and comment events, per project. */
const untouched = () =>
  store.uow.read((tx) =>
    [own, peer, outside].map((p) => ({
      cards: tx.cards.list(p),
      work_items: tx.work_items.list(p),
      // MCP calls stamp the caller's activity; nothing else may change.
      assignments: tx.assignments
        .list(p)
        .map(({ last_mcp_activity_at: _at, ...a }) => a)
        .sort((x, y) => x.id.localeCompare(y.id)),
      decisions: tx.decisions.list(p),
      human_actions: tx.human_actions.list(p),
      runs: tx.runs.list(p),
    })),
  );

test.each(["office", "ops"] as const)(
  "PM %s comments on a same-group card; it shows the source project and speaker and names only the peer's PM",
  async (who) => {
    const client = await connect(who);
    expect((await client.listTools()).tools.map((t) => t.name)).toContain(
      "post_group_comment",
    );
    const before = untouched();
    const posted = await ok(client, "post_group_comment", {
      card_id: "PEER-C-1",
      body: "我们的 C-1 依赖你们这张卡，@A-3 先别动接口",
      mentions: ["pm_office", "pm_ops"],
      source_card_id: "OWN-C-1",
      reply_to: "PEER-C-1#1",
    });
    expect(posted).toMatchObject({
      card_id: "PEER-C-1",
      entry_id: "PEER-C-1#2",
      project: { code: "PEER" },
      notified: ["pm_office", "pm_ops"],
      shown_as: who === "office" ? "OWN · 王熙凤（PM Office）" : "OWN · PM Ops",
    });
    const [entry] = peerComments() as TimelineEntry[];
    expect(entry).toMatchObject({
      id: "C-1#2",
      card_id: "C-1",
      type: "comment",
      author: "system",
      reply_to: "C-1#1",
      refs: [],
      // The peer's own A-1 / A-2, even though the speaker is also an A-1/A-2.
      mentions: ["@A-1", "@A-2"],
      body: "我们的 OWN-C-1 依赖你们这张卡，@OWN-A-3 先别动接口",
      group_source: {
        project_id: own,
        project_code: "OWN",
        assignment_id: `OWN-${people[who]?.id}`,
        standing_mode: who,
        source_card_id: "OWN-C-1",
      },
    });
    // Only this comment was written: no card, work item, Run or decision.
    expect(untouched()).toEqual(before);
    const events = store.uow.read((tx) => tx.events.listAfter(peer, open, 0));
    expect(events.map((e) => [e.type, e.actor])).toEqual([
      ["comment_posted", { kind: "system", project_id: peer }],
    ]);
    // The speaker's own project records what it wrote where.
    expect(
      store.uow
        .read((tx) => tx.events.listAfter(own, undefined, 0))
        .filter((e) => e.type === "group_comment_posted")
        .map((e) => e.payload),
    ).toEqual([
      expect.objectContaining({
        card_id: "PEER-C-1",
        entry_id: "PEER-C-1#2",
        group_projects: [peer],
        assignment_id: people[who]?.id,
      }),
    ]);
    // The group read shows who wrote it.
    const read = await ok<{ timeline: Record<string, unknown>[] }>(
      client,
      "get_group_card",
      { card_id: "PEER-C-1" },
    );
    expect(read.timeline.at(-1)).toMatchObject({
      id: "PEER-C-1#2",
      author_display: posted.shown_as,
      group_source: { project_code: "OWN" },
    });
  },
);

test("non-group, own, sensitive, short and unknown targets are refused and write nothing", async () => {
  const client = await connect("office");
  for (const [card_id, code] of [
    ["OUTS-C-1", "validation_failed"],
    ["OWN-C-1", "validation_failed"],
    ["C-1", "validation_failed"],
    ["XYZ-C-1", "validation_failed"],
    ["PEER-Q-1", "validation_failed"],
    ["PEER-C-99", "not_found"],
    ["PEER-C-2", "unauthorized"],
  ] as const)
    expect(
      error(
        await call(client, "post_group_comment", {
          card_id,
          body: "hello",
          mentions: ["pm_office"],
        }),
      )?.code,
      card_id,
    ).toBe(code);
  for (const extra of [
    { mentions: [] },
    { mentions: ["coder"] },
    { mentions: ["A-3"] },
    { reply_to: "PEER-C-2#1" },
    { reply_to: "OWN-C-1#1" },
    { source_card_id: "PEER-C-1" },
    { source_card_id: "C-9" },
    // Fields of post_comment that carry side effects do not exist here.
    { host_report_for: "H-1" },
    { story_summary: true },
    { work_item_id: "W-1" },
  ])
    expect(
      error(
        await call(client, "post_group_comment", {
          card_id: "PEER-C-1",
          body: "hello",
          mentions: ["pm_office"],
          ...extra,
        }),
      )?.code,
      JSON.stringify(extra),
    ).toMatch(/validation_failed|not_found/u);
  expect(peerComments()).toEqual([]);
  expect(store.uow.read((tx) => tx.timeline.list(outside).length)).toBe(0);
});

test.each(["coder", "item_pm", "host_ops", "legacy_pm"] as const)(
  "%s never sees or runs post_group_comment, even with it in its Token",
  async (who) => {
    const client = await connect(who);
    expect((await client.listTools()).tools.map((t) => t.name)).not.toContain(
      "post_group_comment",
    );
    expect(
      error(
        await call(client, "post_group_comment", {
          card_id: "PEER-C-1",
          body: "hello",
          mentions: ["pm_office"],
        }),
      )?.code,
    ).toBe("forbidden_tool");
    // The handler refuses on its own too (defense in depth).
    const auth = authenticate(store, tokens.get(who) as string);
    if (!auth.ok) throw new Error("auth");
    await expect(async () =>
      postGroupCommentTool.handler(
        {
          card_id: "PEER-C-1",
          body: "hello",
          mentions: ["pm_office"],
          idempotency_key: "direct",
        },
        {
          store,
          identity: {
            ...auth.value,
            actor: {
              ...auth.value.actor,
              allowed_tools: STANDING_ROLE_TOOLS,
            },
          },
        },
      ),
    ).rejects.toMatchObject({ code: "forbidden_tool" });
    expect(peerComments()).toEqual([]);
  },
);

test("the peer must have the named PM on duty", async () => {
  store.uow.run((tx) => {
    const ops = tx.assignments.get(peer, "A-2" as never) as Assignment;
    tx.assignments.put(peer, { ...ops, status: "released" } as Assignment);
  });
  const client = await connect("office");
  expect(
    error(
      await call(client, "post_group_comment", {
        card_id: "PEER-C-1",
        body: "hello",
        mentions: ["pm_ops"],
      }),
    ),
  ).toMatchObject({
    code: "validation_failed",
    message: "对方项目没有在岗的 PM Ops",
  });
  expect(peerComments()).toEqual([]);
});

test("a replayed key returns the same comment once; outside a group the tool is refused", async () => {
  const client = await connect("ops");
  const args = {
    idempotency_key: "same",
    card_id: "PEER-C-1",
    body: "once",
    mentions: ["pm_office"],
  };
  const first = await client.callTool({
    name: "post_group_comment",
    arguments: args,
  });
  const again = await client.callTool({
    name: "post_group_comment",
    arguments: args,
  });
  expect(again.structuredContent).toEqual(first.structuredContent);
  expect(peerComments()).toHaveLength(1);
  expect(
    clearProjectGroup(store, () => ({ kind: "human" }), {
      name: "FNK",
      at: NOW,
    }).ok,
  ).toBe(true);
  expect(
    error(
      await call(client, "post_group_comment", {
        card_id: "PEER-C-1",
        body: "after",
        mentions: ["pm_office"],
      }),
    ),
  ).toMatchObject({ code: "not_found", message: "本项目不在任何项目组里" });
  expect(peerComments()).toHaveLength(1);
});

test("the peer's own readers see the source project and speaker, not 系统", async () => {
  const client = await connect("office");
  await ok(client, "post_group_comment", {
    card_id: "PEER-C-1",
    body: "hello",
    mentions: ["pm_office"],
  });
  // The peer's Office reads its own card with get_card and get_updates.
  const issued = store.issueToken({
    id: "tok-peer-office",
    project_id: peer,
    assignment_id: "A-1" as never,
    role: { role_version: 1, allowed_tools: STANDING_ROLE_TOOLS },
  });
  store.uow.run((tx) => {
    const a = tx.assignments.get(peer, "A-1" as never) as Assignment;
    tx.assignments.put(peer, { ...a, mcp_token_id: "tok-peer-office" });
    tx.roles.put(peer, {
      role_id: "pm",
      role_version: 1,
      allowed_tools: STANDING_ROLE_TOOLS,
      capabilities: [],
    });
  });
  const reader = new Client({ name: "peer-office", version: "1" });
  clients.push(reader);
  await reader.connect(
    new StreamableHTTPClientTransport(new URL(server.url), {
      requestInit: { headers: { Authorization: `Bearer ${issued.token}` } },
    }),
  );
  const shown = "OWN · 王熙凤（PM Office）";
  const view = await ok<{ timeline: Record<string, unknown>[] }>(
    reader,
    "get_card",
    { card_id: "C-1" },
  );
  expect(view.timeline.at(-1)).toMatchObject({
    author: "system",
    author_display: shown,
    group_source: { project_code: "OWN", assignment_id: "OWN-A-1" },
  });
  const updates = await ok<{
    events: Record<string, unknown>[];
    timeline: Record<string, unknown>[];
  }>(reader, "get_updates", { card_id: "C-1" });
  expect(updates.timeline.at(-1)).toMatchObject({ author_display: shown });
  expect(updates.events.find((e) => e.type === "comment_posted")).toMatchObject(
    { author_display: shown },
  );
});
