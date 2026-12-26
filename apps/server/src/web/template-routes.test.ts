import {
  type Card,
  type CardTemplateDefinition,
  createCard,
  developmentCardTemplateV2,
  generalCardTemplate,
  productCardTemplate,
  type Role,
} from "@cardigan/domain";
import { loadCommandState, persistEffect, unwrap } from "@cardigan/mcp-server";
import { writeRole } from "@cardigan/store";
import { afterEach, beforeEach, expect, test } from "vitest";
import { call, type WebHarness, webHarness } from "../../test-support/web.js";

const project = "templates",
  password = "template route test password";
let h: WebHarness, cookie: string;
let serial = 0;
const path = (rest: string) => `/api/projects/${project}${rest}`;
const read = (rest: string) => call(h.port, path(rest), { cookie });
const write = (
  rest: string,
  body: unknown,
  key: string | null = `template-${++serial}`,
  session = cookie,
) =>
  call(h.port, path(rest), {
    method: "POST",
    cookie: session,
    body: JSON.stringify(body),
    headers: {
      "content-type": "application/json",
      origin: h.server.url,
      ...(key === null ? {} : { "idempotency-key": key }),
    },
  });
const definition = (
  extra: Partial<CardTemplateDefinition> = {},
): CardTemplateDefinition => {
  const {
    builtin: _builtin,
    status: _status,
    version: _version,
    ...base
  } = generalCardTemplate;
  return { ...base, id: "custom", ...extra };
};
function makeCard(template_id = "general") {
  return h.store.uow.run((tx) => {
    const effect = unwrap(
      createCard(
        loadCommandState(tx, project),
        {
          kind: "human" as const,
          project_id: project,
          member_id: "M-1",
          project_role: "owner" as const,
          via: "cli" as const,
        },
        {
          template_id,
          title: "Template test",
          goal: "Validate completion",
          acceptance_criteria: ["Ready"],
          source: { kind: "quote", text: "Test" },
          repo: "example/repo",
          base_branch: "main",
        },
        { clock: { now: () => new Date().toISOString() }, ids: tx.ids },
      ),
    );
    persistEffect(tx, project, effect);
    return effect.data;
  });
}
beforeEach(async () => {
  h = await webHarness({ password });
  unwrap(h.store.createProject({ id: project }));
  h.store.uow.run((tx) => {
    for (const role_id of ["coder", "reviewer", "pm", "designer"]) {
      const role: Role = {
        role_id,
        version: 1,
        display_name: role_id,
        kind: "work",
        harness: "codex",
        core_prompt: "Test",
        launch_profile_ref: "fixture",
        abilities: [],
        capabilities: [],
        required_machine_tags: [],
        worktree: "none",
        allowed_tools: [],
      };
      writeRole(tx, project, role, { mode: "add" });
    }
  });
  cookie = await h.login(password);
});
afterEach(async () => {
  await h.close();
});

test("B3b registered templates expose exact versions and product creation retains PM acceptance", async () => {
  const old = makeCard("dev");
  h.store.uow.run((tx) => {
    tx.card_templates.put(project, developmentCardTemplateV2);
    tx.card_templates.put(project, productCardTemplate);
  });
  expect((await read("/card-templates")).json).toMatchObject({
    templates: expect.arrayContaining([
      expect.objectContaining({ id: "dev", version: 2 }),
      expect.objectContaining({ id: "product", version: 1 }),
    ]),
  });
  expect((await read("/card-templates/dev/history")).json).toMatchObject({
    versions: [{ version: 2 }, { version: 1 }],
  });
  const created = makeCard("product");
  expect(created).toMatchObject({ template: "product", template_version: 1 });
  expect(
    h.store.uow
      .read((tx) => tx.work_items.list(project))
      .filter((w) => w.card_id === created.id)
      .map((w) => w.role_id),
  ).toEqual(["coder", "reviewer", "pm"]);
  expect(
    h.store.uow.read((tx) => tx.cards.get(project, old.id))?.template_version,
  ).toBe(1);
});

