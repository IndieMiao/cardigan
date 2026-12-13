/**
 * C-988 (ADR 0013 §3.2, §4.6, §6–§8): project grants over HTTP. A member or
 * observer sees only granted projects, every other project (and an unknown
 * one) answers the same 403, cross-project reads treat ungranted projects as
 * absent, administrator routes stay the administrator's, members handle
 * ordinary items and are refused the administrator-only ones, observers only
 * read, and a demotion or a revoked grant applies on the next request.
 */

import { request as httpRequest } from "node:http";
import type {
  CardId,
  Decision,
  DecisionId,
  Employee,
  MemberId,
  ProjectGrantInput,
  ProjectId,
} from "@cardigan/domain";
import { updateMember } from "@cardigan/domain";
import {
  issueMemberInvitation,
  persistMemberEffect,
  setMemberProjectGrants,
} from "@cardigan/store";
import { afterEach, expect, test } from "vitest";
import { call, type WebHarness, webHarness } from "../../test-support/web.js";
import { project_id, seedWebProject } from "../../test-support/web-data.js";
import { executionCapacity } from "./execution-capacity.js";

const OWNER_PASSWORD = "owner password long enough";
const PASSWORD = "member password long enough";
const OTHER = "other-project" as ProjectId;
const host = { kind: "human" } as const;
const harnesses: WebHarness[] = [];
afterEach(async () => {
  for (const harness of harnesses.splice(0)) await harness.close();
});

/** The seeded project plus a second project `OTH` with card C-7. */
async function start(): Promise<WebHarness> {
  const h = await webHarness({
    password: OWNER_PASSWORD,
    allowMembers: true,
    overrides: { loginFailureDelayMs: 1 },
    stream: { pollMs: 10, heartbeatMs: 1_000, sessionCheckMs: 20 },
  });
  harnesses.push(h);
  seedWebProject(h.store, h.dataDir);
  expect(h.store.createProject({ id: OTHER, code: "OTH" }).ok).toBe(true);
  h.store.uow.run((tx) => {
    const card = tx.cards.get(project_id, "C-1" as CardId);
    if (!card) throw new Error("missing fixture");
    tx.cards.put(OTHER, {
      ...card,
      id: "C-7" as CardId,
      project_id: OTHER,
      title: "Secret plan",
    });
  });
  return h;
}

const json = (h: WebHarness) => ({
  "content-type": "application/json",
  origin: `http://127.0.0.1:${h.port}`,
});
function post(
  h: WebHarness,
  path: string,
  body: unknown,
  cookie?: string,
  key?: string,
) {
  return call(h.port, path, {
    method: "POST",
    body: JSON.stringify(body),
    headers: { ...json(h), ...(key ? { "idempotency-key": key } : {}) },
    ...(cookie === undefined ? {} : { cookie }),
  });
}
const get = (h: WebHarness, path: string, cookie: string) =>
  call(h.port, path, { cookie });
const cookieOf = (response: { headers: Record<string, unknown> }) =>
  String(response.headers["set-cookie"]).split(";")[0] ?? "";
const p = (suffix: string) => `/api/projects/${project_id}${suffix}`;

