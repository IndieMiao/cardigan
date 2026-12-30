import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Assignment,
  type Card,
  type CardId,
  type Decision,
  type ProjectId,
  STANDING_ROLE_TOOLS,
  type ToolName,
} from "@cardigan/domain";
import { clearProjectGroup, Store, setProjectGroup } from "@cardigan/store";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeEach, expect, test } from "vitest";
import { fileAttachmentStore, sha256 } from "./attachments.js";
import { authenticate } from "./auth.js";
import { downloadAttachment } from "./download-attachment.js";
import { memoryLogger } from "./log.js";
import { type RunningServer, startMcpServer } from "./server.js";
import { acceptingVerifierFor, NOW, serverCard } from "./test-support.js";
import { getGroupCardTool, listGroupCardsTool } from "./tools/group-read.js";

/**
 * C-1106 contract: a standing PM Office/Ops of a grouped project reads the
 * other group projects' cards, read only. Non-group projects, other roles
 * and every write tool are refused; projects outside a group are unchanged.
 */
const own = "p-own" as ProjectId;
const peer = "p-peer" as ProjectId;
const outside = "p-out" as ProjectId;
const open = "C-1" as CardId;
const secret = "C-2" as CardId;
const bytes = Buffer.from("synthetic group attachment");
const hidden = Buffer.from("synthetic sensitive attachment");