test("list, details and version history preserve project boundaries and do not mutate state", async () => {
  const before = h.store.database
    .prepare("SELECT count(*) AS n FROM events")
    .get();
  expect((await read("/card-templates")).json).toMatchObject({
    templates: [
      { id: "artifact", builtin: true, version: 1, status: "active" },
      {
        id: "design",
        builtin: true,
        completion: { mode: "review", reviewer: "human" },
      },
      { id: "dev", requires_repo: true, merge: "confirm" },
      { id: "general", completion: { mode: "human_mark_done" } },
      { id: "story", requires_repo: false, merge: "none" },
    ],
  });
  expect((await read("/card-templates/dev")).json).toMatchObject({
    template: {
      primary_work_item_key: "development",
      require_acceptance_criteria: true,
      work_items: expect.any(Array),
    },
    previous: null,
  });
  expect((await read("/card-templates/general/history")).json).toMatchObject({
    versions: [{ version: 1, summary: expect.any(String), created_at: null }],
  });
  expect((await read("/card-templates/missing")).status).toBe(404);
  expect(
    h.store.database.prepare("SELECT count(*) AS n FROM events").get(),
  ).toEqual(before);
  expect((await call(h.port, path("/card-templates"))).status).toBe(401);
});

test.each(["copy", "add"] as const)(
  "a template named validate supports %s, reads and later edits without shadowing preview POST",
  async (action) => {
    expect((await read("/card-templates/validate")).status).toBe(404);
    const change =
      action === "copy"
        ? { action, template_id: "general", new_id: "validate" }
        : { action, definition: definition({ id: "validate" }) };
    expect(
      (await write("/card-templates/validate", change, null)).json,
    ).toEqual({ valid: true, reason: null });
    expect((await read("/card-templates/validate")).status).toBe(404);
    expect((await write("/card-templates", change)).json).toMatchObject({
      id: "validate",
      version: 1,
    });
    const detail = await read("/card-templates/validate");
    expect(detail.status).toBe(200);
    expect(detail.json).toMatchObject({
      template: { id: "validate", version: 1 },
      previous: null,
    });
    expect((await read("/card-templates/validate/history")).json).toMatchObject(
      { versions: [{ id: "validate", version: 1 }] },
    );
    const update = {
      action: "update",
      definition: definition({ id: "validate", title: "修改后的模板" }),
    };
    expect(
      (await write("/card-templates/validate", update, null)).json,
    ).toEqual({ valid: true, reason: null });
    expect((await read("/card-templates/validate")).json).toMatchObject({
      template: { version: 1 },
    });
    expect((await write("/card-templates", update)).json).toMatchObject({
      id: "validate",
      title: "修改后的模板",
      version: 2,
    });
    expect((await read("/card-templates/validate")).json).toMatchObject({
      template: { version: 2 },
      previous: { version: 1 },
    });
    expect((await read("/card-templates/validate/history")).json).toMatchObject(
      { versions: [{ version: 2 }, { version: 1 }] },
    );
  },
);

