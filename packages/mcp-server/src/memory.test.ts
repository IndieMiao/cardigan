import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Assignment,
  type AssignmentId,
  type Attachment,
  MEMORY_AGENT_TOOLS,
  memoryRepoTargets,
  memorySourceDrift,
  STANDING_ROLE_TOOLS,
  standingTools,
  type ToolName,
} from "@cardigan/domain";
import {
  addMemoryAsset,
  editMemoryEntry,
  getMemory,
  listMemory,
  listMemoryEvents,
  memoryToolHost,
  Store,
  writeMemorySourceDrift,
} from "@cardigan/store";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeEach, expect, test } from "vitest";
import { fileAttachmentStore, sha256 } from "./attachments.js";
import { downloadAttachment } from "./download-attachment.js";
import { startMcpServer } from "./server.js";
import {
  acceptingVerifierFor,
  card_id,
  project_id,
  seedProject,
} from "./test-support.js";
import { MEMORY_NOTICE } from "./tools/memory.js";

/**
 * C-880: the five memory tools over the real MCP endpoint, the PM Office
 * fence on review_memory_proposal, owner_confirm forwarding, and reference
 * images through the attachment download channel.
 */

const NOW = "2026-12-04T00:00:00.000Z";
const AGENT_TOOLS: ToolName[] = [
  "whoami",
  "read_attachment",
  ...MEMORY_AGENT_TOOLS,
];
const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
const PNG2 = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 9, 9]);

let dataDir: string;
beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "cardigan-memory-"));
});
afterEach(async () => {
  await rm(dataDir, { recursive: true, force: true });
});

