/**
 * C-989: the members page API. The administrator lists members with their
 * grants and last sign-in, issues invitation links, changes roles and grants,
 * deactivates and restores; every route answers 403 to anyone else, and the
 * member commands of C-986 / C-988 keep their own rules.
 */
import type { MemberId, ProjectId } from "@cardigan/domain";
import { issueMemberInvitation } from "@cardigan/store";
import { afterEach, expect, test } from "vitest";
import { call, type WebHarness, webHarness } from "../../test-support/web.js";
import { project_id, seedWebProject } from "../../test-support/web-data.js";
import { requestRoute } from "./http.js";

const OWNER_PASSWORD = "owner password long enough";
const PASSWORD = "member password long enough";
const OTHER = "other-project" as ProjectId;
const harnesses: WebHarness[] = [];
afterEach(async () => {
  for (const harness of harnesses.splice(0)) await harness.close();
});

async function start(allowMembers = true): Promise<WebHarness> {
  const h = await webHarness({
    password: OWNER_PASSWORD,
    allowMembers,
    overrides: { loginFailureDelayMs: 1 },
  });
  harnesses.push(h);
  seedWebProject(h.store, h.dataDir);
  expect(h.store.createProject({ id: OTHER, code: "OTH" }).ok).toBe(true);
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

async function join(h: WebHarness, token: string, login: string) {
  const response = await post(h, "/api/invitations/accept", {
    token,
    name: login.toUpperCase(),
    login,
    password: PASSWORD,
  });
  expect(response.status).toBe(200);
  return {
    cookie: cookieOf(response),
    member_id: (response.json as { member_id: MemberId }).member_id,
  };
}

interface Row {
  readonly id: string;
  readonly role: string;
  readonly status: string;
  readonly login: string | null;
  readonly last_login_at: string | null;
  readonly grants: readonly { project_id: string; role: string }[] | null;
}

test("the administrator invites, changes the role and grants, deactivates and restores", async () => {
  const h = await start();
  const admin = await owner(h);

  const invited = await post(
    h,
    "/api/members/invitations",
    { role: "member", grants: [{ project_id, role: "member" }], hours: 24 },
    admin,
  );
  expect(invited.status).toBe(200);
  const link = invited.json as {
    id: string;
    token: string;
    expires_at: string;
    grants: unknown;
  };
  expect(link).toMatchObject({
    id: "INV-1",
    role: "member",
    grants: [{ project_id, role: "member" }],
  });
  expect(Date.parse(link.expires_at)).toBeGreaterThan(Date.now());
  const { member_id } = await join(h, link.token, "lisi");

  const listed = await call(h.port, "/api/members", { cookie: admin });
  expect(listed.status).toBe(200);
  const view = listed.json as {
    members: Row[];
    projects: { id: string; name: string }[];
  };
  expect(view.projects.map((p) => p.id)).toEqual(
    expect.arrayContaining([project_id, OTHER]),
  );
  expect(view.members.find((m) => m.role === "owner")).toMatchObject({
    grants: null,
    status: "active",
  });
  const row = view.members.find((m) => m.id === member_id);
  expect(row).toMatchObject({
    role: "member",
    login: "lisi",
    status: "active",
    grants: [{ project_id, role: "member" }],
  });
  expect(row?.last_login_at).toEqual(expect.any(String));

  const granted = await post(
    h,
    `/api/members/${member_id}/grants`,
    {
      grants: [
        { project_id, role: "member" },
        { project_id: OTHER, role: "observer" },
      ],
    },
    admin,
  );
  expect(granted.status).toBe(200);
  expect((granted.json as Row).grants).toEqual([
    { project_id: OTHER, role: "observer" },
    { project_id, role: "member" },
  ]);

  const demoted = await post(
    h,
    `/api/members/${member_id}/role`,
    { role: "observer" },
    admin,
  );
  expect(demoted.status).toBe(200);
  expect(demoted.json).toMatchObject({ id: member_id, role: "observer" });

  const stopped = await post(
    h,
    `/api/members/${member_id}/deactivate`,
    {},
    admin,
  );
  expect(stopped.status).toBe(200);
  expect(stopped.json).toMatchObject({ status: "inactive" });
  const restored = await post(
    h,
    `/api/members/${member_id}/activate`,
    {},
    admin,
  );
  expect(restored.json).toMatchObject({ status: "active", role: "observer" });
});

test("C-1052: the project list for grants leaves out archived projects until they are restored", async () => {
  const h = await start();
  const admin = await owner(h);
  const listed = async () =>
    (
      (await call(h.port, "/api/members", { cookie: admin })).json as {
        projects: { id: string }[];
      }
    ).projects.map((p) => p.id);
  expect(await listed()).toEqual(expect.arrayContaining([project_id, OTHER]));
  expect(h.store.setProjectArchived(OTHER, new Date().toISOString()).ok).toBe(
    true,
  );
  const archived = await listed();
  expect(archived).toContain(project_id);
  expect(archived).not.toContain(OTHER);
  expect(h.store.setProjectArchived(OTHER, null).ok).toBe(true);
  expect(await listed()).toEqual(expect.arrayContaining([project_id, OTHER]));
});

test("the member commands keep their rules: errors come back with the reason", async () => {
  const h = await start();
  const admin = await owner(h);
  const ownerId = (
    (await call(h.port, "/api/members", { cookie: admin })).json as {
      members: Row[];
    }
  ).members[0]?.id;
  const demoteOwner = await post(
    h,
    `/api/members/${ownerId}/role`,
    { role: "member" },
    admin,
  );
  expect(demoteOwner.status).toBe(409);
  const stopOwner = await post(
    h,
    `/api/members/${ownerId}/deactivate`,
    {},
    admin,
  );
  expect(stopOwner.status).toBe(409);
  const unknownProject = await post(
    h,
    "/api/members/invitations",
    { role: "member", grants: [{ project_id: "nope", role: "member" }] },
    admin,
  );
  expect(unknownProject.status).toBe(400);
  expect(
    (unknownProject.json as { error: { message: string } }).error.message,
  ).toContain("不存在");
  const missing = await post(h, "/api/members/M-99/deactivate", {}, admin);
  expect(missing.status).toBe(404);
  const badShape = await post(
    h,
    "/api/members/invitations",
    { role: "owner" },
    admin,
  );
  expect(badShape.status).toBe(400);
  const ownerOnly = await post(
    h,
    "/api/members/invitations",
    { role: "observer", grants: [{ project_id, role: "member" }] },
    admin,
  );
  expect(ownerOnly.status).toBe(400);
});

test("anyone but the administrator is refused every members route", async () => {
  const h = await start();
  const { token } = h.store.memberAccounts((db, now) =>
    issueMemberInvitation(
      db,
      { kind: "human" },
      { role: "member", grants: [{ project_id, role: "member" }] },
      now,
    ),
  );
  const member = await join(h, token, "wangwu");
  for (const [method, path] of [
    ["GET", "/api/members"],
    ["POST", "/api/members/invitations"],
    ["POST", `/api/members/${member.member_id}/role`],
    ["POST", `/api/members/${member.member_id}/grants`],
    ["POST", `/api/members/${member.member_id}/deactivate`],
    ["POST", `/api/members/${member.member_id}/activate`],
  ] as const) {
    const response =
      method === "GET"
        ? await call(h.port, path, { cookie: member.cookie })
        : await post(h, path, {}, member.cookie);
    expect(response.status, path).toBe(403);
  }
  // Without a session at all: 401.
  expect((await call(h.port, "/api/members")).status).toBe(401);
});

test("the local execution mode issues no invitation links", async () => {
  const h = await start(false);
  const admin = await owner(h);
  const response = await post(
    h,
    "/api/members/invitations",
    { role: "member" },
    admin,
  );
  expect(response.status).toBe(403);
  expect((await call(h.port, "/api/members", { cookie: admin })).status).toBe(
    200,
  );
});

test("request logs name the members routes without member ids", () => {
  expect(requestRoute("/api/members")).toBe("/api/members");
  expect(requestRoute("/api/members/invitations")).toBe(
    "/api/members/invitations",
  );
  expect(requestRoute("/api/members/M-3/grants")).toBe(
    "/api/members/:id/grants",
  );
});