test("copy, edit, deactivate, activate and rollback append versions; writes replay with human audit", async () => {
  const copy = { action: "copy", template_id: "dev", new_id: "project-dev" };
  expect((await write("/card-templates", copy, null)).status).toBe(400);
  const first = await write("/card-templates", copy, "copy-key");
  expect(first.status).toBe(200);
  expect(first.json).toMatchObject({
    id: "project-dev",
    version: 1,
    builtin: false,
  });
  expect((await write("/card-templates", copy, "copy-key")).json).toEqual(
    first.json,
  );
  expect(
    (
      await write(
        "/card-templates",
        { ...copy, new_id: "different" },
        "copy-key",
      )
    ).status,
  ).toBe(409);
  const card = makeCard("project-dev");
  const updated = { ...definition(), id: "project-dev", title: "新版模板" };
  expect(
    (await write("/card-templates", { action: "update", definition: updated }))
      .json,
  ).toMatchObject({ version: 2, title: "新版模板" });
  expect((await read(`/cards/${card.id}`)).json).toMatchObject({
    template: { title: "开发卡", version: 1 },
  });
  for (const [action, version, status] of [
    ["deactivate", 3, "inactive"],
    ["activate", 4, "active"],
    ["deactivate", 5, "inactive"],
  ]) {
    expect(
      (await write("/card-templates", { action, template_id: "project-dev" }))
        .json,
    ).toMatchObject({ version, status });
  }
  expect(
    (
      await write("/card-templates", {
        action: "rollback",
        template_id: "project-dev",
        version: 1,
      })
    ).json,
  ).toMatchObject({ version: 6, title: "开发卡", status: "inactive" });
  expect(
    (await read("/card-templates/project-dev/history")).json,
  ).toMatchObject({
    versions: expect.arrayContaining([
      {
        ...(first.json as object),
        summary: "开发卡 · 3 个工作项",
        created_at: expect.any(String),
      },
    ]),
  });
  expect(
    (
      await write("/card-templates", {
        action: "rollback",
        template_id: "project-dev",
        version: 99,
      })
    ).status,
  ).toBe(404);
  const events = h.store.uow
    .read((tx) => tx.events.listAfter(project, undefined, 0))
    .filter((e) => e.type === "card_template_changed");
  expect(events).toHaveLength(6);
  expect(events.every((e) => e.actor.kind === "human")).toBe(true);
  unwrap(h.store.createProject({ id: "other" }));
  expect(
    (
      await call(h.port, "/api/projects/other/card-templates/project-dev", {
        cookie,
      })
    ).status,
  ).toBe(404);
});

test("builtin mutations and Agent credentials are rejected, actor fields cannot be forged", async () => {
  for (const id of ["dev", "general", "artifact", "product"]) {
    for (const action of ["deactivate", "activate", "rollback"]) {
      const response = await write("/card-templates", {
        action,
        template_id: id,
        ...(action === "rollback" ? { version: 1 } : {}),
      });
      expect(response.json).toMatchObject({
        error: { message: "内置模板不能修改，请先复制成新编号" },
      });
    }
    expect(
      (
        await write("/card-templates", {
          action: "update",
          definition: definition({ id }),
        })
      ).status,
    ).toBe(400);
  }
  const body = { action: "add", definition: definition() };
  expect(
    (await write("/card-templates", { ...body, actor: { kind: "human" } }))
      .status,
  ).toBe(400);
  for (const rest of [
    "/card-templates",
    "/card-templates/validate",
    `/cards/${makeCard().id}/mark-done`,
  ]) {
    const res = await call(h.port, path(rest), {
      method: "POST",
      headers: {
        authorization: "Bearer agent-credential",
        origin: h.server.url,
        "content-type": "application/json",
        "idempotency-key": "agent",
      },
      body: JSON.stringify(body),
    });
    expect(res.status).toBe(401);
  }
});

