/**
 * C-986 (ADR 0013 §4, §9.2): per-member login, invitation and reset links
 * over HTTP, sessions that name their member, deactivation that signs out at
 * once, and (C-988) the member routes once project grants exist.
 */
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
} from "node:http";
import type { AddressInfo } from "node:net";
import type { MemberId } from "@cardigan/domain";
import {
  deactivateMemberAccount,
  fileAvatarStore,
  issueMemberInvitation,
  issueMemberPasswordReset,
} from "@cardigan/store";
import { afterEach, expect, test } from "vitest";
import { call, type WebHarness, webHarness } from "../../test-support/web.js";
import { MAX_LOGIN_FAILURES } from "./login-limiter.js";
import { ownerSessionAuthorizer } from "./server.js";
import { serveWrite } from "./write.js";

const OWNER_PASSWORD = "owner password long enough";
const PASSWORD = "member password long enough";
const host = { kind: "human" } as const;
const harnesses: WebHarness[] = [];
afterEach(async () => {
  for (const harness of harnesses.splice(0)) await harness.close();
});

async function start(allowMembers = true): Promise<WebHarness> {
  const harness = await webHarness({
    password: OWNER_PASSWORD,
    allowMembers,
    overrides: { loginFailureDelayMs: 1 },
    stream: { pollMs: 10, heartbeatMs: 1_000, sessionCheckMs: 20 },
  });
  harnesses.push(harness);
  return harness;
}
function post(
  harness: WebHarness,
  path: string,
  body: unknown,
  cookie?: string,
) {
  return call(harness.port, path, {
    method: "POST",
    body: JSON.stringify(body),
    headers: {
      "content-type": "application/json",
      origin: `http://127.0.0.1:${harness.port}`,
    },
    ...(cookie === undefined ? {} : { cookie }),
  });
}
const cookieOf = (response: { headers: Record<string, unknown> }) =>
  String(response.headers["set-cookie"]).split(";")[0] ?? "";