let store: Store;
let server: RunningServer;
let dataDir: string;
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
  host_ops: assignment("A-5", { role_id: "host_ops" }),
};

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "cardigan-group-read-"));
  store = Store.open({ dbPath: ":memory:" });
  clients = [];
  for (const [id, code] of [
    [own, "OWN"],
    [peer, "PEER"],
    [outside, "OUTS"],
  ] as const)
    store.createProject({ id, code, name: `${code} name` });
  const blobs = fileAttachmentStore(dataDir);
  await blobs.put(sha256(bytes), bytes);
  await blobs.put(sha256(hidden), hidden);
  store.uow.run((tx) => {
    tx.cards.put(own, card(own, open));
    tx.work_items.put(own, {
      id: "W-1" as never,
      card_id: open,
      title: "own item",
      kind: "produce",
      role_id: "coder",
      required: true,
      depends_on: [],
      completion_criteria: [],
      status: "in_progress",
      assignment_id: "A-3" as never,
    });
    for (const role of ["pm", "coder", "host_ops"])
      tx.roles.put(own, {
        role_id: role,
        role_version: 1,
        allowed_tools: STANDING_ROLE_TOOLS,
        capabilities: [],
      });
    for (const a of Object.values(people)) tx.assignments.put(own, a);
    // The peer project: an open card that names C-2 in its text, a sensitive
    // card, a decision tied to the sensitive card, attachments on both.
    tx.cards.put(
      peer,
      card(peer, open, {
        title: "Peer API",
        goal: "Ship the API that C-2 needs",
        status: "in_progress",
      }),
    );
    tx.cards.put(
      peer,
      card(peer, secret, {
        title: "Peer secret",
        goal: "sensitive goal text",
        sensitive: true,
      }),
    );
    tx.cards.put(outside, card(outside, open, { title: "Outside card" }));
    tx.work_items.put(peer, {
      id: "W-1" as never,
      card_id: open,
      title: "peer item",
      kind: "produce",
      role_id: "coder",
      required: true,
      depends_on: [],
      completion_criteria: [],
      status: "delivered",
    } as never);
    tx.deliveries.put(peer, {
      id: "D-1",
      work_item_id: "W-1",
      run_id: "R-1",
      kind: "code",
      summary: "done, see C-2",
      test_results: [],
      known_gaps: [],
      attachments: [],
      requested_verifiers: [],
      subject: { kind: "git_head", value: "a".repeat(40) },
      status: "submitted",
    } as never);
    const decision: Decision = {
      id: "Q-1" as never,
      key: "Q-1" as never,
      kind: "choose",
      card_id: open,
      raised_by: "human",
      question: "about the secret card",
      context: "",
      options: [],
      recommended: "a",
      affected_cards: [secret],
      affected_work_items: [],
      blocking: false,
      decider: "human",
      doc_refs: [],
      status: "open",
    };
    tx.decisions.put(peer, decision);
    const entry = (id: string, cardId: CardId, body: string, more = {}) =>
      tx.timeline.put(peer, {
        id: id as never,
        short_id: id as never,
        card_id: cardId,
        event_seq: 1,
        type: "comment",
        body,
        refs: [],
        mentions: [],
        author: "human",
        retracted: false,
        created_at: NOW,
        ...more,
      });
    entry("C-1#1", open, "visible comment about C-1");
    entry("C-1#2", open, "decision copy about the secret", {
      type: "decision_request",
      decision_id: "Q-1",
    });
    entry("C-2#1", secret, "sensitive comment");
    tx.attachments.put(peer, {
      id: "attachment-1" as never,
      card_id: open,
      kind: "evidence",
      sha256: sha256(bytes),
      mime: "text/plain",
      size: bytes.length,
      original_filename: "api.txt",
      storage_path: "/synthetic/private/blob",
      uploaded_by: "human",
      attach_to: { kind: "timeline_entry", id: "C-1#1" as never },
    });
    tx.attachments.put(peer, {
      id: "attachment-2" as never,
      card_id: open,
      kind: "evidence",
      sha256: sha256(hidden),
      mime: "text/plain",
      size: hidden.length,
      original_filename: "decision-file.txt",
      storage_path: "/synthetic/private/blob2",
      uploaded_by: "human",
      attach_to: { kind: "timeline_entry", id: "C-1#2" as never },
    });
    tx.attachments.put(peer, {
      id: "attachment-3" as never,
      card_id: secret,
      kind: "evidence",
      sha256: sha256(hidden),
      mime: "text/plain",
      size: hidden.length,
      storage_path: "/synthetic/private/blob3",
      uploaded_by: "human",
      attach_to: { kind: "timeline_entry", id: "C-2#1" as never },
    });
    tx.events.append(peer, {
      id: tx.ids.nextEventId(),
      card_id: open,
      seq: tx.ids.nextEventSequence(peer, open),
      type: "card_merged",
      actor: { kind: "system", project_id: peer },
      created_at: NOW,
      payload: {
        completion_id: "D-9",
        result: { kind: "merged", merge_sha: "b".repeat(40) },
      },
    });
  });
  const set = setProjectGroup(store, () => ({ kind: "human" }), {
    name: "FNK",
    projects: [own, peer],
    at: NOW,
  });
  expect(set.ok).toBe(true);
  server = await startMcpServer({
    store,
    deliveryVerifier: acceptingVerifierFor,
    dataDir,
    attachmentStore: blobs,
    log: memoryLogger().log,
  });
});

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  await server.close();
  store.close();
  tokens.clear();
  await rm(dataDir, { recursive: true, force: true });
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
  const client = new Client({ name: "group-read-test", version: "1" });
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
const audits = () =>
  (store.streamEventsOfType?.(own, undefined, "cross_card_read") ?? []).map(
    (e) => e.payload as Record<string, unknown>,
  );
const download = (who: string, id: string) =>
  fetch(`${server.url}?attachment_id=${id}`, {
    headers: { Authorization: `Bearer ${tokens.get(who)}` },
  });

