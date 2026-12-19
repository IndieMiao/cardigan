/**
 * C-1044: the project templates page API. The administrator lists, views,
 * creates (blank, copy, saved from a project), edits as a new version and
 * switches templates on and off with the host functions the CLI uses; a
 * switched-off template leaves the new-project choices; the built-in one
 * only copies; anyone else gets 403.
 */
import type { MemberId, ProjectId } from "@cardigan/domain";
import { projectTemplateVersion } from "@cardigan/host";
import { afterEach, expect, test } from "vitest";
import { call, type WebHarness, webHarness } from "../../test-support/web.js";
import { seedWebProject } from "../../test-support/web-data.js";

const OWNER_PASSWORD = "owner password long enough";
const PASSWORD = "member password long enough";
const OTHER = "other-project" as ProjectId;
const harnesses: WebHarness[] = [];
afterEach(async () => {
  for (const harness of harnesses.splice(0)) await harness.close();
});

async function start(): Promise<WebHarness> {
  const h = await webHarness({
    password: OWNER_PASSWORD,
    allowMembers: true,
    overrides: { loginFailureDelayMs: 1 },
  });
  harnesses.push(h);
  seedWebProject(h.store, h.dataDir);
  expect(h.store.createProject({ id: OTHER, name: "另一个项目" }).ok).toBe(
    true,
  );
  return h;
}

function post(h: WebHarness, path: string, body: unknown, cookie?: string) {
  return call(h.port, path, {
    method: "POST",
    body: JSON.stringify(body),
    headers: {
      "content-type": "application/json",
      origin: `http://127.0.0.1:${h.port}`,
    },
    ...(cookie === undefined ? {} : { cookie }),
  });
}
const cookieOf = (response: { headers: Record<string, unknown> }) =>
  String(response.headers["set-cookie"]).split(";")[0] ?? "";
const owner = async (h: WebHarness) =>
  cookieOf(await post(h, "/api/login", { password: OWNER_PASSWORD }));

interface Summary {
  readonly id: string;
  readonly name: string;
  readonly builtin: boolean;
  readonly version: number;
  readonly status: string;
  readonly projects: readonly string[];
}
interface Detail extends Summary {
  readonly versions: readonly {
    readonly version: number;
    readonly origin: { readonly kind: string };
    readonly content: { readonly name: string } & Record<string, unknown>;
  }[];
}

test("three ways to create, each listed and shown with its source", async () => {
  const h = await start();
  const admin = await owner(h);

  const listed = await call(h.port, "/api/project-templates", {
    cookie: admin,
  });
  expect(listed.status).toBe(200);
  const view = listed.json as {
    templates: Summary[];
    default_roles: { role_id: string; source: string }[];
    harnesses: string[];
  };
  expect(view.templates).toEqual([
    expect.objectContaining({
      id: "general",
      name: "通用",
      builtin: true,
      version: 1,
      status: "active",
    }),
  ]);
  expect(view.default_roles.length).toBeGreaterThan(0);
  expect(view.default_roles.every((r) => r.source === "default_pack")).toBe(
    true,
  );
  expect(view.harnesses).toContain("codex");

  const blank = await post(
    h,
    "/api/project-templates",
    { id: "blank-one", name: "空白一号", source: { kind: "blank" } },
    admin,
  );
  expect(blank.status).toBe(200);
  expect((blank.json as { template: Detail }).template).toMatchObject({
    id: "blank-one",
    name: "空白一号",
    builtin: false,
    version: 1,
    status: "active",
    versions: [{ version: 1, origin: { kind: "blank" } }],
  });

  const copy = await post(
    h,
    "/api/project-templates",
    { id: "copy-one", source: { kind: "template", id: "general" } },
    admin,
  );
  expect(copy.status).toBe(200);
  expect((copy.json as { template: Detail }).template).toMatchObject({
    name: "通用（副本）",
    versions: [{ origin: { kind: "template" } }],
  });

  const saved = await post(
    h,
    "/api/project-templates",
    { id: "from-web", source: { kind: "project", project_id: OTHER } },
    admin,
  );
  expect(saved.status).toBe(200);
  const fromProject = saved.json as { template: Detail; notes: string[] };
  expect(fromProject.template).toMatchObject({
    name: "另一个项目",
    versions: [{ origin: { kind: "project" } }],
  });
  // No checkout to read the check workflow from: the generic commands stay.
  expect(fromProject.notes).toEqual([expect.stringContaining("沿用通用命令")]);

  const again = await call(h.port, "/api/project-templates", {
    cookie: admin,
  });
  expect(
    (again.json as { templates: Summary[] }).templates.map((t) => [
      t.id,
      t.builtin,
    ]),
  ).toEqual([
    ["general", true],
    ["blank-one", false],
    ["copy-one", false],
    ["from-web", false],
  ]);
  const shown = await call(h.port, "/api/project-templates/copy-one", {
    cookie: admin,
  });
  expect(shown.status).toBe(200);
  expect((shown.json as Detail).versions[0]?.content).toMatchObject({
    name: "通用（副本）",
    machines: ["local"],
  });

  const duplicate = await post(
    h,
    "/api/project-templates",
    { id: "copy-one", source: { kind: "blank" } },
    admin,
  );
  expect(duplicate.status).toBe(409);
  expect(JSON.stringify(duplicate.json)).toContain("已存在");
});

