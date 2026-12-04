import {
  type Assignment,
  type AssignmentId,
  MEMORY_AGENT_TOOLS,
  STANDING_ROLE_TOOLS,
  standingTools,
  type ToolName,
} from "@cardigan/domain";
import {
  editMemoryEntry,
  getMemory,
  memoryToolHost,
  readMemoryBriefing,
  retireMemoryEntry,
  Store,
} from "@cardigan/store";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { expect, test } from "vitest";
import { startMcpServer } from "./server.js";
import {
  acceptingVerifierFor,
  project_id,
  seedProject,
} from "./test-support.js";

/**
 * C-883: the memory tools over the real MCP endpoint with layers. An
 * employee writes notes directly and reads them from another Assignment;
 * reads reach the caller's own role layer, the global layer and the caller's
 * notes only; PM Office takes a note down and hears about conflicts in
 * get_updates.
 */

const NOW = "2026-12-04T00:00:00.000Z";
const TOOLS: ToolName[] = ["whoami", "get_updates", ...MEMORY_AGENT_TOOLS];
const owner = { kind: "owner" } as const;

async function fixture() {
  const store = Store.open({ dbPath: ":memory:" });
  store.createProject({ id: project_id });
  const { assignment } = seedProject(store, { allowed_tools: TOOLS });
  const as = (id: string, extra: Record<string, unknown>) =>
    ({
      ...assignment,
      id: id as AssignmentId,
      ...extra,
    }) as unknown as Assignment;
  store.uow.run((tx) => {
    // A-4 and A-5 belong to employee E-1; A-6 to E-2; A-7 has none.
    tx.assignments.put(project_id, as("A-4", { employee_id: "E-1" }));
    tx.assignments.put(project_id, as("A-5", { employee_id: "E-1" }));
    tx.assignments.put(project_id, as("A-6", { employee_id: "E-2" }));
    tx.assignments.put(project_id, as("A-7", {}));
    tx.assignments.put(
      project_id,
      as("A-90", {
        scope: "standing",
        work_item_id: undefined,
        role_id: "pm",
        standing_mode: "office",
        employee_id: "E-5",
      }),
    );
    tx.roles.put(project_id, {
      role_id: "pm",
      role_version: 1,
      allowed_tools: [...STANDING_ROLE_TOOLS],
      capabilities: ["verify"],
    });
  });
  const token = (id: string, tools: readonly ToolName[] = TOOLS) =>
    store.issueToken({
      project_id,
      assignment_id: id as AssignmentId,
      role: { role_version: 1, allowed_tools: [...tools] },
    }).token;
  const server = await startMcpServer({
    store,
    deliveryVerifier: acceptingVerifierFor,
    port: 0,
    memory: memoryToolHost(store),
    memoryClock: () => NOW,
    memoryBriefing: (project, input) =>
      readMemoryBriefing(store, project, input),
    acknowledgeRuns: false,
    log: () => {},
  });
  const clients: Client[] = [];
  const connect = async (id: string, tools?: readonly ToolName[]) => {
    const c = new Client({ name: "memory-layers-test", version: "1" });
    clients.push(c);
    await c.connect(
      new StreamableHTTPClientTransport(new URL(server.url), {
        requestInit: {
          headers: { Authorization: `Bearer ${token(id, tools)}` },
        },
      }),
    );
    return c;
  };
  const call = async (
    c: Client,
    name: string,
    args: Record<string, unknown>,
  ) => {
    const result = await c.callTool({ name, arguments: args });
    const content = result.content as { type: string; text: string }[];
    const text = content[0]?.text ?? "null";
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(text) as Record<string, unknown>;
    } catch {
      body = { text };
    }
    return { isError: result.isError === true, body, text };
  };
  return {
    store,
    first: "A-4",
    connect,
    call,
    close: async () => {
      await Promise.all(clients.map((c) => c.close()));
      await server.close();
      store.close();
    },
  };
}

const note = {
  layer: "employee",
  key: "my/build",
  title: "本地构建",
  summary: "先 pnpm install 再 tsc -b",
  body: "",
  load: "pinned",
};