function invite(harness: WebHarness, role: "member" | "observer" = "member") {
  return harness.store.memberAccounts((db, now) =>
    issueMemberInvitation(db, host, { role }, now),
  ).token;
}
async function join(harness: WebHarness, login: string, role = "member") {
  const response = await post(harness, "/api/invitations/accept", {
    token: invite(harness, role as "member"),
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
const me = async (harness: WebHarness, cookie: string) =>
  call(harness.port, "/api/me", { cookie });

test("the owner still signs in without a login name; a new login replaces the old cookie", async () => {
  const harness = await start(false);
  const first = await post(harness, "/api/login", { password: OWNER_PASSWORD });
  expect(first.status).toBe(200);
  const cookie = cookieOf(first);
  expect((await me(harness, cookie)).json).toMatchObject({
    role: "owner",
    login: "owner",
    member: { id: "M-1" },
  });
  // Signing in again with a cookie revokes the session that came with it.
  const second = await post(
    harness,
    "/api/login",
    { login: "OWNER", password: OWNER_PASSWORD },
    cookie,
  );
  expect(second.status).toBe(200);
  expect(cookieOf(second)).not.toBe(cookie);
  expect((await me(harness, cookie)).status).toBe(401);
  expect((await me(harness, cookieOf(second))).status).toBe(200);
});

test("an invitation link signs the invitee in once; unusable links fail alike", async () => {
  const harness = await start();
  const token = invite(harness, "observer");
  const accepted = await post(harness, "/api/invitations/accept", {
    token,
    name: "李四",
    login: "Li.Si",
    password: PASSWORD,
  });
  expect(accepted.status).toBe(200);
  expect(String(accepted.headers["set-cookie"])).toMatch(/HttpOnly/i);
  expect((await me(harness, cookieOf(accepted))).json).toMatchObject({
    role: "observer",
    login: "li.si",
    member: { name: "李四" },
  });
  const login = await post(harness, "/api/login", {
    login: "li.si",
    password: PASSWORD,
  });
  expect(login.status).toBe(200);
  // Used, unknown and revoked links answer the same thing.
  const reused = await post(harness, "/api/invitations/accept", {
    token,
    name: "王五",
    login: "wangwu",
    password: PASSWORD,
  });
  const unknown = await post(harness, "/api/invitations/accept", {
    token: "x".repeat(43),
    name: "王五",
    login: "wangwu",
    password: PASSWORD,
  });
  expect(reused.status).toBe(401);
  expect(unknown.status).toBe(401);
  expect(reused.json).toEqual(unknown.json);
  // A short password is refused without using up the link.
  const fresh = invite(harness);
  const short = await post(harness, "/api/invitations/accept", {
    token: fresh,
    name: "王五",
    login: "wangwu",
    password: "short",
  });
  expect(short.status).toBe(400);
  expect(
    (
      await post(harness, "/api/invitations/accept", {
        token: fresh,
        name: "王五",
        login: "wangwu",
        password: PASSWORD,
      })
    ).status,
  ).toBe(200);
});

test("two members signed in at the same time each see themselves", async () => {
  const harness = await start();
  const alice = await join(harness, "alice");
  const bob = await join(harness, "bob");
  const owner = await post(harness, "/api/login", { password: OWNER_PASSWORD });
  const views = await Promise.all(
    [alice.cookie, bob.cookie, cookieOf(owner)].map((cookie) =>
      me(harness, cookie),
    ),
  );
  expect(
    views.map((view) => (view.json as { member: { id: string } }).member.id),
  ).toEqual([alice.member_id, bob.member_id, "M-1"]);
  // A wrong password for one name never signs in as another member.
  expect(
    (
      await post(harness, "/api/login", {
        login: "alice",
        password: OWNER_PASSWORD,
      })
    ).status,
  ).toBe(401);
});

test("deactivating a member ends their session on the next request", async () => {
  const harness = await start();
  const alice = await join(harness, "alice");
  expect((await me(harness, alice.cookie)).status).toBe(200);
  harness.store.memberAccounts((db, now) =>
    deactivateMemberAccount(db, host, alice.member_id, now),
  );
  expect((await me(harness, alice.cookie)).status).toBe(401);
  expect(
    (await post(harness, "/api/login", { login: "alice", password: PASSWORD }))
      .status,
  ).toBe(401);
});

test("a reset link sets a new password and signs out the member's other sessions", async () => {
  const harness = await start();
  const alice = await join(harness, "alice");
  const bob = await join(harness, "bob");
  const reset = harness.store.memberAccounts((db, now) =>
    issueMemberPasswordReset(db, host, alice.member_id, {}, now),
  );
  const done = await post(harness, "/api/password-resets/accept", {
    token: reset.token,
    password: "a brand new password",
  });
  expect(done.status).toBe(200);
  expect((await me(harness, alice.cookie)).status).toBe(401);
  expect((await me(harness, cookieOf(done))).status).toBe(200);
  expect((await me(harness, bob.cookie)).status).toBe(200);
  expect(
    (
      await post(harness, "/api/password-resets/accept", {
        token: reset.token,
        password: "a brand new password",
      })
    ).status,
  ).toBe(401);
  // An invitation token is not a reset token.
  expect(
    (
      await post(harness, "/api/password-resets/accept", {
        token: invite(harness),
        password: "a brand new password",
      })
    ).status,
  ).toBe(401);
});

test("C-988 opened the gate: without grants a member or observer reaches no project, only the member routes", async () => {
  const harness = await start();
  harness.store.createProject({ id: "p" });
  const avatar = await fileAvatarStore(harness.dataDir).put(
    Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
      "base64",
    ),
  );
  const avatarPath = `/api/avatars/${avatar.slice(7)}`;
  for (const [login, role] of [
    ["alice", "member"],
    ["olive", "observer"],
  ] as const) {
    const { cookie } = await join(harness, login, role);
    expect((await me(harness, cookie)).json).toMatchObject({
      role,
      projects: [],
    });
    expect(
      (await call(harness.port, "/api/session", { cookie })).json,
    ).toMatchObject({ authenticated: true });
    expect(
      (await call(harness.port, avatarPath, { cookie })).status,
      `${role} avatar`,
    ).toBe(200);
    // ADR 0013 §6.2: the member routes answer, filtered by grants.
    expect(
      (await call(harness.port, "/api/projects", { cookie })).json,
    ).toEqual({ projects: [] });
    expect(
      (await call(harness.port, "/api/refs/resolve?id=X-C-1", { cookie })).json,
    ).toEqual({ reference: null });
    expect((await call(harness.port, "/api/run-mode", { cookie })).status).toBe(
      200,
    );
    // C-990: everyone reads their own Feishu binding.
    expect(
      (await call(harness.port, "/api/me/feishu", { cookie })).json,
    ).toMatchObject({ bound: false });
    for (const [path, code] of [
      ["/api/projects/p/cards", "project_forbidden"],
      ["/api/projects/p/needs-you", "project_forbidden"],
      ["/api/projects/nope/cards", "project_forbidden"],
      ["/api/projects/p/stream", "project_forbidden"],
      ["/api/shared-files", "owner_required"],
    ] as const) {
      const response = await call(harness.port, path, { cookie });
      expect(response.status, `${role} ${path}`).toBe(403);
      expect(response.json, `${role} ${path}`).toMatchObject({
        error: { code },
      });
    }
    for (const [path, body] of [
      ["/api/projects/p/cards", { title: "x", goal: "x" }],
      ["/api/projects/p/comments", { card_id: "C-1", body: "x" }],
      ["/api/run-mode", { mode: "paused" }],
    ] as const) {
      const response = await post(harness, path, body, cookie);
      expect(response.status, `${role} POST ${path}`).toBe(403);
    }
    expect(
      harness.store.database
        .prepare("SELECT COUNT(*) AS n FROM cards WHERE project_id = 'p'")
        .get()?.n,
    ).toBe(0);
    expect((await post(harness, "/api/logout", {}, cookie)).status).toBe(200);
    expect((await me(harness, cookie)).status).toBe(401);
  }
});

test("in local mode only the owner signs in; links and member sessions are refused", async () => {
  const harness = await start(false);
  const token = invite(harness);
  const refused = await post(harness, "/api/invitations/accept", {
    token,
    name: "李四",
    login: "lisi",
    password: PASSWORD,
  });
  expect(refused.status).toBe(403);
  expect(refused.json).toMatchObject({ error: { code: "members_disabled" } });
  // Even an existing member with the right password cannot sign in.
  const other = await start(true);
  const alice = await join(other, "alice");
  expect((await me(other, alice.cookie)).status).toBe(200);
  harnesses.splice(harnesses.indexOf(other), 1);
  await other.server.close();
  const local = await webHarness({
    store: other.store,
    overrides: { loginFailureDelayMs: 1 },
  });
  harnesses.push(local);
  expect((await me(local, alice.cookie)).status).toBe(401);
  // The right password answers exactly like a wrong one (no password oracle).
  const login = await post(local, "/api/login", {
    login: "alice",
    password: PASSWORD,
  });
  const wrong = await post(local, "/api/login", {
    login: "alice",
    password: "not the password at all",
  });
  expect(login.status).toBe(401);
  expect(login.json).toEqual(wrong.json);
  other.store.close();
});

test("failed logins lock one name, not everyone", async () => {
  const harness = await start();
  await join(harness, "alice");
  for (let n = 0; n < MAX_LOGIN_FAILURES; n++)
    expect(
      (
        await post(harness, "/api/login", {
          login: "alice",
          password: "wrong password here",
        })
      ).status,
    ).toBe(401);
  expect(
    (await post(harness, "/api/login", { login: "alice", password: PASSWORD }))
      .status,
  ).toBe(429);
  expect(
    (await post(harness, "/api/login", { password: OWNER_PASSWORD })).status,
  ).toBe(200);
});

test("an open stream ends once its session is revoked", async () => {
  const harness = await start();
  harness.store.createProject({ id: "p" });
  const login = await post(harness, "/api/login", { password: OWNER_PASSWORD });
  const cookie = cookieOf(login);
  const ended = new Promise<number>((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: harness.port,
        path: "/api/projects/p/stream",
        headers: { cookie },
      },
      (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode ?? 0));
        setTimeout(() => {
          harness.store.revokeWebSession(cookie.split("=")[1] ?? "");
        }, 50);
      },
    );
    req.on("error", reject);
    req.end();
  });
  expect(await ended).toBe(200);
});

