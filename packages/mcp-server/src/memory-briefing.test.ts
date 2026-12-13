import type {
  Assignment,
  AssignmentId,
  ToolName,
  WorkItem,
} from "@cardigan/domain";
import {
  editMemoryEntry,
  launchProjectMemory,
  listCapabilityGuides,
  memoryToolHost,
  migrateProjectCapabilityGuides,
  projectCapabilityNote,
  projectCapabilityTopics,
  readMemoryBriefing,
  Store,
  setCapabilityGuide,
} from "@cardigan/store";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { expect, test } from "vitest";
import { startMcpServer } from "./server.js";
import {
  acceptingVerifierFor,
  card_id,
  project_id,
  seedProject,
  workItems,
} from "./test-support.js";
import { MEMORY_BRIEFING_NOTICE } from "./tools/get-updates.js";

/**
 * C-881: get_updates carries the project memory a caller's work item hits
 * (once), and changes to entries its session has seen; get_capability_guide
 * reads migrated project-level notes from memory with the same text.
 */

const NOW = "2026-12-04T00:00:00.000Z";
const LATER = "2026-12-04T01:00:00.000Z";
const TOOLS: ToolName[] = [
  "whoami",
  "get_updates",
  "ack_events",
  "get_capability_guide",
  "list_memory",
  "get_memory",
];
const owner = { kind: "owner" } as const;