test("live validation uses domain rules without allocating IDs or writing events, save revalidates", async () => {
  const produce = {
    key: "work",
    title: "产出",
    role_id: "coder",
    kind: "produce",
    required: true,
  } as const;
  const verify = {
    key: "review",
    title: "验证",
    role_id: "reviewer",
    kind: "verify",
    required: true,
  } as const;
  const invalid: [Partial<CardTemplateDefinition>, string][] = [
    [{ work_items: [produce, produce] }, "工作项 key 必须唯一"],
    [
      { work_items: [{ ...verify, target_work_item_key: "missing" }] },
      "验证目标必须是同模板的产出项",
    ],
    [
      { work_items: [verify], primary_work_item_key: "review" },
      "主产出 key 必须指向产出项或为空",
    ],
    [
      { completion: { mode: "review", reviewer: "human" } },
      "审核完成必须有主产出项",
    ],
    [{ merge: "auto", requires_repo: false }, "需要合并的模板必须要求仓库"],
    [
      { work_items: [{ ...produce, role_id: "missing" }] },
      "角色 missing 未登记或已停用",
    ],
    [
      {
        work_items: [produce],
        primary_work_item_key: "work",
        completion: { mode: "review", reviewer: "role:pm" },
      },
      "完成审核必须有该角色的必需验收项",
    ],
  ];
  const before = JSON.stringify(
    h.store.uow.read((tx) => loadCommandState(tx, project)),
  );
  for (const [extra, reason] of invalid) {
    const body = { action: "add", definition: definition(extra) };
    expect((await write("/card-templates/validate", body, null)).json).toEqual({
      valid: false,
      reason,
    });
    expect((await write("/card-templates", body)).json).toMatchObject({
      error: { message: reason },
    });
  }
  const valid = {
    action: "add",
    definition: definition({ work_items: [produce] }),
  };
  expect((await write("/card-templates/validate", valid, null)).json).toEqual({
    valid: true,
    reason: null,
  });
  expect(
    JSON.stringify(h.store.uow.read((tx) => loadCommandState(tx, project))),
  ).toBe(before);
  h.store.uow.run((tx) => {
    const role = tx.roles.get(project, { role_id: "coder", role_version: 1 });
    if (!role) throw new Error("Missing role");
    tx.roles.put(project, { ...role, role_version: 2, status: "inactive" });
  });
  expect((await write("/card-templates", valid)).json).toMatchObject({
    error: { message: "角色 coder 未登记或已停用" },
  });
  expect(
    (
      await write("/card-templates", {
        action: "add",
        definition: definition(),
      })
    ).json,
  ).toMatchObject({ id: "custom", version: 1 });
});

test("mark done exposes domain eligibility, requires result, enforces same-card evidence and replays once", async () => {
  const card = makeCard();
  const other = makeCard();
  const route = `/cards/${card.id}/mark-done`;
  expect((await read(`/cards/${card.id}`)).json).toMatchObject({
    template: { title: "通用任务", version: 1 },
    mark_done: { allowed: true, reason: null },
  });
  expect((await write(route, { result: "完成" }, null)).status).toBe(400);
  expect((await write(route, { result: "  " })).status).toBe(400);
  h.store.uow.run((tx) => {
    tx.attachments.put(project, {
      id: "evidence",
      card_id: other.id,
      sha256: "a".repeat(64),
      storage_path: "test",
      mime: "text/plain",
      size: 1,
      kind: "evidence",
      uploaded_by: "human",
      attach_to: { kind: "timeline_entry", id: `${other.id}#1` },
    });
  });
  expect(
    (await write(route, { result: "完成", attachments: ["evidence"] })).json,
  ).toMatchObject({ error: { message: "证据附件不属于此卡片" } });
  h.store.uow.run((tx) => {
    const a = tx.attachments.get(project, "evidence");
    if (a) tx.attachments.put(project, { ...a, card_id: card.id });
  });
  const body = { result: "结果已确认", attachments: ["evidence"] };
  const done = await write(route, body, "done-key");
  expect(done.json).toMatchObject({ status: "done", resolution: "done" });
  expect((await write(route, body, "done-key")).json).toEqual(done.json);
  expect((await write(route, body)).status).toBe(409);
  expect((await read(`/cards/${card.id}`)).json).toMatchObject({
    mark_done: { allowed: false, reason: "当前卡片状态不允许标记完成。" },
  });
  const events = h.store.uow
    .read((tx) => tx.events.listAfter(project, card.id, 0))
    .filter((e) => e.type === "card_marked_done");
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({ actor: { kind: "human" }, payload: body });
  const dev = makeCard("dev");
  expect((await read(`/cards/${dev.id}`)).json).toMatchObject({
    mark_done: null,
  });
  expect(
    (await write(`/cards/${dev.id}/mark-done`, { result: "完成" })).json,
  ).toMatchObject({ error: { message: "该模板不允许人标记完成" } });
});