test.each(["office", "ops"] as const)(
  "PM %s lists same-group cards with full numbers; sensitive ones show only number, title and status",
  async (who) => {
    const client = await connect(who);
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(
      expect.arrayContaining(["list_group_cards", "get_group_card"]),
    );
    const listed = await ok<{
      group: string;
      projects: unknown[];
      cards: Record<string, unknown>[];
    }>(client, "list_group_cards", {});
    expect(listed.group).toBe("FNK");
    expect(listed.projects).toEqual([{ code: "PEER", name: "PEER name" }]);
    expect(listed.cards).toEqual([
      {
        id: "PEER-C-2",
        project: "PEER",
        title: "Peer secret",
        status: "todo",
        sensitive: true,
      },
      expect.objectContaining({
        id: "PEER-C-1",
        title: "Peer API",
        status: "in_progress",
      }),
    ]);
    expect(JSON.stringify(listed)).not.toContain("Outside card");
    // The keyword reads the goal of open cards only.
    expect(
      (
        await ok<{ cards: unknown[] }>(client, "list_group_cards", {
          query: "sensitive goal",
        })
      ).cards,
    ).toEqual([]);
    expect(
      (
        await ok<{ cards: { id: string }[] }>(client, "list_group_cards", {
          project: "PEER",
          status: ["in_progress"],
        })
      ).cards.map((c) => c.id),
    ).toEqual(["PEER-C-1"]);
    for (const project of ["OUTS", "OWN", "NONE"])
      expect(
        error(await call(client, "list_group_cards", { project }))?.code,
      ).toBe("validation_failed");
    expect(audits().at(-1)).toMatchObject({
      tool: "list_group_cards",
      group_projects: [peer],
      card_ids: ["PEER-C-1"],
      assignment_id: people[who]?.id,
    });
  },
);

test("get_group_card reads the card, work items, deliveries, merges, timeline and attachment metadata as the peer's PM sees them", async () => {
  const client = await connect("office");
  const view = await ok<Record<string, unknown>>(client, "get_group_card", {
    card_id: "PEER-C-1",
  });
  expect(view).toMatchObject({
    reference_notice: expect.stringContaining("只读"),
    project: { code: "PEER", name: "PEER name" },
    card: {
      id: "PEER-C-1",
      title: "Peer API",
      // Short numbers in the peer's text read as the peer's full numbers.
      goal: "Ship the API that PEER-C-2 needs",
      // Derived like get_card: the delivered producer puts it in review.
      status: "review",
      stored_status: "in_progress",
    },
    work_items: [{ id: "PEER-W-1", status: "delivered" }],
    deliveries: [
      {
        id: "PEER-D-1",
        work_item_id: "PEER-W-1",
        summary: "done, see PEER-C-2",
      },
    ],
    merges: [
      {
        result: "merged",
        merge_sha: "b".repeat(40),
        completion_id: "PEER-D-9",
      },
    ],
    timeline: [{ id: "PEER-C-1#1", body: "visible comment about PEER-C-1" }],
    attachments: [
      {
        id: "PEER-attachment-1",
        filename: "api.txt",
        sha256: sha256(bytes),
        attach_to: { kind: "timeline_entry", id: "PEER-C-1#1" },
      },
    ],
  });
  const text = JSON.stringify(view);
  // A decision tied to the sensitive card, its timeline copy and its file
  // stay hidden, exactly as for the peer project's own standing PM.
  for (const leak of [
    "decision copy",
    "decision-file",
    "attachment-2",
    "sensitive",
    "storage_path",
    "/synthetic/private",
  ])
    expect(text).not.toContain(leak);
  expect(audits().at(-1)).toMatchObject({
    tool: "get_group_card",
    card_id: "PEER-C-1",
    group_projects: [peer],
  });
  expect(await ok(client, "get_group_card", { card_id: "PEER-C-2" })).toEqual({
    reference_notice: expect.any(String),
    project: { code: "PEER", name: "PEER name" },
    card: { id: "PEER-C-2", title: "Peer secret", status: "todo" },
  });
});

test("get_group_card refuses own, non-group, unknown and short numbers", async () => {
  const client = await connect("ops");
  for (const card_id of ["OUTS-C-1", "OWN-C-1", "C-1", "PEER-Q-1", "XYZ-C-1"])
    expect(
      error(await call(client, "get_group_card", { card_id }))?.code,
      card_id,
    ).toBe("validation_failed");
  expect(
    error(await call(client, "get_group_card", { card_id: "PEER-C-99" }))?.code,
  ).toBe("not_found");
});