async function fixture() {
  const store = Store.open({ dbPath: ":memory:" });
  store.createProject({ id: project_id });
  const { assignment } = seedProject(store, { allowed_tools: TOOLS });
  store.uow.run((tx) => {
    // A-1 works on a release-builds item; A-2 on an unrelated one; A-3 is a
    // reviewer on the release item.
    tx.work_items.put(project_id, {
      ...workItems,
      assignment_id: assignment.id,
      requirements: { capabilities: ["release-builds>=1"] },
    } as WorkItem);
    tx.work_items.put(project_id, {
      ...workItems,
      id: "W-2" as never,
      assignment_id: "A-2" as AssignmentId,
    } as WorkItem);
    tx.assignments.put(project_id, {
      ...assignment,
      id: "A-2" as AssignmentId,
      work_item_id: "W-2",
    } as unknown as Assignment);
    tx.work_items.put(project_id, {
      ...workItems,
      id: "W-3" as never,
      kind: "verify",
      role_id: "reviewer",
      status: "todo",
      max_review_rounds: 3,
      target_work_item_id: workItems.id,
      requirements: { capabilities: ["release-builds"] },
      assignment_id: "A-3" as AssignmentId,
    } as unknown as WorkItem);
    tx.assignments.put(project_id, {
      ...assignment,
      id: "A-3" as AssignmentId,
      work_item_id: "W-3",
      role_id: "reviewer",
    } as unknown as Assignment);
    tx.roles.put(project_id, {
      role_id: "reviewer",
      role_version: 1,
      allowed_tools: TOOLS,
      capabilities: ["verify"],
    });
  });
  const token = (assignment_id: string) =>
    store.issueToken({
      project_id,
      assignment_id: assignment_id as AssignmentId,
      role: { role_version: 1, allowed_tools: [...TOOLS] },
    }).token;
  const server = await startMcpServer({
    store,
    deliveryVerifier: acceptingVerifierFor,
    port: 0,
    acknowledgeRuns: false,
    log: () => {},
    capabilityGuides: (project) => listCapabilityGuides(store, project),
    projectCapabilityNote: (project, topic, entries) =>
      projectCapabilityNote(store, project, topic, entries),
    projectCapabilityTopics: (project, entries) =>
      projectCapabilityTopics(store, project, entries),
    memory: memoryToolHost(store),
    memoryBriefing: (project, input) =>
      readMemoryBriefing(store, project, input),
  });
  const clients: Client[] = [];
  const connect = async (assignment_id: string) => {
    const c = new Client({ name: "memory-briefing-test", version: "1" });
    clients.push(c);
    await c.connect(
      new StreamableHTTPClientTransport(new URL(server.url), {
        requestInit: {
          headers: { Authorization: `Bearer ${token(assignment_id)}` },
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
    return JSON.parse(content[0]?.text ?? "null") as Record<string, unknown>;
  };
  return {
    store,
    connect,
    call,
    close: async () => {
      await Promise.all(clients.map((c) => c.close()));
      await server.close();
      store.close();
    },
  };
}

const version = {
  key: "release/version",
  kind: "rule",
  title: "版本号",
  summary: "versionName 取 0.4.x 最后发过的号 +1",
  body: "q(337)",
  load: "on_match",
  applies_to: { capabilities: ["release-builds"], roles: ["coder"] },
};
const uiStyle = {
  key: "art/overall",
  kind: "rule",
  title: "整体美术风格",
  summary: "低饱和水彩",
  body: "",
  load: "on_match",
  applies_to: { tags: ["ui", "design"] },
};
const palette = {
  key: "art/palette",
  kind: "rule",
  title: "色板",
  summary: "主色 #6B8E5A",
  body: "",
  load: "pinned",
  applies_to: { roles: ["coder"] },
};

test("C-881 get_updates: a work item gets the on_match summaries it hits, once; unrelated roles and items get none", async () => {
  const f = await fixture();
  try {
    for (const input of [version, uiStyle])
      editMemoryEntry(f.store, project_id, owner, input, NOW);
    const a1 = await f.connect("A-1");
    const first = await f.call(a1, "get_updates", { card_id });
    expect(first.memory).toEqual({
      notice: MEMORY_BRIEFING_NOTICE,
      matched: [
        {
          key: "release/version",
          revision: 1,
          title: "版本号",
          summary: "versionName 取 0.4.x 最后发过的号 +1",
        },
      ],
    });
    // Told once, on whichever stream the next read uses.
    expect((await f.call(a1, "get_updates", {})).memory).toBeUndefined();
    expect(
      (await f.call(a1, "get_updates", { card_id })).memory,
    ).toBeUndefined();

    // Same project, unrelated work item: nothing.
    const a2 = await f.connect("A-2");
    expect(
      (await f.call(a2, "get_updates", { card_id })).memory,
    ).toBeUndefined();
    // Same work item capability, role not admitted: nothing.
    const a3 = await f.connect("A-3");
    expect(
      (await f.call(a3, "get_updates", { card_id })).memory,
    ).toBeUndefined();
  } finally {
    await f.close();
  }
});

test("C-881 get_updates: a pinned entry changed during the session gives the change line and new summary on the next read", async () => {
  const f = await fixture();
  try {
    editMemoryEntry(f.store, project_id, owner, palette, NOW);
    // The launch injected r1.
    expect(
      launchProjectMemory(f.store, project_id, "A-2", "coder", NOW)?.pinned
        .selected,
    ).toMatchObject([
      { key: "art/palette", revision: 1, summary: "主色 #6B8E5A" },
    ]);
    const a2 = await f.connect("A-2");
    expect(
      (await f.call(a2, "get_updates", { card_id })).memory,
    ).toBeUndefined();
    editMemoryEntry(
      f.store,
      project_id,
      owner,
      { key: "art/palette", summary: "主色改为 #5A7E4A" },
      LATER,
    );
    const next = await f.call(a2, "get_updates", { card_id });
    expect(next.memory).toEqual({
      notice: MEMORY_BRIEFING_NOTICE,
      updated: [
        {
          key: "art/palette",
          revision: 2,
          title: "色板",
          summary: "主色改为 #5A7E4A",
          from_revision: 1,
          line: "记忆已更新：art/palette r1 → r2",
        },
      ],
    });
    expect(
      (await f.call(a2, "get_updates", { card_id })).memory,
    ).toBeUndefined();
  } finally {
    await f.close();
  }
});

test("C-881 get_capability_guide: sensen project notes read the same text before and after migration", async () => {
  const f = await fixture();
  try {
    const human = {
      kind: "human" as const,
      project_id,
      member_id: "M-1",
      project_role: "owner" as const,
      via: "cli" as const,
    } as const;
    const signing =
      "受管签名：签名文件在 $CARDIGAN_SIGNING_DIR/sensen.jks。\n\n用 request_signature 送签，不要自己签。";
    const builds =
      "出包脚本 scripts/release.sh；产物命名 sensen/dynamicfarm/test/<version>-<sha12>/app.apk。";
    setCapabilityGuide(
      f.store,
      human,
      project_id,
      { scope: "project", key: "managed-signing" },
      signing,
      NOW,
    );
    setCapabilityGuide(
      f.store,
      human,
      project_id,
      { scope: "project", key: "release-builds" },
      builds,
      NOW,
    );
    const a1 = await f.connect("A-1");
    const read = async () => ({
      signing: await f.call(a1, "get_capability_guide", {
        topic: "managed-signing",
      }),
      builds: await f.call(a1, "get_capability_guide", {
        topic: "release-builds",
      }),
      index: await f.call(a1, "get_capability_guide", {}),
    });
    const before = await read();
    expect(before.signing.usage_note).toBe(signing);
    migrateProjectCapabilityGuides(f.store, project_id, NOW);
    const after = await read();
    expect(after).toEqual(before);
    migrateProjectCapabilityGuides(f.store, project_id, LATER);
    expect(await read()).toEqual(before);
    // The migrated release-builds note now reaches the release work item.
    const updates = await f.call(a1, "get_updates", { card_id });
    expect(
      (updates.memory as { matched: { key: string; summary: string }[] })
        .matched,
    ).toEqual([
      {
        key: "capability/release-builds",
        revision: 1,
        title: "release-builds",
        summary: builds,
      },
    ]);
  } finally {
    await f.close();
  }
});