test("C-863: mark done records an optional end type; superseded and unknown values are refused; the timeline names it", async () => {
  const timelineOf = async (id: string) =>
    (
      (await read(`/cards/${id}`)).json as {
        timeline: { event_type?: string; card_resolution?: string }[];
      }
    ).timeline.find((e) => e.event_type === "card_marked_done");
  const refused = makeCard();
  for (const resolution of ["superseded", "cancelled", "", 1, null]) {
    const response = await write(`/cards/${refused.id}/mark-done`, {
      result: "完成",
      resolution,
    });
    expect(response.status).toBe(400);
  }
  expect(
    (
      await write(`/cards/${refused.id}/mark-done`, {
        result: "完成",
        resolution: "superseded",
      })
    ).json,
  ).toMatchObject({
    error: {
      code: "validation_failed",
      message:
        "结束类型只能是 done、wontdo 或 duplicate；被取代请用“标记被取代”",
    },
  });
  expect((await read(`/cards/${refused.id}`)).json).toMatchObject({
    card: { status: refused.status },
    mark_done: { allowed: true },
  });
  for (const resolution of ["wontdo", "duplicate", "done"]) {
    const card = makeCard();
    const done = await write(`/cards/${card.id}/mark-done`, {
      result: "需求过时，不再做",
      resolution,
    });
    expect(done.json).toMatchObject({ status: "done", resolution });
    expect(
      h.store.uow
        .read((tx) => tx.events.listAfter(project, card.id, 0))
        .find((e) => e.type === "card_marked_done")?.payload,
    ).toMatchObject({ result: "需求过时，不再做", resolution });
    expect(await timelineOf(card.id)).toMatchObject({
      card_resolution: resolution,
    });
  }
  // An old request without an end type is recorded as done.
  const legacy = makeCard();
  expect(
    (await write(`/cards/${legacy.id}/mark-done`, { result: "完成" })).json,
  ).toMatchObject({ status: "done", resolution: "done" });
  expect(await timelineOf(legacy.id)).toMatchObject({
    card_resolution: "done",
  });
});

test("required work must be accepted or passed; optional work does not block human completion", async () => {
  await write("/card-templates", {
    action: "add",
    definition: definition({
      work_items: [
        {
          key: "p",
          title: "产出",
          role_id: "coder",
          kind: "produce",
          required: true,
        },
        {
          key: "v",
          title: "验证",
          role_id: "reviewer",
          kind: "verify",
          required: true,
          target_work_item_key: "p",
        },
        {
          key: "optional",
          title: "可选",
          role_id: "coder",
          kind: "produce",
          required: false,
        },
      ],
    }),
  });
  const card = makeCard("custom");
  const route = `/cards/${card.id}/mark-done`;
  expect((await read(`/cards/${card.id}`)).json).toMatchObject({
    mark_done: { allowed: false, reason: "必需工作项尚未全部完成" },
  });
  expect((await write(route, { result: "完成" })).status).toBe(409);
  h.store.uow.run((tx) => {
    for (const w of tx.work_items
      .list(project)
      .filter((w) => w.card_id === card.id && w.required))
      tx.work_items.put(project, {
        ...w,
        status: w.kind === "produce" ? "accepted" : "passed",
      });
  });
  expect((await read(`/cards/${card.id}`)).json).toMatchObject({
    mark_done: { allowed: true },
  });
  expect((await write(route, { result: "必需项完成" })).status).toBe(200);
  const cancelled = makeCard();
  h.store.uow.run((tx) =>
    tx.cards.put(project, { ...cancelled, status: "cancelled" } as Card),
  );
  expect(
    (await write(`/cards/${cancelled.id}/mark-done`, { result: "完成" }))
      .status,
  ).toBe(409);
});

