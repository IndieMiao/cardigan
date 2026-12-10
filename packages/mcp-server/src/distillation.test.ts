import {
  type AssignmentId,
  type CardDistillation,
  STANDING_ROLE_TOOLS,
  standingTools,
  type ToolName,
} from "@cardigan/domain";
import { getMemory, memoryToolHost, Store } from "@cardigan/store";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { expect, test } from "vitest";
import { startMcpServer } from "./server.js";
import {
  acceptingVerifierFor,
  card_id,
  project_id,
  seedProject,
} from "./test-support.js";

/**
 * C-958: PM Office drafts a distillation over MCP; the host reads the named
 * memory proposals from the real store inside the command, and nothing in
 * memory takes effect.
 */
const NOW = "2026-12-10T00:00:00.000Z";

test("C-958 PM Office's draft is checked against the project memory over MCP", async () => {
  const store = Store.open({ dbPath: ":memory:" });
  store.createProject({ id: project_id });
  const { assignment } = seedProject(store, {
    allowed_tools: ["whoami"] as ToolName[],
  });
  store.uow.run((tx) => {
    tx.assignments.put(project_id, {
      ...assignment,
      id: "A-90" as AssignmentId,
      scope: "standing",
      work_item_id: undefined,
      role_id: "pm",
      standing_mode: "office",
    } as never);
    tx.roles.put(project_id, {
      role_id: "pm",
      role_version: 1,
      allowed_tools: [...STANDING_ROLE_TOOLS],
      capabilities: ["verify"],
    });
    const card = tx.cards.get(project_id, card_id);
    if (!card) throw new Error("seeded card missing");
    tx.cards.put(project_id, {
      ...card,
      distillations: [
        {
          number: 1,
          status: "requested",
          request: "提炼成提交样式",
          requested_at: NOW,
          request_entry_id: `${card_id}#1`,
          event_id: "0".repeat(26),
          updated_at: NOW,
        } as unknown as CardDistillation,
      ],
    });
  });
  const server = await startMcpServer({
    store,
    deliveryVerifier: acceptingVerifierFor,
    port: 0,
    memory: memoryToolHost(store),
    memoryClock: () => NOW,
    acknowledgeRuns: false,
    log: () => {},
  });
  const client = new Client({ name: "distillation-test", version: "1" });
  try {
    const token = store.issueToken({
      project_id,
      assignment_id: "A-90" as AssignmentId,
      role: {
        role_version: 1,
        allowed_tools: [...standingTools(STANDING_ROLE_TOOLS, "office")],
      },
    }).token;
    await client.connect(
      new StreamableHTTPClientTransport(new URL(server.url), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      }),
    );
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: args });
      const text = (result.content as { text: string }[])[0]?.text ?? "";
      return { isError: result.isError === true, text };
    };
    const propose = (key: string, owner_confirm: boolean) =>
      call("propose_memory_change", {
        key,
        kind: "rule",
        owner_confirm,
        title: "提交样式",
        summary: "提交按钮固定在底部",
        body: "适用范围：提交类弹窗",
        load: "on_match",
        sources: [{ kind: "card_entry", ref: `${card_id}#1` }],
        reason: "所有者要求提炼",
        idempotency_key: `p-${key}`,
      });
    expect((await propose("ui/submit", true)).isError).toBe(false);
    expect((await propose("ui/loose", false)).isError).toBe(false);
    const draft = (key: string, n: number) =>
      call("post_comment", {
        card_id,
        body: "提炼草稿",
        distillation: {
          step: "draft",
          number: 1,
          kind: "rule",
          scope: "提交类弹窗",
          rule: "提交按钮固定在底部",
          positive_examples: ["组合单"],
          negative_examples: ["按钮随内容滚动"],
          source_cards: [],
          affected_pages: [],
          memory: [{ key, revision: 1 }],
        },
        idempotency_key: `d-${n}`,
      });
    const loose = await draft("ui/loose", 1);
    expect(loose.isError).toBe(true);
    expect(loose.text).toContain("需所有者确认");
    const ok = await draft("ui/submit", 2);
    expect(ok.isError).toBe(false);
    const card = store.uow.read((tx) => tx.cards.get(project_id, card_id));
    expect(card?.distillations?.[0]).toMatchObject({
      status: "awaiting_owner",
      draft: { memory: [{ key: "ui/submit", revision: 1 }] },
    });
    expect(getMemory(store, project_id, "ui/submit")?.entry.status).toBe(
      "pending",
    );
  } finally {
    await client.close();
    await server.close();
    store.close();
  }
});
