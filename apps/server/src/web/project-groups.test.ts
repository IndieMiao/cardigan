/**
 * C-1106: the Workbench project groups API. The administrator lists, sets
 * and clears groups with the store functions the CLI uses; members, signed
 * out callers and Agent Tokens are refused and write nothing.
 */
import type { ProjectId } from "@cardigan/domain";
import { afterEach, expect, test } from "vitest";
import { call, type WebHarness, webHarness } from "../../test-support/web.js";

const OWNER_PASSWORD = "owner password long enough";
const PASSWORD = "member password long enough";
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
  for (const [id, code] of [
    ["fnk-app", "FNKA"],
    ["fuenke", "FNKD"],
    ["solo", "SOLO"],
  ])
    expect(
      h.store.createProject({ id: id as ProjectId, code, name: id }).ok,
    ).toBe(true);
  return h;
}

function send(
  h: WebHarness,
  method: string,
  path: string,
  body: unknown,
  cookie?: string,
) {
  return call(h.port, path, {
    method,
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
  cookieOf(await send(h, "POST", "/api/login", { password: OWNER_PASSWORD }));

interface View {
  readonly groups: readonly {
    readonly name: string;
    readonly projects: readonly { id: string; code: string | null }[];
  }[];
  readonly projects: readonly { id: string; group: string | null }[];
}

test("the administrator sets, lists and clears a project group", async () => {
  const h = await start();
  const admin = await owner(h);
  const empty = await call(h.port, "/api/project-groups", { cookie: admin });
  expect(empty.status).toBe(200);
  expect((empty.json as View).groups).toEqual([]);

  const set = await send(
    h,
    "PUT",
    "/api/project-groups/FNK",
    { projects: ["fuenke", "fnk-app"] },
    admin,
  );
  expect(set.status).toBe(200);
  const view = set.json as View;
  expect(view.groups).toEqual([
    expect.objectContaining({
      name: "FNK",
      projects: [
        { id: "fnk-app", code: "FNKA", name: "fnk-app" },
        { id: "fuenke", code: "FNKD", name: "fuenke" },
      ],
    }),
  ]);
  expect(view.projects).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: "fnk-app", group: "FNK" }),
      expect.objectContaining({ id: "solo", group: null }),
    ]),
  );
  expect(h.store.projectGroupOf("fuenke" as ProjectId)?.name).toBe("FNK");

  // One group per project; the refusal names the reason.
  const taken = await send(
    h,
    "PUT",
    "/api/project-groups/OTHER",
    { projects: ["solo", "fuenke"] },
    admin,
  );
  expect(taken.status).toBe(409);
  expect(JSON.stringify(taken.json)).toContain("已在项目组 FNK");
  expect(
    (
      await send(
        h,
        "PUT",
        "/api/project-groups/FNK",
        { projects: ["fnk-app"], extra: 1 },
        admin,
      )
    ).status,
  ).toBe(400);

  const cleared = await send(h, "DELETE", "/api/project-groups/FNK", {}, admin);
  expect(cleared.status).toBe(200);
  expect((cleared.json as View).groups).toEqual([]);
  expect(
    (await send(h, "DELETE", "/api/project-groups/FNK", {}, admin)).status,
  ).toBe(404);
});

test("members, signed-out callers and Bearer tokens are refused and write nothing", async () => {
  const h = await start();
  const admin = await owner(h);
  const invite = (
    await send(h, "POST", "/api/members/invitations", { role: "member" }, admin)
  ).json as { token: string };
  const member = cookieOf(
    await send(h, "POST", "/api/invitations/accept", {
      token: invite.token,
      name: "LISI",
      login: "lisi",
      password: PASSWORD,
    }),
  );
  expect(
    (await call(h.port, "/api/project-groups", { cookie: member })).status,
  ).toBe(403);
  for (const [method, cookie] of [
    ["PUT", member],
    ["PUT", undefined],
    ["DELETE", member],
  ] as const) {
    const refused = await send(
      h,
      method,
      "/api/project-groups/FNK",
      { projects: ["fnk-app", "fuenke"] },
      cookie,
    );
    expect(
      refused.status,
      `${method} ${cookie ? "member" : "none"}`,
    ).toBeGreaterThanOrEqual(401);
    expect(refused.status).toBeLessThan(500);
  }
  const bearer = await call(h.port, "/api/project-groups", {
    headers: { authorization: "Bearer synthetic-agent-token" },
  });
  expect(bearer.status).toBeGreaterThanOrEqual(401);
  expect(h.store.projectGroupOf("fnk-app" as ProjectId)).toBeUndefined();
});
