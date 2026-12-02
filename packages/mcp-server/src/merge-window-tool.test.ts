import type { Assignment } from "@cardigan/domain";
import { STANDING_ROLE_TOOLS, standingTools } from "@cardigan/domain";
import { Store } from "@cardigan/store";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeEach, expect, test } from "vitest";
import { memoryLogger } from "./log.js";
import { type RunningServer, startMcpServer } from "./server.js";
import {
  acceptingVerifierFor,
  card_id,
  NOW,
  project_id,
  seedProject,
} from "./test-support.js";

// C-875: PM Ops closing a card that never had a merge window got
// "Provided value cannot be bound to SQLite parameter 5": the reply was
// undefined and the idempotency record's response column could not bind it.
let store: Store;
let server: RunningServer;
let client: Client;

const ops: Assignment = {
  id: "A-2" as never,
  scope: "standing",
  standing_mode: "ops",
  role_id: "pm",
  role_version: 1,
  status: "active",
  runtime_state: "idle",
  runtime_ref: null,
  machine_id: "local",
  mcp_token_id: "fixture-pm",
  created_at: NOW,
};

beforeEach(async () => {
  store = Store.open({ dbPath: ":memory:" });
  seedProject(store, { allowed_tools: STANDING_ROLE_TOOLS });
  store.uow.run((tx) => {
    tx.assignments.put(project_id, ops);
    tx.roles.put(project_id, {
      role_id: "pm",
      role_version: 1,
      allowed_tools: STANDING_ROLE_TOOLS,
      capabilities: [],
    });
  });
  server = await startMcpServer({
    store,
    deliveryVerifier: acceptingVerifierFor,
    log: memoryLogger().log,
  });
  const issued = store.issueToken({
    project_id,
    assignment_id: ops.id,
    role: {
      role_version: 1,
      allowed_tools: standingTools(STANDING_ROLE_TOOLS, "ops"),
    },
  });
  client = new Client({ name: "merge-window-test", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(server.url), {
      requestInit: { headers: { Authorization: `Bearer ${issued.token}` } },
    }),
  );
});

afterEach(async () => {
  await client.close();
  await server.close();
  store.close();
});

const setWindow = (open: boolean, key: string) =>
  client.callTool({
    name: "set_merge_window",
    arguments: { card_id, open, reason: "测试", idempotency_key: key },
  });
const windowEvents = () =>
  store.uow
    .read((tx) => tx.events.listAfter(project_id, card_id, 0))
    .filter((e) => e.type === "merge_window_changed");

test("PM Ops closes a card that never had a window, and replays the reply", async () => {
  for (let i = 0; i < 2; i++) {
    const closed = await setWindow(false, "close-none");
    expect(closed.isError, JSON.stringify(closed.content)).not.toBe(true);
    expect(closed.structuredContent).toEqual({ result: null });
  }
  expect(windowEvents()).toHaveLength(0);
});

test("PM Ops opens, closes and closes again a merge window", async () => {
  const opened = await setWindow(true, "open");
  expect(opened.isError, JSON.stringify(opened.content)).not.toBe(true);
  expect(opened.structuredContent).toMatchObject({ card_id, open: true });
  const closed = await setWindow(false, "close");
  expect(closed.isError, JSON.stringify(closed.content)).not.toBe(true);
  expect(closed.structuredContent).toMatchObject({ card_id, open: false });
  const again = await setWindow(false, "close-again");
  expect(again.isError, JSON.stringify(again.content)).not.toBe(true);
  expect(again.structuredContent).toMatchObject({ card_id, open: false });
  expect(windowEvents().map((e) => e.payload)).toMatchObject([
    { open: true },
    { open: false },
  ]);
});