test("role and template routes coexist: human role lifecycle changes reach template validation immediately", async () => {
  const change = {
    action: "add",
    definition: definition({
      work_items: [
        {
          key: "work",
          title: "产出",
          role_id: "coder",
          kind: "produce",
          required: true,
        },
      ],
    }),
  };
  expect((await read("/roles/coder")).status).toBe(200);
  expect((await write("/card-templates/validate", change, null)).json).toEqual({
    valid: true,
    reason: null,
  });
  expect((await write("/roles/coder/deactivate", {})).json).toMatchObject({
    role_id: "coder",
    status: "inactive",
  });
  expect((await write("/card-templates/validate", change, null)).json).toEqual({
    valid: false,
    reason: "角色 coder 未登记或已停用",
  });
  expect((await write("/card-templates", change)).status).toBe(400);
  expect((await write("/roles/coder/activate", {})).json).toMatchObject({
    role_id: "coder",
    status: "active",
  });
  expect((await write("/card-templates", change)).json).toMatchObject({
    id: "custom",
    version: 1,
  });
  expect((await read("/roles/coder/history")).status).toBe(200);
  expect((await read("/card-templates/custom/history")).json).toMatchObject({
    versions: [{ id: "custom", version: 1 }],
  });
});

test("Web creates parented cards once, reads paged progress, and rejects a stale cancellation choice", async () => {
  const input = {
    title: "Initial need",
    goal: "Original words",
    template_id: "story",
  };
  expect((await write("/cards", input)).json).toMatchObject({
    error: { code: "validation_failed", message: "拆解角色不能发表评论" },
  });
  h.store.uow.run((tx) => {
    const pm = tx.roles.get(project, { role_id: "pm", role_version: 1 });
    if (!pm) throw new Error("Missing fixture PM");
    tx.roles.put(project, {
      ...pm,
      role_version: 2,
      allowed_tools: ["post_comment"],
      capabilities: ["verify"],
    });
  });
  const parent = await write("/cards", input, "story-create");
  expect(parent.status).toBe(201);
  const id = parent.json.id;
  expect((await write("/cards", input, "story-create")).json).toEqual(
    parent.json,
  );
  expect(parent.json.entry_id).toMatch(new RegExp(`^${id}#\\d+$`));
  // The dialog attaches its files to the story's creation entry.
  const upload = await write(`/cards/${id}/attachments`, {
    file: Buffer.from("%PDF-1.4").toString("base64"),
    mime: "application/pdf",
    original_filename: "need.pdf",
    kind: "evidence",
    attach_to: { kind: "timeline_entry", id: parent.json.entry_id },
  });
  expect(upload.status).toBe(200);
  expect(
    (await read(`/cards/${id}`)).json.attachments.map(
      (a: { id: string }) => a.id,
    ),
  ).toEqual([upload.json.id]);
  // C-684: a person opens only story cards until the human opens others.
  const childInput = { ...input, template_id: "general", parent_card_id: id };
  expect((await write("/cards", childInput)).json).toMatchObject({
    error: {
      code: "validation_failed",
      message: expect.stringContaining("人只能开需求卡"),
    },
  });
  expect((await read("/preferences")).json.human_card_templates).toEqual([
    "story",
  ]);
  expect(
    (await write("/preferences", { human_card_templates: { general: true } }))
      .status,
  ).toBe(200);
  expect((await read("/preferences")).json.human_card_templates).toEqual([
    "story",
    "general",
  ]);
  const child = await write("/cards", childInput);
  expect(child.status).toBe(201);
  for (const suffix of ["", "?limit=1", "?limit=1&section=overview"])
    expect(
      (await read(`/cards/${id}${suffix}`)).json.card.story_progress,
    ).toMatchObject({
      finished: 0,
      total: 1,
      children: [{ id: child.json.id, status: "todo" }],
    });
  expect(
    (await read(`/cards/${child.json.id}?limit=1`)).json.mark_done.allowed,
  ).toBe(true);
  expect((await write(`/cards/${id}/cancel`, {})).status).not.toBe(200);
  expect(
    (
      await write(`/cards/${id}/cancel`, {
        story_children: { action: "cancel", ids: [] },
      })
    ).status,
  ).not.toBe(200);
  expect(
    (
      await write(`/cards/${id}/cancel`, {
        story_children: { action: "detach", ids: [child.json.id] },
      })
    ).status,
  ).toBe(200);
  expect((await read(`/cards/${child.json.id}`)).json.card).not.toHaveProperty(
    "parent_card_id",
  );
});