test("C-883 an employee's note is written at once and read from another Assignment of the employee", async () => {
  const f = await fixture();
  try {
    const mine = await f.connect(f.first);
    const written = await f.call(mine, "propose_memory_change", {
      ...note,
      idempotency_key: "n1",
    });
    expect(written.isError).toBe(false);
    expect(written.body).toMatchObject({
      key: "my/build",
      layer: "employee",
      entry_status: "active",
      status: "confirmed",
      review_stage: null,
    });
    // Same key and parameters replay; nothing new is written.
    expect(
      (
        await f.call(mine, "propose_memory_change", {
          ...note,
          idempotency_key: "n1",
        })
      ).body,
    ).toEqual(written.body);

    const later = await f.connect("A-5");
    expect(
      (await f.call(later, "get_memory", { key: "my/build" })).body,
    ).toMatchObject({
      key: "my/build",
      layer: "employee",
      revision: { summary: "先 pnpm install 再 tsc -b" },
    });
    expect(
      (await f.call(later, "list_memory", { layer: "employee" })).body,
    ).toMatchObject({ layer: "employee", count: 1 });
    // The project list is unchanged; E-2 and an Assignment without an
    // employee do not see the note.
    expect((await f.call(later, "list_memory", {})).body).toMatchObject({
      count: 0,
    });
    const other = await f.connect("A-6");
    expect(
      (await f.call(other, "get_memory", { key: "my/build" })).isError,
    ).toBe(true);
    const nobody = await f.connect("A-7");
    const refused = await f.call(nobody, "list_memory", { layer: "employee" });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("没有员工身份");
    expect(
      (
        await f.call(nobody, "propose_memory_change", {
          ...note,
          idempotency_key: "n2",
        })
      ).text,
    ).toContain("没有员工身份");
  } finally {
    await f.close();
  }
});

test("C-883 notes are reference only; project proposals still need sources and reason", async () => {
  const f = await fixture();
  try {
    const mine = await f.connect(f.first);
    expect(
      (
        await f.call(mine, "propose_memory_change", {
          ...note,
          kind: "rule",
          idempotency_key: "n3",
        })
      ).text,
    ).toContain("员工笔记只能是参考类");
    const project = await f.call(mine, "propose_memory_change", {
      key: "x",
      kind: "rule",
      title: "t",
      summary: "s",
      body: "",
      idempotency_key: "p1",
    });
    expect(project.isError).toBe(true);
    expect(project.text).toContain("来源");
    expect(
      (
        await f.call(mine, "propose_memory_change", {
          ...note,
          layer: "project",
          employee_id: "E-1",
          sources: [{ kind: "quote", ref: "x" }],
          reason: "r",
          idempotency_key: "p2",
        })
      ).text,
    ).toContain("employee_id 只用于 layer=employee");
  } finally {
    await f.close();
  }
});

test("C-883 reads reach the caller's role layer, global and own notes, in load order", async () => {
  const f = await fixture();
  try {
    const at = NOW;
    editMemoryEntry(
      f.store,
      project_id,
      owner,
      {
        key: "shared",
        kind: "rule",
        title: "项目",
        summary: "项目口径",
        body: "",
      },
      at,
    );
    for (const [scope, scope_ref, summary] of [
      ["role", "coder", "角色口径"],
      ["role", "reviewer", "别的角色"],
      ["global", "", "全局口径"],
    ] as const) {
      editMemoryEntry(
        f.store,
        project_id,
        owner,
        { key: "shared", kind: "rule", title: scope, summary, body: "" },
        at,
        { space: { scope, scope_ref } },
      );
      editMemoryEntry(
        f.store,
        project_id,
        owner,
        {
          key: `${scope}/${scope_ref || "all"}`,
          kind: "reference",
          title: scope,
          summary: `${summary} 关键字`,
          body: "",
        },
        at,
        { space: { scope, scope_ref } },
      );
    }
    // A project reference does not set aside the role's rule, a retired
    // project entry does not hide the global one.
    editMemoryEntry(
      f.store,
      project_id,
      owner,
      {
        key: "kept",
        kind: "reference",
        title: "项目",
        summary: "项目参考",
        body: "",
      },
      at,
    );
    editMemoryEntry(
      f.store,
      project_id,
      owner,
      {
        key: "kept",
        kind: "rule",
        title: "角色",
        summary: "角色规则",
        body: "",
      },
      at,
      { space: { scope: "role", scope_ref: "coder" } },
    );
    editMemoryEntry(
      f.store,
      project_id,
      owner,
      { key: "gone", kind: "rule", title: "项目", summary: "已作废", body: "" },
      at,
    );
    retireMemoryEntry(f.store, project_id, owner, "gone", true, "不用了", at);
    editMemoryEntry(
      f.store,
      project_id,
      owner,
      {
        key: "gone",
        kind: "rule",
        title: "全局",
        summary: "全局仍有效",
        body: "",
      },
      at,
      { space: { scope: "global", scope_ref: "" } },
    );
    const c = await f.connect(f.first);
    expect((await f.call(c, "get_memory", { key: "kept" })).body).toMatchObject(
      { layer: "role", revision: { summary: "角色规则" } },
    );
    expect((await f.call(c, "get_memory", { key: "gone" })).body).toMatchObject(
      { layer: "global", revision: { summary: "全局仍有效" } },
    );
    // Without layer get_memory resolves as loading does: project first.
    expect(
      (await f.call(c, "get_memory", { key: "shared" })).body,
    ).toMatchObject({ revision: { summary: "项目口径" } });
    expect(
      (await f.call(c, "get_memory", { key: "shared", layer: "role" })).body,
    ).toMatchObject({ layer: "role", revision: { summary: "角色口径" } });
    expect(
      (await f.call(c, "get_memory", { key: "role/reviewer" })).isError,
    ).toBe(true);
    const hits = (await f.call(c, "search_memory", { query: "关键字" }))
      .body as { hits: { key: string; layer?: string }[] };
    expect(hits.hits.map((h) => `${h.layer}:${h.key}`)).toEqual([
      "role:role/coder",
      "global:global/all",
    ]);
    expect(
      (await f.call(c, "list_memory", { layer: "global" })).body,
    ).toMatchObject({ layer: "global", count: 3 });
    // Nobody but the owner writes role or global memory.
    const zod = await f.call(c, "propose_memory_change", {
      key: "shared",
      layer: "global",
      summary: "改",
      sources: [{ kind: "quote", ref: "x" }],
      reason: "r",
      idempotency_key: "g1",
    });
    expect(zod.isError).toBe(true);
  } finally {
    await f.close();
  }
});

