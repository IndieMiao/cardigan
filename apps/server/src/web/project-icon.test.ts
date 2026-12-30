import {
  PROJECT_DEFAULT_ICONS,
  type ProjectGrantInput,
  type ProjectId,
} from "@cardigan/domain";
import { issueMemberInvitation } from "@cardigan/store";
import { afterEach, expect, test } from "vitest";
import { call, type WebHarness, webHarness } from "../../test-support/web.js";
import { project_id, seedWebProject } from "../../test-support/web-data.js";
import { requestRoute } from "./http.js";

/**
 * C-1104: `/api/projects` carries each project's icon, and only the project
 * owner may set or clear it; members, observers and Agent Tokens are
 * refused.
 */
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
  expect(h.store.createProject({ id: OTHER, code: "OTH" }).ok).toBe(true);
  return h;
}

const headers = (h: WebHarness) => ({
  "content-type": "application/json",
  origin: `http://127.0.0.1:${h.port}`,
});
const post = (
  h: WebHarness,
  path: string,
  body: unknown,
  options: { cookie?: string; headers?: Record<string, string> } = {},
) =>
  call(h.port, path, {
    method: "POST",
    body: JSON.stringify(body),
    headers: { ...headers(h), ...options.headers },
    ...(options.cookie === undefined ? {} : { cookie: options.cookie }),
  });
const cookieOf = (response: { headers: Record<string, unknown> }) =>
  String(response.headers["set-cookie"]).split(";")[0] ?? "";
const owner = async (h: WebHarness) =>
  cookieOf(await post(h, "/api/login", { password: OWNER_PASSWORD }));
async function join(
  h: WebHarness,
  login: string,
  role: "member" | "observer",
  grants: readonly ProjectGrantInput[],
) {
  const { token } = h.store.memberAccounts((db, now) =>
    issueMemberInvitation(db, { kind: "human" }, { role, grants }, now),
  );
  const response = await post(h, "/api/invitations/accept", {
    token,
    name: login.toUpperCase(),
    login,
    password: PASSWORD,
  });
  expect(response.status).toBe(200);
  return cookieOf(response);
}
const iconPath = `/api/projects/${project_id}/icon`;
const listed = async (h: WebHarness, cookie: string) =>
  (
    (await call(h.port, "/api/projects", { cookie })).json as {
      projects: { id: string; icon: string; icon_is_default: boolean }[];
    }
  ).projects;

test("projects list a distinct default icon until the owner sets one, and clearing returns to it", async () => {
  const h = await start();
  const cookie = await owner(h);
  const before = await listed(h, cookie);
  expect(before).toEqual([
    expect.objectContaining({
      id: project_id,
      code: "FIX",
      icon: PROJECT_DEFAULT_ICONS[0],
      icon_is_default: true,
    }),
    expect.objectContaining({
      id: OTHER,
      code: "OTH",
      icon: PROJECT_DEFAULT_ICONS[1],
      icon_is_default: true,
    }),
  ]);

  const set = await post(h, iconPath, { icon: "🎮" }, { cookie });
  expect(set.status).toBe(200);
  expect(set.json).toEqual({
    project: expect.objectContaining({
      id: project_id,
      icon: "🎮",
      icon_is_default: false,
    }),
  });
  expect(await listed(h, cookie)).toEqual([
    expect.objectContaining({ icon: "🎮", icon_is_default: false }),
    before[1],
  ]);

  const cleared = await post(h, iconPath, { icon: null }, { cookie });
  expect(cleared.status).toBe(200);
  expect(await listed(h, cookie)).toEqual(before);
});

test("invalid icons and malformed requests are refused without changing the icon", async () => {
  const h = await start();
  const cookie = await owner(h);
  expect((await post(h, iconPath, { icon: "🦉" }, { cookie })).status).toBe(
    200,
  );
  for (const icon of ["", "ab", "🦊🐳", "circle:red"]) {
    const response = await post(h, iconPath, { icon }, { cookie });
    expect(response.status, icon).toBe(400);
    expect(response.json, icon).toEqual({
      error: { code: "validation_failed", message: "项目图标须为单个 emoji" },
    });
  }
  for (const body of [{}, { icon: 1 }, { icon: "🦊", extra: true }]) {
    const response = await post(h, iconPath, body, { cookie });
    expect(response.status, JSON.stringify(body)).toBe(400);
  }
  expect(
    (await call(h.port, iconPath, { cookie, headers: headers(h) })).status,
  ).toBe(405);
  expect(
    (await post(h, "/api/projects/p-missing/icon", { icon: "🦊" }, { cookie }))
      .status,
  ).toBe(404);
  expect((await listed(h, cookie))[0]).toMatchObject({
    icon: "🦉",
    icon_is_default: false,
  });
});

test("members, observers, anonymous callers and Agent Tokens cannot change the icon", async () => {
  const h = await start();
  const admin = await owner(h);
  const member = await join(h, "alice", "member", [
    { project_id, role: "member" },
  ]);
  const observer = await join(h, "bob", "observer", [
    { project_id, role: "observer" },
  ]);
  // Members and observers read the icons of their projects.
  expect(await listed(h, member)).toEqual([
    expect.objectContaining({ id: project_id, icon: PROJECT_DEFAULT_ICONS[0] }),
  ]);
  for (const cookie of [member, observer]) {
    const response = await post(h, iconPath, { icon: "🦊" }, { cookie });
    expect(response.status).toBe(403);
    expect(response.json).toMatchObject({
      error: { code: "owner_required" },
    });
  }
  expect((await post(h, iconPath, { icon: "🦊" })).status).toBe(401);
  const token = h.store.issueToken({
    project_id,
    assignment_id: "A-1" as never,
    role: { role_version: 1, allowed_tools: ["whoami", "get_card"] },
  });
  const bearer = { authorization: `Bearer ${token.token}` };
  // Bearer alone, and an owner's browser that also carries one.
  const refused = await post(h, iconPath, { icon: "🦊" }, { headers: bearer });
  expect(refused.status).toBe(403);
  expect(refused.json).toEqual({
    error: { code: "unauthorized", message: "仅限人类登录会话" },
  });
  expect(
    (
      await post(
        h,
        iconPath,
        { icon: "🦊" },
        { cookie: admin, headers: bearer },
      )
    ).status,
  ).toBe(403);
  expect(h.store.getProject(project_id)?.icon).toBeUndefined();
  expect(requestRoute(iconPath)).toBe("/api/projects/:project_id/icon");
});