test("C-612: template items may depend on earlier items through the web entry too", async () => {
  const items = (depends_on: string[]) => [
    {
      key: "a",
      title: "出包",
      role_id: "coder",
      kind: "produce",
      required: true,
    },
    {
      key: "b",
      title: "送签",
      role_id: "coder",
      kind: "produce",
      required: true,
      depends_on,
    },
  ];
  const check = async (depends_on: string[]) =>
    (
      await write(
        "/card-templates/validate",
        {
          action: "add",
          definition: definition({ work_items: items(depends_on) }),
        },
        null,
      )
    ).json;
  expect(await check(["a"])).toEqual({ valid: true, reason: null });
  expect(await check(["b"])).toMatchObject({ valid: false });
  expect(await check(["missing"])).toMatchObject({ valid: false });
});

test("C-868: the web entry stores a template icon and rejects shapes the Workbench does not draw", async () => {
  const check = async (icon: unknown) =>
    (
      await write(
        "/card-templates/validate",
        { action: "add", definition: { ...definition(), icon } },
        null,
      )
    ).json;
  expect(await check("frame")).toEqual({ valid: true, reason: null });
  expect(await check("star")).toMatchObject({
    valid: false,
    reason: expect.stringContaining("模板图标只能是"),
  });
  expect(
    (
      await write("/card-templates", {
        action: "add",
        definition: { ...definition(), icon: 3 },
      })
    ).status,
  ).toBe(400);
  expect(
    (
      await write("/card-templates", {
        action: "add",
        definition: definition({ icon: "frame" }),
      })
    ).json,
  ).toMatchObject({ id: "custom", version: 1, icon: "frame" });
  expect((await read("/card-templates/custom")).json).toMatchObject({
    template: { id: "custom", icon: "frame" },
  });
});

test("C-947: a card opened from the Web with related cards is linked from both ends", async () => {
  h.store.uow.run((tx) => {
    const pm = tx.roles.get(project, { role_id: "pm", role_version: 1 });
    if (!pm) throw new Error("Missing fixture PM");
    tx.roles.put(project, {
      ...pm,
      role_version: 2,
      allowed_tools: ["post_comment"],
      capabilities: ["verify"],
    });
  });
  const experiment = makeCard();
  const created = await write("/cards", {
    title: `采纳实验 ${experiment.id}：Template test`,
    goal: "实验结论",
    template_id: "story",
    related_cards: [experiment.id],
  });
  expect(created.status).toBe(201);
  const related = async (cardId: string) =>
    (await read(`/cards/${cardId}?section=overview`)).json.relations.cards.map(
      (c: { id: string }) => c.id,
    );
  expect(await related(created.json.id)).toEqual([experiment.id]);
  expect(await related(experiment.id)).toEqual([created.json.id]);
  expect(
    (
      await write("/cards", {
        title: "Unknown",
        goal: "Unknown",
        template_id: "story",
        related_cards: ["not-a-card"],
      })
    ).status,
  ).toBe(400);
});