test("C-883 PM Office takes down a note and hears about the conflict once", async () => {
  const f = await fixture();
  try {
    editMemoryEntry(
      f.store,
      project_id,
      owner,
      {
        key: "release/version",
        kind: "rule",
        title: "版本",
        summary: "项目口径",
        body: "",
        load: "pinned",
      },
      NOW,
    );
    const mine = await f.connect(f.first);
    await f.call(mine, "propose_memory_change", {
      ...note,
      key: "release/version",
      idempotency_key: "n4",
    });
    const office = await f.connect(
      "A-90",
      standingTools(STANDING_ROLE_TOOLS, "office"),
    );
    const first = (await f.call(office, "get_updates", {})).body as {
      memory?: { conflicts?: { line: string }[] };
    };
    expect(first.memory?.conflicts?.map((c) => c.line)).toEqual([
      "层级冲突：E-1 的员工笔记 release/version 与项目层已确认的规则同键，笔记不加载，请核对后撤下或改键",
    ]);
    const second = (await f.call(office, "get_updates", {})).body as {
      memory?: { conflicts?: unknown };
    };
    expect(second.memory?.conflicts).toBeUndefined();
    // The employee's own session does not get the conflict line.
    const own = (await f.call(mine, "get_updates", {})).body as {
      memory?: { conflicts?: unknown };
    };
    expect(own.memory?.conflicts).toBeUndefined();

    // Another employee cannot take the note down; PM Office can.
    const other = await f.connect("A-6");
    expect(
      (
        await f.call(other, "propose_memory_change", {
          layer: "employee",
          employee_id: "E-1",
          key: "release/version",
          change: "retire",
          reason: "x",
          idempotency_key: "r1",
        })
      ).text,
    ).toContain("只能写自己的员工笔记");
    expect(
      (
        await f.call(office, "propose_memory_change", {
          layer: "employee",
          employee_id: "E-1",
          key: "release/version",
          idempotency_key: "r2",
        })
      ).text,
    ).toContain("change=retire 和 reason");
    const revoked = await f.call(office, "propose_memory_change", {
      layer: "employee",
      employee_id: "E-1",
      key: "release/version",
      change: "retire",
      reason: "与出包规则同键",
      idempotency_key: "r3",
    });
    expect(revoked.body).toMatchObject({
      layer: "employee",
      entry_status: "retired",
    });
    expect(
      getMemory(f.store, project_id, "release/version", {
        scope: "employee",
        scope_ref: "E-1",
      })?.entry.retired_reason,
    ).toBe("与出包规则同键");
  } finally {
    await f.close();
  }
});