async function join(
  h: WebHarness,
  login: string,
  role: "member" | "observer",
  grants: readonly ProjectGrantInput[],
) {
  const { token } = h.store.memberAccounts((db, now) =>
    issueMemberInvitation(db, host, { role, grants }, now),
  );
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
const owner = async (h: WebHarness) =>
  cookieOf(await post(h, "/api/login", { password: OWNER_PASSWORD }));
const grantHere = [{ project_id, role: "member" as const }];

function addDecision(h: WebHarness, id: string, extra: Partial<Decision>) {
  h.store.uow.run((tx) => {
    const base = tx.decisions.get(project_id, "D-1" as DecisionId);
    if (!base) throw new Error("missing fixture");
    tx.decisions.put(project_id, {
      ...base,
      id: id as DecisionId,
      key: id as DecisionId,
      ...extra,
    });
  });
}

test("a member sees only granted projects; an unknown and an ungranted project answer the same 403", async () => {
  const h = await start();
  const alice = await join(h, "alice", "member", grantHere);
  expect((await get(h, "/api/me", alice.cookie)).json).toMatchObject({
    role: "member",
    projects: [{ id: project_id, role: "member" }],
  });
  expect(
    (
      (await get(h, "/api/projects", alice.cookie)).json as {
        projects: { id: string }[];
      }
    ).projects.map((x) => x.id),
  ).toEqual([project_id]);
  expect((await get(h, p("/cards"), alice.cookie)).status).toBe(200);
  for (const path of [
    `/api/projects/${OTHER}/cards`,
    `/api/projects/${OTHER}/cards/C-7`,
    `/api/projects/${OTHER}/needs-you`,
    `/api/projects/${OTHER}/stream`,
    "/api/projects/nope/cards",
  ]) {
    const response = await get(h, path, alice.cookie);
    expect(response.status, path).toBe(403);
    expect(response.json, path).toEqual({
      error: { code: "project_forbidden", message: "无权访问该项目" },
    });
  }
  const written = await post(
    h,
    `/api/projects/${OTHER}/cards/C-7/comments`,
    { body: "越权" },
    alice.cookie,
  );
  expect(written.status).toBe(403);
  expect(written.json).toMatchObject({ error: { code: "project_forbidden" } });
  // A member without any grant sees no project at all.
  const nobody = await join(h, "nobody", "member", []);
  expect((await get(h, "/api/projects", nobody.cookie)).json).toEqual({
    projects: [],
  });
  expect((await get(h, p("/cards"), nobody.cookie)).status).toBe(403);
  // The administrator sees every project; an unknown one is still 404.
  const admin = await owner(h);
  expect((await get(h, "/api/me", admin)).json).toMatchObject({
    projects: null,
  });
  expect(
    ((await get(h, "/api/projects", admin)).json as { projects: unknown[] })
      .projects,
  ).toHaveLength(2);
  expect((await get(h, "/api/projects/nope/cards", admin)).status).toBe(404);
});

test("full numbers of an ungranted project read as nonexistent in card details and lookups", async () => {
  const h = await start();
  const code = h.store.projectCode(project_id);
  h.store.uow.run((tx) => {
    const entry = tx.timeline.list(project_id).find((e) => e.card_id === "C-1");
    if (!entry) throw new Error("missing fixture entry");
    tx.timeline.put(project_id, { ...entry, body: "见 OTH-C-7 和 OTH-C-99" });
  });
  const alice = await join(h, "alice", "member", grantHere);
  const admin = await owner(h);
  const refs = async (cookie: string) =>
    (
      (await get(h, p("/cards/C-1"), cookie)).json as {
        timeline: { body: string; references: Record<string, unknown>[] }[];
      }
    ).timeline.find((e) => e.body.startsWith("见 OTH-C-7"))?.references;
  const absent = (id: string, local_id: string) => ({
    kind: "card",
    id,
    local_id,
    exists: false,
    status: null,
  });
  // The member cannot tell OTH-C-7 (exists) from OTH-C-99 (does not).
  expect(await refs(alice.cookie)).toEqual([
    absent("OTH-C-7", "C-7"),
    absent("OTH-C-99", "C-99"),
  ]);
  expect(await refs(admin)).toEqual([
    expect.objectContaining({
      id: "OTH-C-7",
      exists: true,
      project_id: OTHER,
      card_id: "C-7",
    }),
    absent("OTH-C-99", "C-99"),
  ]);
  const resolve = (cookie: string, id: string) =>
    get(h, `/api/refs/resolve?id=${encodeURIComponent(id)}`, cookie);
  expect((await resolve(alice.cookie, "OTH-C-7")).json).toEqual({
    reference: null,
  });
  expect((await resolve(admin, "OTH-C-7")).json).toMatchObject({
    reference: { id: "OTH-C-7", exists: true, project_id: OTHER },
  });
  expect((await resolve(alice.cookie, `${code}-C-1`)).json).toMatchObject({
    reference: { exists: true, project_id },
  });
});

test("C-990: a member manages only their own Feishu binding", async () => {
  const h = await start();
  const alice = await join(h, "alice", "member", grantHere);
  const admin = await owner(h);
  const db = h.store.database;
  db.prepare(
    "INSERT OR REPLACE INTO feishu_runtime(id,scope,state,heartbeat) VALUES(1,'fixture','connected',?)",
  ).run(Date.now());
  expect((await get(h, "/api/me/feishu", alice.cookie)).json).toMatchObject({
    state: "connected",
    bound: false,
  });
  // The member is taken from the session; a member named in the body is refused.
  expect(
    (
      await post(
        h,
        "/api/me/feishu",
        { action: "code", member_id: "M-1" },
        alice.cookie,
      )
    ).status,
  ).toBe(400);
  const issued = await post(
    h,
    "/api/me/feishu",
    { action: "code" },
    alice.cookie,
  );
  expect(issued.status).toBe(200);
  expect((issued.json as { code: string }).code).toMatch(/^[a-f0-9]{32}$/u);
  expect(
    db.prepare("SELECT member FROM feishu_codes ORDER BY member").all(),
  ).toEqual([{ member: alice.member_id }]);
  // Both people hold their own pending code at the same time.
  expect(
    (await post(h, "/api/me/feishu", { action: "code" }, admin)).status,
  ).toBe(200);
  expect(
    db
      .prepare("SELECT member FROM feishu_codes ORDER BY member")
      .all()
      .map((r) => r.member),
  ).toHaveLength(2);
  // Alice's unbinding touches only her own rows.
  expect(
    (await post(h, "/api/me/feishu", { action: "unbind" }, alice.cookie))
      .status,
  ).toBe(200);
  expect(
    db
      .prepare("SELECT member FROM feishu_codes")
      .all()
      .map((r) => r.member),
  ).not.toContain(alice.member_id);
  expect(db.prepare("SELECT count(*) AS n FROM feishu_codes").get()?.n).toBe(1);
});

test("administrator routes stay the administrator's for a granted member", async () => {
  const h = await start();
  const alice = await join(h, "alice", "member", grantHere);
  for (const path of [
    "/api/shared-files",
    "/api/offsite",
    "/api/process-health",
    "/api/feishu-settings",
    "/api/launch-settings",
    "/api/unknown-global-route",
  ]) {
    const response = await get(h, path, alice.cookie);
    expect(response.status, path).toBe(403);
    expect(response.json, path).toMatchObject({
      error: { code: "owner_required" },
    });
  }
  expect((await get(h, "/api/run-mode", alice.cookie)).status).toBe(200);
  expect(
    (await post(h, "/api/run-mode", { mode: "paused" }, alice.cookie)).status,
  ).toBe(403);
  for (const path of [
    "/machines",
    "/worker-wizards",
    "/execution/diagnostics",
    "/memory/layers",
    "/memory?layer=global",
  ]) {
    const response = await get(h, p(path), alice.cookie);
    expect(response.status, path).toBe(403);
  }
  // This project's memory and capability guides are readable.
  expect((await get(h, p("/memory"), alice.cookie)).status).toBe(200);
  expect((await get(h, p("/capability-guides"), alice.cookie)).status).toBe(
    200,
  );
  const before = h.store.uow.read((tx) =>
    JSON.stringify(tx.cards.get(project_id, "C-1" as CardId)),
  );
  for (const [path, body] of [
    ["/preferences", { auto_merge: true }],
    ["/cards/C-1/cancel", { reason: "x" }],
    ["/cards/C-1/sensitive", { sensitive: true, reason: "x" }],
    ["/cards/C-1/merge-window", { start: "00:00", end: "01:00" }],
    ["/cards/C-1/recheck-merge", {}],
    ["/human-actions/H-1/reassign", { executor: "operator", reason: "x" }],
  ] as const) {
    const response = await post(h, p(path), body, alice.cookie, `k-${path}`);
    expect(response.status, path).toBe(403);
  }
  expect(
    h.store.uow.read((tx) =>
      JSON.stringify(tx.cards.get(project_id, "C-1" as CardId)),
    ),
  ).toBe(before);
});

test("a member handles ordinary items; administrator-only ones are shown, not actionable, and refused", async () => {
  const h = await start();
  addDecision(h, "Q-50", { category: "spending" });
  addDecision(h, "Q-51", {});
  const alice = await join(h, "alice", "member", grantHere);
  const comment = await post(
    h,
    p("/cards/C-1/comments"),
    { body: "成员的评论" },
    alice.cookie,
  );
  expect(comment.status).toBe(200);
  expect(
    h.store.uow
      .read((tx) => tx.timeline.list(project_id))
      .find((e) => e.body === "成员的评论")?.author,
  ).toBe(`human:${alice.member_id}`);
  const needs = (await get(h, p("/needs-you"), alice.cookie)).json as {
    decisions: {
      id: string;
      actionable: boolean;
      admin_only_reason: string | null;
      admin_only_text: string | null;
    }[];
    human_actions: { id: string; actionable: boolean }[];
    viewer_role: string;
  };
  expect(needs.viewer_role).toBe("member");
  expect(needs.decisions.find((q) => q.id === "D-1")).toMatchObject({
    actionable: true,
    admin_only_reason: null,
  });
  expect(needs.decisions.find((q) => q.id === "Q-50")).toMatchObject({
    actionable: false,
    admin_only_reason: "high_risk_category",
    admin_only_text: expect.stringContaining("管理员"),
  });
  expect(needs.human_actions.find((a) => a.id === "H-1")?.actionable).toBe(
    true,
  );
  const counts = (await get(h, p("/needs-you/counts"), alice.cookie)).json as {
    total_pending: number;
  };
  // D-1, Q-51 and H-1 are the member's; Q-50 is not counted.
  expect(counts.total_pending).toBe(3);

  const refused = await post(
    h,
    p("/decisions/Q-50/resolve"),
    { option: "ship" },
    alice.cookie,
    "alice-d2",
  );
  expect(refused.status).toBe(403);
  expect(
    h.store.uow.read((tx) => tx.decisions.get(project_id, "Q-50" as DecisionId))
      ?.status,
  ).toBe("open");
  const answered = await post(
    h,
    p("/decisions/Q-51/resolve"),
    { option: "wait" },
    alice.cookie,
    "alice-q51",
  );
  expect(answered.status).toBe(200);
  expect(
    h.store.uow.read((tx) => tx.decisions.get(project_id, "Q-51" as DecisionId))
      ?.resolution?.resolved_by,
  ).toBe(`human:${alice.member_id}`);
  const done = await post(
    h,
    p("/human-actions/H-1/complete"),
    { text: "已完成" },
    alice.cookie,
    "alice-h1",
  );
  expect(done.status).toBe(200);
  // The administrator sees the same rows without an `actionable` field.
  const admin = await owner(h);
  const ownerNeeds = (await get(h, p("/needs-you"), admin)).json as {
    decisions: Record<string, unknown>[];
  };
  expect(ownerNeeds.decisions.find((q) => q.id === "Q-50")).toMatchObject({
    admin_only_reason: "high_risk_category",
  });
  expect(
    ownerNeeds.decisions.find((q) => q.id === "Q-50")?.actionable,
  ).toBeUndefined();
});

test("an observer reads but writes nothing and has nothing pending", async () => {
  const h = await start();
  addDecision(h, "Q-51", {});
  const olive = await join(h, "olive", "observer", [
    { project_id, role: "observer" },
  ]);
  for (const path of ["/cards", "/cards/C-1", "/activity", "/snapshot"])
    expect((await get(h, p(path), olive.cookie)).status, path).toBe(200);
  const needs = (await get(h, p("/needs-you"), olive.cookie)).json as {
    decisions: { actionable: boolean }[];
    human_actions: { actionable: boolean }[];
  };
  expect(needs.decisions.length).toBeGreaterThan(0);
  expect(
    [...needs.decisions, ...needs.human_actions].every(
      (row) => row.actionable === false,
    ),
  ).toBe(true);
  const counts = (await get(h, p("/needs-you/counts"), olive.cookie)).json as {
    total_pending: number;
    tabs: Record<string, { attention: number }>;
  };
  expect(counts.total_pending).toBe(0);
  expect(counts.tabs.decisions?.attention).toBe(0);
  expect(counts.tabs.actions?.attention).toBe(0);
  const cards = (await get(h, p("/cards?filter=needs_me"), olive.cookie))
    .json as { counts: { needs_me: number }; cards: unknown[] };
  expect(cards.counts.needs_me).toBe(0);
  for (const [path, body] of [
    ["/cards/C-1/comments", { body: "观察者" }],
    ["/decisions/Q-51/resolve", { option: "wait" }],
    ["/human-actions/H-1/complete", { text: "x" }],
    ["/cards", { template_id: "dev", title: "x", goal: "x" }],
  ] as const) {
    const response = await post(h, p(path), body, olive.cookie, `o-${path}`);
    expect(response.status, path).toBe(403);
  }
  expect(
    h.store.uow
      .read((tx) => tx.timeline.list(project_id))
      .some((e) => e.body === "观察者"),
  ).toBe(false);
});

test("a global demotion and a revoked grant apply on the next request; the stream closes", async () => {
  const h = await start();
  const alice = await join(h, "alice", "member", grantHere);
  expect(
    (await post(h, p("/cards/C-1/comments"), { body: "降级前" }, alice.cookie))
      .status,
  ).toBe(200);
  // Global member → observer; the grant row still says member (ADR §3.2).
  h.store.uow.run((tx) => {
    const result = updateMember(
      tx.members.list(),
      host,
      alice.member_id,
      { role: "observer" },
      { clock: { now: () => new Date().toISOString() }, ids: tx.global_ids },
    );
    if (!result.ok) throw new Error(result.error.message);
    persistMemberEffect(tx, result.value);
  });
  expect(h.store.sessionGrants(alice.member_id)).toEqual([
    expect.objectContaining({ project_id, role: "member" }),
  ]);
  expect((await get(h, "/api/me", alice.cookie)).json).toMatchObject({
    projects: [{ id: project_id, role: "observer" }],
  });
  const after = await post(
    h,
    p("/cards/C-1/comments"),
    { body: "降级后" },
    alice.cookie,
  );
  expect(after.status).toBe(403);
  const needs = (await get(h, p("/needs-you"), alice.cookie)).json as {
    decisions: { actionable: boolean }[];
  };
  expect(needs.decisions.every((q) => q.actionable === false)).toBe(true);

  // Revoking the grant ends an open stream and closes the project.
  const bob = await join(h, "bob", "member", grantHere);
  const ended = new Promise<void>((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: h.port,
        path: p("/stream"),
        headers: { cookie: bob.cookie },
      },
      (res) => {
        expect(res.statusCode).toBe(200);
        res.resume();
        res.on("end", () => resolve());
        res.on("error", reject);
        h.store.memberAccounts((db, now) =>
          setMemberProjectGrants(db, host, bob.member_id, [], now),
        );
      },
    );
    req.on("error", reject);
    req.end();
  });
  await ended;
  expect((await get(h, p("/cards"), bob.cookie)).status).toBe(403);
  const audit = h.store.uow
    .read((tx) => tx.global_events.listAfter(0))
    .filter((e) => e.type === "member_grants_changed");
  expect(audit.at(-1)).toMatchObject({
    payload: {
      member_id: bob.member_id,
      before: [{ project_id, role: "member" }],
      after: [],
    },
  });
});