test("C-1087: a Web card adopting a finished experiment marks it adopted; a bad mode is refused", async () => {
  // Same story decomposition setup as C-947 above.
  h.store.uow.run((tx) => {
    const pm = tx.roles.get(project, { role_id: "pm", role_version: 1 });
    if (!pm) throw new Error("Missing fixture PM");
    tx.roles.put(project, {
      ...pm,
      role_version: 2,
      allowed_tools: ["post_comment"],
      capabilities: ["verify"],
    });
  });
  const opened = makeCard();
  // Stand-in for a finished builtin experiment (C-946 completes it directly).
  h.store.uow.run((tx) => {
    const card = tx.cards.get(project, opened.id);
    if (!card) throw new Error("missing card");
    tx.cards.put(project, {
      ...card,
      template: "experiment",
      template_version: 1,
      merge_policy: "none",
      status: "done",
      resolution: "done",
    });
  });
  const bad = await write("/cards", {
    title: "Unknown",
    goal: "Unknown",
    template_id: "story",
    adopt_experiment: { card_id: opened.id, mode: "merge" },
  });
  expect(bad.status).toBe(400);
  const created = await write("/cards", {
    title: `采纳实验 ${opened.id}：Template test`,
    goal: "实验结论",
    template_id: "story",
    related_cards: [opened.id],
    adopt_experiment: { card_id: opened.id, mode: "redo" },
  });
  expect(created.status).toBe(201);
  const experiment = h.store.uow.read((tx) => tx.cards.get(project, opened.id));
  expect(experiment).toMatchObject({
    status: "done",
    related_cards: [created.json.id],
    adoption: { card_id: created.json.id, mode: "redo" },
  });
  expect(
    (await read(`/cards/${opened.id}?section=overview`)).json.card.adoption,
  ).toMatchObject({ card_id: created.json.id, mode: "redo" });
});

test("C-1086: “按实验开需求” records the adoption and the owner can give up an experiment", async () => {
  // A story's decomposition role, as in the C-947 case above.
  h.store.uow.run((tx) => {
    const pm = tx.roles.get(project, { role_id: "pm", role_version: 1 });
    if (!pm) throw new Error("Missing fixture PM");
    tx.roles.put(project, {
      ...pm,
      role_version: 2,
      allowed_tools: ["post_comment"],
      capabilities: ["verify"],
    });
  });
  const finishedExperiment = () => {
    const created = makeCard();
    h.store.uow.run((tx) =>
      tx.cards.put(project, {
        ...created,
        template: "experiment",
        template_version: 1,
        merge_policy: "none",
        status: "done",
        resolution: "done",
      }),
    );
    return created.id;
  };
  const outcome = async (cardId: string) =>
    (await read(`/cards/${cardId}?section=overview`)).json.card.outcome ?? null;
  const adopted = finishedExperiment();
  const story = await write("/cards", {
    title: `采纳实验 ${adopted}：Template test`,
    goal: "实验结论",
    template_id: "story",
    related_cards: [adopted],
    adopt_experiment: { card_id: adopted, mode: "redo" },
  });
  expect(story.status).toBe(201);
  expect(await outcome(adopted)).toEqual({
    kind: "experiment_adopted",
    card_id: story.json.id,
  });
  // Already decided: giving it up is refused.
  expect(
    (await write(`/cards/${adopted}/experiment-abandon`, { abandoned: true }))
      .status,
  ).toBe(409);

  const other = finishedExperiment();
  expect(await outcome(other)).toEqual({ kind: "experiment_pending" });
  const given = await write(`/cards/${other}/experiment-abandon`, {
    abandoned: true,
  });
  expect(given.status).toBe(200);
  expect(await outcome(other)).toEqual({ kind: "experiment_abandoned" });
  expect(
    (await write(`/cards/${other}/experiment-abandon`, { abandoned: false }))
      .status,
  ).toBe(200);
  expect(await outcome(other)).toEqual({ kind: "experiment_pending" });
  expect(
    (await write(`/cards/${other}/experiment-abandon`, { abandoned: "yes" }))
      .status,
  ).toBe(400);
});
