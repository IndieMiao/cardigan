import {
  type MemoryListItem,
  type MemoryPrincipal,
  memoryLoadItems,
  memoryWorkContext,
  mergeMemoryLists,
  selectMatchedMemory,
  selectPinnedMemory,
} from "@cardigan/domain";
import {
  getMemory,
  launchProjectMemory,
  listMemoryEvents,
  proposeMemory,
  readMemoryBriefing,
  reviewMemory,
  writeEmployeeNoteEntry,
} from "@cardigan/store";
import { expect, test } from "vitest";
import { m5Cross, TEST_PASSWORD } from "../../test-support/m5-cross.js";

/**
 * C-880: the Workbench memory API. Humans read; the owner writes and the
 * write takes effect at once, staling open proposals. Agent Tokens get 403.
 */
const agent: MemoryPrincipal = {
  kind: "agent",
  assignment_id: "A-2",
  role_id: "coder",
};
const pm: MemoryPrincipal = {
  kind: "pm_office",
  assignment_id: "A-1",
  role_id: "pm",
};
const sources = [{ kind: "card_entry", ref: "C-1#1" }];
const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 1, 2]);
const PNG2 = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 7, 7]);
const style = {
  kind: "rule",
  title: "整体美术风格",
  summary: "低饱和水彩",
  body: "第一行\n第二行",
  load: "pinned",
  applies_to: { roles: ["ui_ux_designer"] },
};