test("the read/write layer refuses a member session by itself, without the route gate", async () => {
  const harness = await start();
  harness.store.createProject({ id: "p" });
  const alice = await join(harness, "alice");
  const owner = cookieOf(
    await post(harness, "/api/login", { password: OWNER_PASSWORD }),
  );
  const request = (cookie: string) =>
    ({ headers: { cookie } }) as unknown as IncomingMessage;
  const authorize = (cookie: string) =>
    ownerSessionAuthorizer({
      store: harness.store,
      req: request(cookie),
      allowMembers: true,
    });
  expect(authorize(owner)().member_id).toBe("M-1");
  expect(authorize(alice.cookie)).toThrow(
    expect.objectContaining({ status: 403, code: "owner_required" }),
  );
  // The real write entry, behind a bare server with no route gate at all.
  const bare = createServer((req, res) => {
    void serveWrite(
      {
        req,
        res,
        store: harness.store,
        project_id: "p",
        clock: { now: () => new Date().toISOString() },
        dataDir: harness.dataDir,
        authorize: ownerSessionAuthorizer({
          store: harness.store,
          req,
          allowMembers: true,
        }),
      },
      "/cards",
    ).catch((error: { status?: number; code?: string }) => {
      res.writeHead(error.status ?? 500, {
        "content-type": "application/json",
      });
      res.end(JSON.stringify({ code: error.code }));
    });
  });
  await new Promise<void>((done) => bare.listen(0, "127.0.0.1", done));
  try {
    const port = (bare.address() as AddressInfo).port;
    const created = await call(port, "/api/projects/p/cards", {
      method: "POST",
      cookie: alice.cookie,
      headers: {
        "content-type": "application/json",
        "idempotency-key": "bypass-1",
      },
      body: JSON.stringify({ template_id: "dev", title: "x", goal: "x" }),
    });
    expect(created.status).toBe(403);
    expect(created.json).toEqual({ code: "owner_required" });
    expect(
      harness.store.database
        .prepare("SELECT COUNT(*) AS n FROM cards WHERE project_id = 'p'")
        .get()?.n,
    ).toBe(0);
  } finally {
    await new Promise((done) => bare.close(done));
  }
});

test("a renamed administrator keeps one failure counter with or without the name", async () => {
  const harness = await start();
  harness.store.uow.run((tx) => {
    const owner = tx.members.get("M-1" as MemberId);
    if (!owner) throw new Error("no owner");
    tx.members.put({ ...owner, login: "boss" });
  });
  for (let n = 0; n < MAX_LOGIN_FAILURES; n++)
    await post(harness, "/api/login", {
      ...(n % 2 === 0 ? {} : { login: "boss" }),
      password: "wrong password here",
    });
  expect(
    (
      await post(harness, "/api/login", {
        login: "boss",
        password: OWNER_PASSWORD,
      })
    ).status,
  ).toBe(429);
  expect(
    (await post(harness, "/api/login", { password: OWNER_PASSWORD })).status,
  ).toBe(429);
});