test("the employee list shows a member names, avatars, titles and granted projects only", async () => {
  const h = await start();
  h.store.uow.run((tx) =>
    tx.employees.put({
      id: "E-13",
      name: "Guan Yu",
      title: "Coder",
      bio: "Private notes",
      avatar: null,
      role_id: "coder",
      launch_profile_ref: null,
      projects: [project_id, OTHER],
      status: "active",
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    } as Employee),
  );
  const alice = await join(h, "alice", "member", grantHere);
  const list = (await get(h, p("/employees/options"), alice.cookie)).json as {
    employees: Record<string, unknown>[];
    library?: unknown;
    roles?: unknown;
  };
  expect(list.employees.length).toBeGreaterThan(0);
  for (const employee of list.employees) {
    expect(Object.keys(employee).sort()).toEqual([
      "avatar",
      "id",
      "name",
      "projects",
      "title",
    ]);
    expect(employee.projects).not.toContain(OTHER);
  }
  expect(list.library).toBeUndefined();
  expect(list.roles).toBeUndefined();
  expect(
    (await post(h, p("/employees"), { name: "x" }, alice.cookie)).status,
  ).toBe(403);
});

test("execution capacity names only granted holder projects", async () => {
  const h = await start();
  const now = new Date().toISOString();
  const later = new Date(Date.now() + 3_600_000).toISOString();
  h.store.database
    .prepare(
      "INSERT INTO machine_resource_leases (generation, machine, resource, project, starts_at, ends_at, endpoints, source) VALUES ('rsv-1', 'local', 'android.emulator', ?, ?, ?, '[]', 'human')",
    )
    .run(OTHER, now, later);
  const details = (visible?: ReadonlySet<string>) =>
    executionCapacity(
      h.store,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      project_id,
      now,
      visible,
    ).agents.flatMap((a) => ("lease_details" in a ? a.lease_details : []));
  expect(details().join("\n")).toContain(`项目 ${OTHER}`);
  const member = details(new Set([project_id])).join("\n");
  expect(member).toContain("其它项目");
  expect(member).not.toContain(OTHER);
});