test("an edit saves the next version and keeps the history; the built-in one only copies", async () => {
  const h = await start();
  const admin = await owner(h);
  await post(
    h,
    "/api/project-templates",
    { id: "team", source: { kind: "template", id: "general" } },
    admin,
  );
  const first = projectTemplateVersion(h.store, "team");
  const edited = await post(
    h,
    "/api/project-templates/team/update",
    {
      content: { ...first.content, name: "团队", machines: ["local", "gs66"] },
      expected_version: 1,
    },
    admin,
  );
  expect(edited.status).toBe(200);
  const detail = edited.json as Detail;
  expect(detail).toMatchObject({ name: "团队", version: 2 });
  expect(detail.versions.map((v) => [v.version, v.origin.kind])).toEqual([
    [1, "template"],
    [2, "edit"],
  ]);
  expect(detail.versions[0]?.content.name).toBe("通用（副本）");

  // Someone saved meanwhile: the stale form is refused, nothing written.
  const stale = await post(
    h,
    "/api/project-templates/team/update",
    { content: { ...first.content, name: "旧表单" }, expected_version: 1 },
    admin,
  );
  expect(stale.status).toBe(409);
  expect(JSON.stringify(stale.json)).toContain("已有新版本 2");
  // The domain's checks decide, as for `project-template update --file`.
  const invalid = await post(
    h,
    "/api/project-templates/team/update",
    { content: { ...first.content, machines: [] }, expected_version: 2 },
    admin,
  );
  expect(invalid.status).toBe(409);
  expect(JSON.stringify(invalid.json)).toContain("machines");
  expect(projectTemplateVersion(h.store, "team").version).toBe(2);

  const builtin = await post(
    h,
    "/api/project-templates/general/update",
    { content: first.content, expected_version: 1 },
    admin,
  );
  expect(builtin.status).toBe(409);
  expect(JSON.stringify(builtin.json)).toContain("内置模板不能修改");
});

test("a switched-off template leaves the new-project choices until switched on", async () => {
  const h = await start();
  const admin = await owner(h);
  await post(
    h,
    "/api/project-templates",
    { id: "team", source: { kind: "blank" } },
    admin,
  );
  const choices = async () =>
    (
      (await call(h.port, "/api/project-template-choices", { cookie: admin }))
        .json as { templates: Summary[] }
    ).templates.map((t) => t.id);
  expect(await choices()).toEqual(["general", "team"]);

  const off = await post(
    h,
    "/api/project-templates/team/deactivate",
    {},
    admin,
  );
  expect(off.status).toBe(200);
  expect(off.json).toMatchObject({ id: "team", status: "inactive" });
  expect(await choices()).toEqual(["general"]);

  const on = await post(h, "/api/project-templates/team/activate", {}, admin);
  expect(on.json).toMatchObject({ status: "active" });
  expect(await choices()).toEqual(["general", "team"]);

  const builtin = await post(
    h,
    "/api/project-templates/general/deactivate",
    {},
    admin,
  );
  expect(builtin.status).toBe(409);
});

test("only the administrator's session reaches the templates", async () => {
  const h = await start();
  const admin = await owner(h);
  const by = (
    await post(h, "/api/members/invitations", { role: "member" }, admin)
  ).json as { token: string };
  expect(by.token).toEqual(expect.any(String));
  const joined = await post(h, "/api/invitations/accept", {
    token: by.token,
    name: "LISI",
    login: "lisi",
    password: PASSWORD,
  });
  const member = cookieOf(joined);
  expect((joined.json as { member_id: MemberId }).member_id).toBeTruthy();

  for (const [method, path] of [
    ["GET", "/api/project-templates"],
    ["GET", "/api/project-templates/general"],
    ["GET", "/api/project-template-choices"],
  ] as const)
    expect(
      (await call(h.port, path, { method, cookie: member })).status,
      path,
    ).toBe(403);
  const create = await post(
    h,
    "/api/project-templates",
    { id: "sneak", source: { kind: "blank" } },
    member,
  );
  expect(create.status).toBe(403);
  expect(
    (await call(h.port, "/api/project-templates", {})).status,
  ).toBeGreaterThanOrEqual(401);
  // Nothing was written by the refused session.
  const listed = await call(h.port, "/api/project-templates", {
    cookie: admin,
  });
  expect(
    (listed.json as { templates: Summary[] }).templates.map((t) => t.id),
  ).toEqual(["general"]);
});