async function fixture() {
  const store = Store.open({ dbPath: ":memory:" });
  store.createProject({ id: project_id });
  const { assignment, timeline } = seedProject(store, {
    allowed_tools: AGENT_TOOLS,
  });
  const standing = (id: string, mode: "office" | "ops") =>
    ({
      ...assignment,
      id: id as AssignmentId,
      scope: "standing",
      work_item_id: undefined,
      role_id: "pm",
      standing_mode: mode,
    }) as unknown as Assignment;
  store.uow.run((tx) => {
    tx.assignments.put(project_id, standing("A-90", "office"));
    tx.assignments.put(project_id, standing("A-91", "ops"));
    tx.roles.put(project_id, {
      role_id: "pm",
      role_version: 1,
      allowed_tools: [...STANDING_ROLE_TOOLS],
      capabilities: ["verify"],
    });
  });
  const token = (assignment_id: string, allowed_tools: readonly ToolName[]) =>
    store.issueToken({
      project_id,
      assignment_id: assignment_id as AssignmentId,
      role: { role_version: 1, allowed_tools: [...allowed_tools] },
    }).token;
  const attachments = fileAttachmentStore(dataDir);
  const server = await startMcpServer({
    store,
    deliveryVerifier: acceptingVerifierFor,
    port: 0,
    memory: memoryToolHost(store),
    memoryClock: () => NOW,
    attachmentStore: attachments,
    dataDir,
    acknowledgeRuns: false,
    log: () => {},
  });
  const clients: Client[] = [];
  const connect = async (secret: string) => {
    const c = new Client({ name: "memory-test", version: "1" });
    clients.push(c);
    await c.connect(
      new StreamableHTTPClientTransport(new URL(server.url), {
        requestInit: { headers: { Authorization: `Bearer ${secret}` } },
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
    server,
    attachments,
    timeline,
    agent: token(assignment.id, AGENT_TOOLS),
    office: token("A-90", standingTools(STANDING_ROLE_TOOLS, "office")),
    ops: token("A-91", standingTools(STANDING_ROLE_TOOLS, "ops")),
    connect,
    call,
    close: async () => {
      await Promise.all(clients.map((c) => c.close()));
      await server.close();
      store.close();
    },
  };
}

const style = {
  key: "art.style",
  kind: "rule",
  title: "整体美术风格",
  summary: "低饱和水彩",
  body: "人物线条细。",
  load: "pinned",
};
const sources = [{ kind: "card_entry", ref: "C-12#3" }];

test("C-880 everyone reads and proposes; only PM Office reviews", async () => {
  const f = await fixture();
  try {
    editMemoryEntry(f.store, project_id, { kind: "owner" }, style, NOW);
    const agent = await f.connect(f.agent);
    const names = (await agent.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining([...MEMORY_AGENT_TOOLS]));
    expect(names).not.toContain("review_memory_proposal");

    const listed = await f.call(agent, "list_memory", {});
    expect(listed.body).toMatchObject({
      count: 1,
      entries: [
        {
          key: "art.style",
          kind: "rule",
          revision: "r1",
          summary: "低饱和水彩",
          load: "pinned",
        },
      ],
      notice: MEMORY_NOTICE,
    });
    expect(
      (await f.call(agent, "search_memory", { query: "水彩" })).body,
    ).toMatchObject({ hits: [{ key: "art.style", revision: "r1" }] });
    expect(
      (await f.call(agent, "get_memory", { key: "art.style" })).body,
    ).toMatchObject({
      key: "art.style",
      current_revision: "r1",
      revision: { revision: 1, body: "人物线条细。", status: "confirmed" },
      proposals: [],
    });

    // A proposal must carry sources and a reason.
    const noSources = await f.call(agent, "propose_memory_change", {
      key: "art.style",
      summary: "高饱和",
      reason: "r",
      idempotency_key: "p0",
    });
    expect(noSources.isError).toBe(true);
    const emptySources = await f.call(agent, "propose_memory_change", {
      key: "art.style",
      summary: "高饱和",
      sources: [],
      reason: "r",
      idempotency_key: "p0b",
    });
    expect(emptySources.isError).toBe(true);

    const proposal = {
      key: "art.style",
      summary: "高饱和",
      sources,
      reason: "所有者新口径",
      idempotency_key: "p1",
    };
    const proposed = await f.call(agent, "propose_memory_change", proposal);
    expect(proposed.body).toMatchObject({
      revision_id: "MR-2",
      revision: 2,
      status: "proposed",
      review_stage: "pm",
    });
    // Replay returns the same result without a second revision.
    expect(
      (await f.call(agent, "propose_memory_change", proposal)).body,
    ).toEqual(proposed.body);
    const conflict = await f.call(agent, "propose_memory_change", {
      ...proposal,
      summary: "别的",
    });
    expect(conflict.isError).toBe(true);
    expect(conflict.text).toContain("idempotency_conflict");

    // The tool is neither listed nor callable for a non-PM Agent.
    const refused = await f.call(agent, "review_memory_proposal", {
      revision_id: "MR-2",
      verdict: "accept",
      idempotency_key: "r1",
    });
    expect(refused.isError).toBe(true);
    // PM Ops does not hold it either.
    const ops = await f.connect(f.ops);
    expect((await ops.listTools()).tools.map((t) => t.name)).not.toContain(
      "review_memory_proposal",
    );
    expect(
      (
        await f.call(ops, "review_memory_proposal", {
          revision_id: "MR-2",
          verdict: "accept",
          idempotency_key: "r1",
        })
      ).isError,
    ).toBe(true);
    expect(getMemory(f.store, project_id, "art.style")?.current?.summary).toBe(
      "低饱和水彩",
    );

    const office = await f.connect(f.office);
    expect((await office.listTools()).tools.map((t) => t.name)).toContain(
      "review_memory_proposal",
    );
    const approved = await f.call(office, "review_memory_proposal", {
      revision_id: "MR-2",
      verdict: "accept",
      note: "符合口径",
      idempotency_key: "r1",
    });
    expect(approved.body).toMatchObject({
      status: "confirmed",
      current_revision_id: "MR-2",
    });
    expect(
      (await f.call(agent, "get_memory", { key: "art.style", history: true }))
        .body,
    ).toMatchObject({
      current_revision: "r2",
      revision: { summary: "高饱和" },
      history: [
        { revision: 2, status: "confirmed" },
        { revision: 1, status: "superseded" },
      ],
    });
    expect(listMemoryEvents(f.store, project_id).map((e) => e.type)).toEqual([
      "memory_edited",
      "memory_change_proposed",
      "memory_proposal_reviewed",
    ]);
  } finally {
    await f.close();
  }
});

test("C-880 owner_confirm: PM approval only forwards; get_memory keeps the old revision", async () => {
  const f = await fixture();
  try {
    editMemoryEntry(
      f.store,
      project_id,
      { kind: "owner" },
      { ...style, owner_confirm: true },
      NOW,
    );
    const agent = await f.connect(f.agent);
    const office = await f.connect(f.office);
    await f.call(agent, "propose_memory_change", {
      key: "art.style",
      summary: "赛璐璐",
      sources,
      reason: "试试",
      idempotency_key: "p1",
    });
    const forwarded = await f.call(office, "review_memory_proposal", {
      revision_id: "MR-2",
      verdict: "accept",
      owner_summary: ["美术风格改成赛璐璐", "影响：所有立绘", "风险：无"],
      idempotency_key: "r1",
    });
    expect(forwarded.body).toMatchObject({
      status: "proposed",
      review_stage: "owner",
      current_revision_id: "MR-1",
      owner_summary: ["美术风格改成赛璐璐", "影响：所有立绘", "风险：无"],
    });
    expect(
      (await f.call(agent, "get_memory", { key: "art.style" })).body,
    ).toMatchObject({
      current_revision: "r1",
      revision: { summary: "低饱和水彩" },
      proposals: [{ revision_id: "MR-2", review_stage: "owner" }],
    });
  } finally {
    await f.close();
  }
});

test("C-882 get_memory counts a read; a missing key or revision counts nothing", async () => {
  const f = await fixture();
  try {
    editMemoryEntry(f.store, project_id, { kind: "owner" }, style, NOW);
    const agent = await f.connect(f.agent);
    await f.call(agent, "get_memory", { key: "art.style" });
    await f.call(agent, "get_memory", { key: "art.style", history: true });
    expect(
      (await f.call(agent, "get_memory", { key: "art.style", revision: 9 }))
        .isError,
    ).toBe(true);
    expect((await f.call(agent, "get_memory", { key: "nope" })).isError).toBe(
      true,
    );
    expect(getMemory(f.store, project_id, "art.style")?.usage).toEqual({
      gets: 2,
      injections: 0,
      last_get_at: NOW,
      last_injected_at: null,
    });
  } finally {
    await f.close();
  }
});

test("C-884 get_memory shows cited repository files that changed", async () => {
  const f = await fixture();
  try {
    const ref = "repo:docs/design/README.md@c2f8e07d";
    editMemoryEntry(
      f.store,
      project_id,
      { kind: "owner" },
      { ...style, sources: [{ kind: "repo", ref }] },
      NOW,
    );
    const agent = await f.connect(f.agent);
    expect(
      (await f.call(agent, "get_memory", { key: "art.style" })).body,
    ).not.toHaveProperty("source_drift");
    const entry = getMemory(f.store, project_id, "art.style");
    const [target] = memoryRepoTargets(listMemory(f.store, project_id));
    if (!entry || !target) throw new Error("no entry");
    f.store.uow.run(() =>
      writeMemorySourceDrift(
        f.store,
        project_id,
        [{ revision_id: target.revision_id, source_ref: ref }],
        [
          {
            revision_id: target.revision_id,
            source_ref: ref,
            drift: memorySourceDrift(
              target,
              { status: "checked", commits: ["1".repeat(40)] },
              { branch: "main", sha: "a".repeat(40) },
              NOW,
            ),
          },
        ],
        NOW,
      ),
    );
    expect(
      (await f.call(agent, "get_memory", { key: "art.style" })).body
        .source_drift,
    ).toEqual([
      {
        source: ref,
        reason: "changed",
        text: "docs/design/README.md 在 main 上有 1 个新提交（最新 111111111111，引用 @c2f8e07d）",
        latest_commit: "1".repeat(40),
        detected_at: NOW,
      },
    ]);
  } finally {
    await f.close();
  }
});

test("C-880 reference images: proposals copy card images; Agents download by asset_id; old revisions keep old images", async () => {
  const f = await fixture();
  try {
    editMemoryEntry(f.store, project_id, { kind: "owner" }, style, NOW);
    // The owner uploads v1 and lists it.
    await f.attachments.put(sha256(PNG), PNG);
    const v1 = addMemoryAsset(
      f.store,
      project_id,
      { kind: "owner" },
      "art.style",
      {
        sha256: sha256(PNG),
        size: PNG.length,
        mime: "image/png",
        filename: "v1.png",
      },
      NOW,
    );
    editMemoryEntry(
      f.store,
      project_id,
      { kind: "owner" },
      { key: "art.style", assets: [v1.id] },
      NOW,
    );
    // An Agent replaces it with an image it uploaded to its card.
    await f.attachments.put(sha256(PNG2), PNG2);
    const attachment: Attachment = {
      id: "F-77" as Attachment["id"],
      kind: "evidence",
      card_id,
      sha256: sha256(PNG2),
      size: PNG2.length,
      mime: "image/png",
      original_filename: "v2.png",
      uploaded_by: "human",
      storage_path: `attachments/${sha256(PNG2)}`,
      attach_to: {
        kind: "timeline_entry",
        id: (f.timeline[0] as (typeof f.timeline)[number]).id,
      },
    };
    f.store.uow.run((tx) => tx.attachments.put(project_id, attachment));
    const agent = await f.connect(f.agent);
    const office = await f.connect(f.office);
    const proposed = await f.call(agent, "propose_memory_change", {
      key: "art.style",
      assets: [],
      attachment_ids: [
        { attachment_id: "F-77", caption: "新地块边缘", polarity: "positive" },
      ],
      sources: [{ kind: "card_entry", ref: "C-1#1" }],
      reason: "换参考图",
      idempotency_key: "p-img",
    });
    expect(proposed.isError).toBe(false);
    await f.call(office, "review_memory_proposal", {
      revision_id: String(proposed.body.revision_id),
      verdict: "accept",
      idempotency_key: "r-img",
    });
    const current = (await f.call(agent, "get_memory", { key: "art.style" }))
      .body as { revision: { assets: { asset_id: string; sha256: string }[] } };
    expect(current.revision.assets).toEqual([
      expect.objectContaining({
        asset_id: "MA-2",
        sha256: sha256(PNG2),
        caption: "新地块边缘",
        polarity: "positive",
      }),
    ]);
    const old = (
      await f.call(agent, "get_memory", { key: "art.style", revision: 2 })
    ).body as { revision: { assets: { asset_id: string }[] } };
    expect(old.revision.assets.map((a) => a.asset_id)).toEqual(["MA-1"]);

    // Both download through the attachment helper by asset_id.
    const fileNew = join(dataDir, "new.png");
    await expect(
      downloadAttachment(f.server.url, "MA-2", fileNew, f.agent),
    ).resolves.toMatchObject({ attachment_id: "MA-2", size: PNG2.length });
    expect(await readFile(fileNew)).toEqual(PNG2);
    const fileOld = join(dataDir, "old.png");
    await downloadAttachment(f.server.url, "MA-1", fileOld, f.agent);
    expect(await readFile(fileOld)).toEqual(PNG);

    // Unknown ids and tokens without get_memory are refused.
    await expect(
      downloadAttachment(f.server.url, "MA-99", join(dataDir, "x"), f.agent),
    ).rejects.toThrow();
    const noMemory = f.store.issueToken({
      project_id,
      assignment_id: "A-1" as AssignmentId,
      role: { role_version: 1, allowed_tools: ["whoami", "read_attachment"] },
    }).token;
    await expect(
      downloadAttachment(f.server.url, "MA-1", join(dataDir, "y"), noMemory),
    ).rejects.toThrow();

    // A non-image attachment cannot become a reference image.
    f.store.uow.run((tx) =>
      tx.attachments.put(project_id, {
        ...attachment,
        id: "F-78" as Attachment["id"],
        mime: "text/plain",
      }),
    );
    const text = await f.call(agent, "propose_memory_change", {
      key: "art.style",
      attachment_ids: ["F-78"],
      sources,
      reason: "x",
      idempotency_key: "p-txt",
    });
    expect(text.isError).toBe(true);
    expect(text.text).toContain("PNG");
  } finally {
    await f.close();
  }
});

test("C-880 plan.md: / keys, key_prefix, accept_with_edits and retire proposals over MCP", async () => {
  const f = await fixture();
  try {
    editMemoryEntry(
      f.store,
      project_id,
      { kind: "owner" },
      { ...style, key: "release/version" },
      NOW,
    );
    editMemoryEntry(
      f.store,
      project_id,
      { kind: "owner" },
      { ...style, key: "art/palette" },
      NOW,
    );
    const agent = await f.connect(f.agent);
    const office = await f.connect(f.office);
    expect(
      (await f.call(agent, "list_memory", { key_prefix: "release/" })).body,
    ).toMatchObject({ count: 1, entries: [{ key: "release/version" }] });

    const proposed = await f.call(agent, "propose_memory_change", {
      key: "release/version",
      summary: "versionName 0.4.x +1",
      sources: [{ kind: "decision", ref: "Q-337" }],
      reason: "所有者口径",
      idempotency_key: "p-v",
    });
    const edited = await f.call(office, "review_memory_proposal", {
      revision_id: String(proposed.body.revision_id),
      verdict: "accept_with_edits",
      edits: { summary: "versionName 取 0.4.x 最后发过的号 +1" },
      idempotency_key: "r-v",
    });
    expect(edited.body).toMatchObject({ status: "confirmed" });
    expect(
      (await f.call(agent, "get_memory", { key: "release/version" })).body,
    ).toMatchObject({
      revision: {
        summary: "versionName 取 0.4.x 最后发过的号 +1",
        edited_from: proposed.body.revision_id,
      },
    });

    const retire = await f.call(agent, "propose_memory_change", {
      key: "art/palette",
      change: "retire",
      sources: [{ kind: "card_entry", ref: "C-21#12" }],
      reason: "色板并入整体风格",
      idempotency_key: "p-r",
    });
    expect(retire.body).toMatchObject({ status: "proposed" });
    await f.call(office, "review_memory_proposal", {
      revision_id: String(retire.body.revision_id),
      verdict: "accept",
      idempotency_key: "r-r",
    });
    expect(
      (await f.call(agent, "get_memory", { key: "art/palette" })).body,
    ).toMatchObject({ status: "retired", retired_reason: "色板并入整体风格" });
    expect(
      (await f.call(agent, "list_memory", { status: "retired" })).body,
    ).toMatchObject({ entries: [{ key: "art/palette" }] });
  } finally {
    await f.close();
  }
});