test.each(["coder", "item_pm", "host_ops"] as const)(
  "%s never sees or runs the group tools, even with them in its Token",
  async (who) => {
    const client = await connect(who);
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).not.toContain("list_group_cards");
    expect(names).not.toContain("get_group_card");
    for (const [tool, args] of [
      ["list_group_cards", {}],
      ["get_group_card", { card_id: "PEER-C-1" }],
    ] as const)
      expect(error(await call(client, tool, args))?.code).toBe(
        "forbidden_tool",
      );
    expect((await download(who, "PEER-attachment-1")).status).toBe(404);
    // The handlers refuse on their own too (defense in depth).
    const auth = authenticate(store, tokens.get(who) as string);
    if (!auth.ok) throw new Error("auth");
    const context = {
      store,
      identity: {
        ...auth.value,
        actor: { ...auth.value.actor, allowed_tools: STANDING_ROLE_TOOLS },
      },
    };
    await expect(async () =>
      listGroupCardsTool.handler({}, context),
    ).rejects.toMatchObject({ code: "forbidden_tool" });
    await expect(async () =>
      getGroupCardTool.handler({ card_id: "PEER-C-1" }, context),
    ).rejects.toMatchObject({ code: "forbidden_tool" });
  },
);

test("the Token still acts only in its own project: other tools refuse the peer's full numbers", async () => {
  const client = await connect("office");
  for (const [tool, args] of [
    ["get_card", { card_id: "PEER-C-1" }],
    ["read_attachment", { attachment_id: "PEER-attachment-1" }],
    ["post_comment", { card_id: "PEER-C-1", body: "hello" }],
    ["update_card", { card_id: "PEER-C-1", title: "taken over" }],
    ["create_card", { title: "x", goal: "y", depends_on_cards: ["PEER-C-1"] }],
  ] as const) {
    const refused = error(await call(client, tool, args));
    expect(refused?.code, tool).toBe("validation_failed");
    expect(refused?.message, tool).toContain("不属于本会话的项目");
  }
  const peerState = store.uow.read((tx) => ({
    title: tx.cards.get(peer, open)?.title,
    timeline: tx.timeline.list(peer).length,
    events: tx.events.listAfter(peer, open, 0).length,
  }));
  expect(peerState).toEqual({ title: "Peer API", timeline: 3, events: 1 });
});

test("PM downloads a visible same-group attachment with the helper; hidden and sensitive ones are 404", async () => {
  await connect("office");
  const token = tokens.get("office") as string;
  const file = join(dataDir, "downloaded.txt");
  expect(
    await downloadAttachment(server.url, "PEER-attachment-1", file, token),
  ).toMatchObject({
    attachment_id: "PEER-attachment-1",
    sha256: sha256(bytes),
    reference_only: true,
  });
  expect(await readFile(file)).toEqual(bytes);
  expect(audits().at(-1)).toMatchObject({
    tool: "get_group_card",
    attachment_id: "PEER-attachment-1",
    card_id: "PEER-C-1",
  });
  for (const id of [
    "PEER-attachment-2",
    "PEER-attachment-3",
    "PEER-attachment-9",
    "OUTS-attachment-1",
  ]) {
    const response = await download("office", id);
    expect(response.status, id).toBeGreaterThanOrEqual(400);
    expect(await response.text()).not.toContain("synthetic");
  }
});

test("a project outside every group behaves as before: the group tools are refused", async () => {
  const cleared = clearProjectGroup(store, () => ({ kind: "human" }), {
    name: "FNK",
    at: NOW,
  });
  expect(cleared.ok).toBe(true);
  const client = await connect("office");
  for (const [tool, args] of [
    ["list_group_cards", {}],
    ["get_group_card", { card_id: "PEER-C-1" }],
  ] as const)
    expect(error(await call(client, tool, args))).toMatchObject({
      code: "not_found",
      message: "本项目不在任何项目组里",
    });
  expect((await download("office", "PEER-attachment-1")).status).toBe(404);
  expect(audits()).toEqual([]);
});