test("C-880 memory API: owner edits take effect, stale proposals, Agents refused", async () => {
  const f = await m5Cross();
  try {
    const project = f.project.project_id;
    const path = (suffix = "") => f.projectPath(`/memory${suffix}`);
    const bearer = { authorization: `Bearer ${f.token(f.primary.owner)}` };
    for (const [method, suffix] of [
      ["GET", ""],
      ["PUT", "/entries/art.style"],
      ["POST", "/proposals/MR-1/decision"],
    ] as const)
      expect(
        (
          await f.call(path(suffix), {
            method,
            headers: bearer,
            anonymous: true,
            ...(method === "GET" ? {} : { body: {} }),
          })
        ).status,
      ).toBe(403);
    expect((await f.call(path(), { anonymous: true })).status).toBe(401);

    await f.password(TEST_PASSWORD);
    await f.login();
    expect(
      (
        await f.call(path("/entries/art.style"), {
          method: "PUT",
          body: style,
          headers: bearer,
        })
      ).status,
    ).toBe(403);

    const created = await f.call(path("/entries/art.style"), {
      method: "PUT",
      body: style,
    });
    expect(created.status).toBe(200);
    expect(created.json).toMatchObject({
      entry: { key: "art.style", status: "active" },
      revision: { number: 1, status: "confirmed" },
    });
    expect((await f.call(path())).json).toMatchObject({
      entries: [{ entry: { key: "art.style" }, current: { number: 1 } }],
    });

    // An Agent proposal is pending; the owner's direct edit wins and stales it.
    proposeMemory(
      f.store(),
      project,
      agent,
      { key: "art.style", summary: "Agent 提议", sources, reason: "r" },
      new Date().toISOString(),
    );
    const edited = await f.call(path("/entries/art.style"), {
      method: "PUT",
      body: { body: "第一行\n改过的第二行\n第三行" },
    });
    expect(edited.status).toBe(200);
    const detail = (await f.call(path("/entries/art.style"))).json as {
      current: { number: number; body: string };
      revisions: { number: number; status: string }[];
    };
    expect(detail.current).toMatchObject({
      number: 3,
      body: "第一行\n改过的第二行\n第三行",
    });
    expect(detail.revisions.map((r) => [r.number, r.status])).toEqual([
      [3, "confirmed"],
      [2, "stale"],
      [1, "superseded"],
    ]);

    const diff = await f.call(path("/entries/art.style/diff?from=1&to=3"));
    expect(diff.json).toEqual({
      from: 1,
      to: 3,
      changed: ["body"],
      fields: {},
      body: [
        { op: "same", text: "第一行" },
        { op: "removed", text: "第二行" },
        { op: "added", text: "改过的第二行" },
        { op: "added", text: "第三行" },
      ],
    });

    // Rollback writes r4 copying r1; archive and restore.
    const rolled = await f.call(path("/entries/art.style/rollback"), {
      method: "POST",
      body: { target_revision_id: "MR-1" },
    });
    expect(rolled.json).toMatchObject({
      revision: { number: 4, body: "第一行\n第二行", rolled_back_from: "MR-1" },
    });
    expect(
      (
        await f.call(path("/entries/art.style/retire"), {
          method: "POST",
          body: { reason: "旧风格作废" },
        })
      ).status,
    ).toBe(200);
    expect((await f.call(path())).json).toMatchObject({ entries: [] });
    expect(
      ((await f.call(path("?status=retired"))).json as { entries: unknown[] })
        .entries,
    ).toHaveLength(1);
    expect(
      (
        await f.call(path("/entries/art.style/restore"), {
          method: "POST",
          body: {},
        })
      ).status,
    ).toBe(200);

    // Credential-like content and unknown fields are refused.
    const secret = await f.call(path("/entries/art.style"), {
      method: "PUT",
      body: { body: "password: hunter22" },
    });
    expect(secret.status).toBe(400);
    expect(secret.text).not.toContain("hunter22");
    expect(
      (
        await f.call(path("/entries/art.style"), {
          method: "PUT",
          body: { extra: 1 },
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await f.call(path("/entries/art.style"), {
          method: "DELETE",
          body: {},
        })
      ).status,
    ).toBe(405);
    expect(listMemoryEvents(f.store(), project).map((e) => e.type)).toEqual([
      "memory_edited",
      "memory_change_proposed",
      "memory_edited",
      "memory_rolled_back",
      "memory_retired",
      "memory_restored",
    ]);
  } finally {
    await f.close();
  }
});

test("C-880 owner confirmations: Needs You lists them until the owner decides", async () => {
  const f = await m5Cross();
  try {
    const project = f.project.project_id;
    const path = (suffix = "") => f.projectPath(`/memory${suffix}`);
    await f.password(TEST_PASSWORD);
    await f.login();
    await f.call(path("/entries/art.style"), { method: "PUT", body: style });
    await f.call(path("/entries/art.style/owner-confirm"), {
      method: "POST",
      body: { owner_confirm: true },
    });
    const at = new Date().toISOString();
    const proposal = proposeMemory(
      f.store(),
      project,
      agent,
      { key: "art.style", summary: "赛璐璐", sources, reason: "试试" },
      at,
    );
    const revision = proposal.revision?.id as string;
    reviewMemory(
      f.store(),
      project,
      pm,
      { revision_id: revision, verdict: "accept" },
      at,
    );
    // Still the old content until the owner confirms.
    expect(getMemory(f.store(), project, "art.style")?.current?.summary).toBe(
      "低饱和水彩",
    );
    const confirmations = await f.call(path("/confirmations"));
    expect(confirmations.json).toMatchObject({
      confirmations: [
        {
          revision_id: revision,
          key: "art.style",
          lines: [
            "修改记忆「整体美术风格」（art.style，r1 → r2）",
            "内容：赛璐璐",
            "理由：试试",
          ],
        },
      ],
    });
    const needs = await f.call(f.projectPath("/needs-you"));
    expect(needs.json).toMatchObject({
      memory_confirmations: [{ revision_id: revision }],
    });
    expect(
      (await f.call(f.projectPath("/needs-you/counts"))).json,
    ).toMatchObject({ memory_confirmations: 1 });
    const version = (await f.call(f.projectPath("/needs-you/version"))).json;

    const decided = await f.call(path(`/proposals/${revision}/decision`), {
      method: "POST",
      body: { verdict: "confirm" },
    });
    expect(decided.status).toBe(200);
    expect(getMemory(f.store(), project, "art.style")?.current?.summary).toBe(
      "赛璐璐",
    );
    // C-987: the Workbench decision records the administrator's member.
    expect(
      getMemory(f.store(), project, "art.style")?.current?.decided_by,
    ).toEqual({ kind: "human", member_id: "M-1" });
    expect((await f.call(path("/confirmations"))).json).toEqual({
      confirmations: [],
    });
    expect(
      (await f.call(f.projectPath("/needs-you/version"))).json,
    ).not.toEqual(version);
    // A decided proposal cannot be decided again.
    expect(
      (
        await f.call(path(`/proposals/${revision}/decision`), {
          method: "POST",
          body: { verdict: "reject" },
        })
      ).status,
    ).toBe(409);
  } finally {
    await f.close();
  }
});

test("C-880 image upload and replacement keep the old image in the old revision", async () => {
  const f = await m5Cross();
  try {
    const path = (suffix = "") => f.projectPath(`/memory${suffix}`);
    await f.password(TEST_PASSWORD);
    await f.login();
    await f.call(path("/entries/art.style"), { method: "PUT", body: style });
    const uploaded = await f.call(path("/entries/art.style/assets"), {
      method: "POST",
      body: {
        filename: "v1.png",
        mime: "image/png",
        file: PNG.toString("base64"),
      },
    });
    expect(uploaded.status).toBe(200);
    const first = (uploaded.json as { asset: { id: string } }).asset.id;
    await f.call(path("/entries/art.style"), {
      method: "PUT",
      body: {
        assets: [
          { asset_id: first, caption: "崖壁断面", polarity: "positive" },
        ],
      },
    });
    const replaced = await f.call(path("/entries/art.style/assets"), {
      method: "POST",
      body: {
        filename: "v2.png",
        mime: "image/png",
        file: PNG2.toString("base64"),
        replace_asset_id: first,
      },
    });
    expect(replaced.status).toBe(200);
    const second = (replaced.json as { asset: { id: string } }).asset.id;
    // Caption and polarity carry over to the replacement.
    expect(replaced.json).toMatchObject({
      revision: {
        number: 3,
        assets: [
          { asset_id: second, caption: "崖壁断面", polarity: "positive" },
        ],
      },
    });
    const detail = (await f.call(path("/entries/art.style"))).json as {
      revisions: { number: number; assets: { asset_id: string }[] }[];
    };
    expect(
      detail.revisions.map((r) => [r.number, r.assets.map((a) => a.asset_id)]),
    ).toEqual([
      [3, [second]],
      [2, [first]],
      [1, []],
    ]);
    const image = await f.call(path(`/assets/${first}`));
    expect(image.status).toBe(200);
    expect(image.headers["content-type"]).toBe("image/png");
    expect(Buffer.from(image.text, "latin1").length).toBeGreaterThan(0);
    // Content must match the declared image type.
    expect(
      (
        await f.call(path("/entries/art.style/assets"), {
          method: "POST",
          body: {
            filename: "fake.png",
            mime: "image/png",
            file: Buffer.from("<svg/>").toString("base64"),
          },
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await f.call(path("/entries/art.style/assets"), {
          method: "POST",
          body: {
            filename: "x.svg",
            mime: "image/svg+xml",
            file: Buffer.from("<svg/>").toString("base64"),
          },
        })
      ).status,
    ).toBe(400);
    expect((await f.call(path("/assets/MA-99"))).status).toBe(404);
  } finally {
    await f.close();
  }
});

test("C-880 keys with / work through the URL-encoded path", async () => {
  const f = await m5Cross();
  try {
    await f.password(TEST_PASSWORD);
    await f.login();
    const entry = f.projectPath(
      `/memory/entries/${encodeURIComponent("art/palette")}`,
    );
    expect(
      (await f.call(entry, { method: "PUT", body: style })).json,
    ).toMatchObject({
      entry: { key: "art/palette", id: "MEM-1" },
    });
    expect((await f.call(entry)).json).toMatchObject({
      entry: { key: "art/palette" },
    });
    expect(
      (await f.call(`${entry}/retire`, { method: "POST", body: {} })).status,
    ).toBe(400);
  } finally {
    await f.close();
  }
});

test("C-885 memory page: base_revision refuses a changed entry, proposals and version list", async () => {
  const f = await m5Cross();
  try {
    const project = f.project.project_id;
    const path = (suffix = "") => f.projectPath(`/memory${suffix}`);
    await f.password(TEST_PASSWORD);
    await f.login();
    const entry = path("/entries/art.style");
    expect((await f.call(path())).json).toEqual({ entries: [], version: 0 });

    // A new entry saved with base_revision null; a second create is refused.
    expect(
      (
        await f.call(entry, {
          method: "PUT",
          body: { ...style, base_revision: null },
        })
      ).json,
    ).toMatchObject({ revision: { number: 1, status: "confirmed" } });
    const again = await f.call(entry, {
      method: "PUT",
      body: { ...style, base_revision: null },
    });
    expect(again.status).toBe(409);
    expect(again.json).toMatchObject({ error: { code: "stale_target" } });

    // Saving on r1 works; a second save still on r1 is refused, nothing written.
    expect(
      (
        await f.call(entry, {
          method: "PUT",
          body: { summary: "改一", base_revision: 1 },
        })
      ).json,
    ).toMatchObject({ revision: { number: 2 } });
    const stale = await f.call(entry, {
      method: "PUT",
      body: { summary: "改二", base_revision: 1 },
    });
    expect(stale.status).toBe(409);
    expect(stale.json).toMatchObject({
      error: { code: "stale_target", message: expect.stringContaining("r2") },
    });
    expect((await f.call(entry)).json).toMatchObject({
      current: { number: 2, summary: "改一" },
    });
    for (const base_revision of [0, "2", 1.5])
      expect(
        (
          await f.call(entry, {
            method: "PUT",
            body: { summary: "x", base_revision },
          })
        ).status,
      ).toBe(400);
    // Without base_revision the C-880 behaviour is unchanged.
    expect(
      (await f.call(entry, { method: "PUT", body: { summary: "改三" } })).json,
    ).toMatchObject({ revision: { number: 3 } });

    // Proposals: open ones (PM's and the owner's turn) and recently stale ones.
    const now = new Date().toISOString();
    proposeMemory(
      f.store(),
      project,
      agent,
      { key: "art.style", summary: "Agent 提议一", sources, reason: "r" },
      now,
    );
    expect((await f.call(path("/proposals"))).json).toMatchObject({
      proposals: [
        {
          entry: { key: "art.style" },
          revision: { number: 4, status: "proposed", review_stage: "pm" },
          current: { number: 3 },
          assets: [],
        },
      ],
    });
    await f.call(entry, { method: "PUT", body: { summary: "改四" } });
    const listed = (await f.call(path("/proposals"))).json as {
      proposals: { revision: { number: number; status: string } }[];
    };
    expect(
      listed.proposals.map((p) => [p.revision.number, p.revision.status]),
    ).toEqual([[4, "stale"]]);
    const list = (await f.call(path("?status=all"))).json as {
      version: number;
    };
    expect(list.version).toBe(listMemoryEvents(f.store(), project).at(-1)?.seq);
  } finally {
    await f.close();
  }
});

test("C-885 role preview: the page's list gives the same selection as launch and work item push", async () => {
  const f = await m5Cross();
  try {
    const project = f.project.project_id;
    const path = (suffix = "") => f.projectPath(`/memory${suffix}`);
    await f.password(TEST_PASSWORD);
    await f.login();
    const put = async (key: string, body: Record<string, unknown>) =>
      expect(
        (
          await f.call(path(`/entries/${encodeURIComponent(key)}`), {
            method: "PUT",
            body: { kind: "rule", body: "正文", sources, ...body },
          })
        ).status,
      ).toBe(200);
    for (const n of [1, 2, 3, 4, 5, 6])
      await put(`style/s${n}`, {
        title: `风格 ${n}`,
        summary: `${n}`.padEnd(290, "规"),
        load: "pinned",
        applies_to: {},
      });
    await put("style/director", {
      title: "只给设计总监",
      summary: "设计总监常驻",
      load: "pinned",
      applies_to: { roles: ["design_director"] },
    });
    await put("art/palette", {
      title: "色板",
      summary: "按色值验收",
      load: "on_match",
      applies_to: { capabilities: ["art"] },
    });
    await put("ui/tagged", {
      title: "界面",
      summary: "ui 标签",
      load: "on_match",
      applies_to: { tags: ["ui"] },
    });
    await put("old", {
      title: "旧",
      summary: "作废前常驻",
      load: "pinned",
      applies_to: {},
    });
    expect(
      (
        await f.call(path("/entries/old/retire"), {
          method: "POST",
          body: { reason: "不用了" },
        })
      ).status,
    ).toBe(200);

    // What the page reads (status=all) and filters with C-881's functions.
    const { entries } = (await f.call(path("?status=all"))).json as {
      entries: MemoryListItem[];
    };
    const items = memoryLoadItems(entries);
    const now = new Date().toISOString();
    for (const role of ["coder", "design_director"]) {
      const launch = launchProjectMemory(
        f.store(),
        project,
        `A-${role}`,
        role,
        now,
      );
      expect(selectPinnedMemory(items, role)).toEqual(launch?.pinned);
    }
    expect(selectPinnedMemory(items, "coder").omitted).toBeGreaterThan(0);
    const work = memoryWorkContext("coder", undefined, {
      requirements: { capabilities: ["art"], tags: ["ui"] },
    });
    const pushed = readMemoryBriefing(f.store(), project, {
      assignment_id: "A-coder",
      role_id: "coder",
      work,
      now,
    });
    expect(selectMatchedMemory(items, work).selected).toEqual(pushed.matched);
    expect(pushed.matched.map((m) => m.key)).toEqual([
      "art/palette",
      "ui/tagged",
    ]);
  } finally {
    await f.close();
  }
});

test("C-882 owner delegation by key group, usage in the list and detail", async () => {
  const f = await m5Cross();
  try {
    const project = f.project.project_id;
    await f.password(TEST_PASSWORD);
    await f.login();
    const entry = f.projectPath(
      `/memory/entries/${encodeURIComponent("release/version")}`,
    );
    await f.call(entry, {
      method: "PUT",
      body: { ...style, owner_confirm: true },
    });
    const delegations = f.projectPath("/memory/delegations");
    expect((await f.call(delegations)).json).toEqual({ groups: [] });
    expect(
      (
        await f.call(`${delegations}/release`, {
          method: "PUT",
          body: { delegated: "yes" },
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await f.call(`${delegations}/release`, {
          method: "PUT",
          body: { delegated: true, extra: 1 },
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await f.call(`${delegations}/release`, {
          method: "PUT",
          body: { delegated: true },
        })
      ).json,
    ).toEqual({ groups: ["release"] });
    expect(
      (
        await f.call(`${delegations}/release`, {
          method: "PUT",
          body: { delegated: true },
          headers: {
            authorization: `Bearer ${f.token(f.primary.owner)}`,
          },
        })
      ).status,
    ).toBe(403);
    expect((await f.call(entry)).json).toMatchObject({
      owner_delegation: "release",
      usage: { gets: 0, injections: 0 },
    });
    // PM Office's acceptance now takes effect without the owner.
    const proposed = proposeMemory(
      f.store(),
      project,
      agent,
      { key: "release/version", summary: "0.4.13", sources, reason: "已发" },
      "2026-12-04T00:00:00.000Z",
    );
    expect(
      reviewMemory(
        f.store(),
        project,
        pm,
        { revision_id: proposed.revision?.id ?? "", verdict: "accept" },
        "2026-12-04T00:00:00.000Z",
      ).revision,
    ).toMatchObject({ status: "confirmed", owner_delegation: "release" });
    const list = (await f.call(f.projectPath("/memory"))).json as {
      entries: MemoryListItem[];
    };
    expect(list.entries[0]?.usage).toEqual({
      gets: 0,
      injections: 0,
      last_get_at: null,
      last_injected_at: null,
    });
    expect(
      listMemoryEvents(f.store(), project).some(
        (e) =>
          e.type === "memory_owner_delegation_changed" &&
          e.actor.kind === "human",
      ),
    ).toBe(true);
  } finally {
    await f.close();
  }
});

test("C-883 layers: owner writes role and global layers, the page merges like the launch", async () => {
  const f = await m5Cross();
  try {
    const project = f.project.project_id;
    const path = (suffix = "") => f.projectPath(`/memory${suffix}`);
    await f.password(TEST_PASSWORD);
    await f.login();
    const put = async (
      key: string,
      layer: string,
      body: Record<string, unknown>,
    ) =>
      f.call(path(`/entries/${encodeURIComponent(key)}?${layer}`), {
        method: "PUT",
        body: { kind: "rule", body: "", load: "pinned", ...body },
      });
    expect(
      (await put("release/version", "", { title: "版本", summary: "项目口径" }))
        .status,
    ).toBe(200);
    const role = await put("release/version", "layer=role&ref=coder", {
      title: "版本",
      summary: "角色口径",
    });
    expect(role.json).toMatchObject({
      entry: { id: "MEMS-1", scope: "role", scope_ref: "coder" },
      revision: { status: "confirmed" },
    });
    expect(
      (
        await put("review/lint", "layer=role&ref=coder", {
          title: "lint",
          summary: "先跑 lint",
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await put("naming", "layer=global", {
          title: "命名",
          summary: "提交信息用英文",
        })
      ).status,
    ).toBe(200);
    // Bad layers are refused; the project list is unchanged.
    expect((await f.call(path("?layer=team"))).status).toBe(400);
    expect((await f.call(path("?layer=role"))).status).toBe(400);
    expect((await f.call(path("?layer=employee&ref=coder"))).status).toBe(400);
    const projectList = (await f.call(path())).json as {
      entries: MemoryListItem[];
    };
    expect(projectList.entries.map((i) => i.entry.key)).toEqual([
      "release/version",
    ]);
    const roleList = (await f.call(path("?layer=role&ref=coder"))).json as {
      entries: MemoryListItem[];
    };
    expect(roleList.entries.map((i) => i.entry.key)).toEqual([
      "release/version",
      "review/lint",
    ]);
    // Layer routes: detail, retire and restore address the layer.
    expect(
      (await f.call(path("/entries/naming?layer=global"))).json,
    ).toMatchObject({ entry: { scope: "global" } });
    expect((await f.call(path("/entries/naming"))).status).toBe(404);
    expect(
      (
        await f.call(path("/entries/naming/retire?layer=global"), {
          method: "POST",
          body: { reason: "试一下" },
        })
      ).json,
    ).toMatchObject({ entry: { status: "retired" } });
    expect(
      (
        await f.call(path("/entries/naming/restore?layer=global"), {
          method: "POST",
          body: {},
        })
      ).status,
    ).toBe(200);

    // An employee note with a clashing key, written over MCP.
    const now = new Date().toISOString();
    writeEmployeeNoteEntry(
      f.store(),
      project,
      { ...agent, employee_id: "E-1" },
      {
        key: "release/version",
        title: "我的",
        summary: "我的口径",
        body: "",
        load: "pinned",
      },
      now,
    );
    writeEmployeeNoteEntry(
      f.store(),
      project,
      { ...agent, employee_id: "E-1" },
      {
        key: "my/build",
        title: "构建",
        summary: "先 tsc -b",
        body: "",
        load: "pinned",
      },
      now,
    );
    const layers = (await f.call(path("/layers"))).json as {
      project: MemoryListItem[];
      role: MemoryListItem[];
      global: MemoryListItem[];
      employee: MemoryListItem[];
      conflicts: { line: string }[];
    };
    expect(layers.employee.map((i) => i.entry.scope_ref)).toEqual([
      "E-1",
      "E-1",
    ]);
    expect(layers.conflicts.map((c) => c.line)).toContain(
      "层级冲突：E-1 的员工笔记 release/version 与项目层已确认的规则同键，笔记不加载，请核对后撤下或改键",
    );
    // The page's merge of that read equals what the launch injects.
    const merged = mergeMemoryLists(
      {
        project: layers.project,
        role: layers.role.filter((i) => i.entry.scope_ref === "coder"),
        global: layers.global,
        employee: layers.employee.filter((i) => i.entry.scope_ref === "E-1"),
      },
      "E-1",
    );
    const launch = launchProjectMemory(
      f.store(),
      project,
      "A-layers",
      "coder",
      now,
      "E-1",
    );
    expect(selectPinnedMemory(merged.items, "coder")).toEqual(launch?.pinned);
    expect(launch?.pinned.selected.map((s) => s.line)).toEqual([
      '- release/version r1："项目口径"',
      '- review/lint r1（角色层）："先跑 lint"',
      '- naming r1（全局层）："提交信息用英文"',
      '- my/build r1（员工笔记）："先 tsc -b"',
    ]);
  } finally {
    await f.close();
  }
});
