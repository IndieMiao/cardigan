/**
 * C-990 (ADR 0013 §8): every member binds their own Feishu account and is
 * reminded only of what they could handle in their own Needs You: items of
 * granted projects, never administrator-only ones, never decisions named to
 * someone else. An observer is reminded of nothing. A click acts as the bound
 * member with their current role.
 */
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  type CardId,
  type Decision,
  EXT_MESSAGE_DEFAULTS,
  type HumanAction,
  type MemberId,
  type ProjectId,
} from "@cardigan/domain";
import {
  acceptMemberInvitation,
  deactivateMemberAccount,
  feishuBindings,
  issueMemberInvitation,
  manageFeishuBinding,
  Store,
  setMemberProjectGrants,
} from "@cardigan/store";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { card } from "../../store/src/test-support.js";
import { ExtMessageSender } from "./ext-message.js";
import { FeishuApp } from "./feishu-app.js";
import { appScope, type FeishuJob, feishuInbox } from "./feishu-inbox.js";

const c = {
    app_id: "fixture-app",
    app_secret: "fixture-secret",
    tenant_key: "tenant",
  },
  scope = appScope(c);
const alpha = "alpha" as ProjectId,
  beta = "beta" as ProjectId;
const host = { kind: "human" } as const;
const PASSWORD = "correct horse battery";

let store: Store,
  dir: string,
  db: DatabaseSync,
  now: number,
  app: FeishuApp,
  sender: ExtMessageSender,
  jobs: FeishuJob[],
  receive: ReturnType<typeof feishuInbox>,
  owner: MemberId;
const remote = {
  text: vi.fn(async () => true),
  bindingFailure: vi.fn(async (_to: string) => {}),
  create: vi.fn(async () => `m-${randomUUID()}`),
  patch: vi.fn(async () => true),
};

function join_(
  login: string,
  role: "member" | "observer",
  grants: { project_id: ProjectId; role: "member" | "observer" }[],
): MemberId {
  const { token } = store.memberAccounts((db, at) =>
    issueMemberInvitation(db, host, { role, grants }, at),
  );
  return store.memberAccounts((db, at) =>
    acceptMemberInvitation(
      db,
      token,
      { name: login, login, password: PASSWORD },
      at,
    ),
  );
}
function bind(member: MemberId, open_id: string) {
  const code = store.uow.run(() => manageFeishuBinding(db, member, "code", now))
    .code!;
  receive("binding", {
    event_id: randomUUID(),
    app_id: c.app_id,
    tenant_key: c.tenant_key,
    sender: {
      tenant_key: c.tenant_key,
      sender_type: "user",
      sender_id: { open_id },
    },
    message: {
      chat_id: `dm-${open_id}`,
      chat_type: "p2p",
      message_type: "text",
      content: JSON.stringify({ text: code }),
    },
  });
}
function action(project: ProjectId, id: string) {
  const h: HumanAction = {
    id: id as HumanAction["id"],
    key: id,
    card_id: "C-1" as CardId,
    category: "general",
    requested_by: "human",
    instructions: "PRIVATE",
    why_human: "private",
    expected_return: "test",
    blocked_work_items: [],
    status: "open",
  };
  store.uow.run((tx) => {
    tx.human_actions.put(project, h);
    tx.events.append(project, {
      id: tx.ids.nextEventId(),
      card_id: "C-1" as CardId,
      seq: tx.ids.nextEventSequence(project, "C-1" as CardId),
      type: "human_action_requested",
      actor: { kind: "system", project_id: project },
      payload: { human_action_id: id },
      created_at: new Date(now).toISOString(),
    });
  });
}
function decision(project: ProjectId, id: string, extra: Partial<Decision>) {
  const q: Decision = {
    id: id as Decision["id"],
    key: id,
    card_id: "C-1" as CardId,
    kind: "choose",
    category: "general",
    raised_by: "human",
    question: `选择 ${id}`,
    context: "private",
    options: [{ key: "ok", description: "同意", impact: "无" }],
    recommended: "ok",
    affected_cards: [],
    affected_work_items: [],
    blocking: false,
    decider: "human",
    doc_refs: [],
    status: "open",
    ...extra,
  };
  store.uow.run((tx) => {
    tx.decisions.put(project, q);
    tx.events.append(project, {
      id: tx.ids.nextEventId(),
      card_id: "C-1" as CardId,
      seq: tx.ids.nextEventSequence(project, "C-1" as CardId),
      type: "decision_requested",
      actor: { kind: "system", project_id: project },
      payload: { decision_id: id },
      created_at: new Date(now).toISOString(),
    });
  });
}
/** Sent cards per recipient Feishu user, as `project/item`. */
function received(): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const row of db
    .prepare(
      "SELECT b.open_id AS open_id, f.project AS project, f.item AS item FROM feishu_cards f JOIN feishu_bindings b ON b.generation=f.binding WHERE f.message IS NOT NULL ORDER BY f.project, f.item",
    )
    .all())
    out[String(row.open_id)] = [
      ...(out[String(row.open_id)] ?? []),
      `${row.project}/${row.item}`,
    ];
  for (const list of Object.values(out)) list.sort();
  return out;
}
const cardOf = (open_id: string, item: string) =>
  db
    .prepare(
      "SELECT f.ref AS ref, f.message AS message FROM feishu_cards f JOIN feishu_bindings b ON b.generation=f.binding WHERE b.open_id=? AND f.item=?",
    )
    .get(open_id, item)!;
const click = (open_id: string, r: Record<string, unknown>, key: string) => ({
  app_id: c.app_id,
  tenant_key: c.tenant_key,
  event_id: randomUUID(),
  operator: { tenant_key: c.tenant_key, open_id },
  context: { open_chat_id: `dm-${open_id}`, open_message_id: r.message },
  action: { value: { ref: r.ref, key }, form_value: { note: "done" } },
});
async function ticks(n = 3) {
  for (let i = 0; i < n; i++) await sender.tick();
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "feishu-members-"));
  store = Store.open({ dataDir: dir });
  db = store.database;
  now = Date.now();
  jobs = [];
  remote.create.mockClear();
  db.prepare(
    "INSERT INTO feishu_runtime(id,scope,state,heartbeat) VALUES(1,?,'connected',?)",
  ).run(scope, now);
  owner = String(
    db.prepare("SELECT id FROM members WHERE role='owner'").get()?.id,
  ) as MemberId;
  for (const id of [alpha, beta]) {
    store.createProject({ id, name: id });
    store.uow.run((tx) => tx.cards.put(id, card({ project_id: id })));
  }
  app = new FeishuApp(
    store,
    scope,
    "https://workbench.invalid",
    remote,
    undefined,
    () => now,
  );
  receive = feishuInbox(
    db,
    c,
    (j) => jobs.push(j),
    () => now,
    { bindingAttempts: 100, pending: 32 },
    remote.bindingFailure,
  );
  sender = new ExtMessageSender({
    store,
    configuration: {
      status: "loaded",
      config: {
        enabled: true,
        channels: { lark_app: { enabled: true } },
        workbench_url: app.base,
        policy: { ...EXT_MESSAGE_DEFAULTS, max_per_minute: 100 },
      },
    },
    startApplication: () => app,
  });
  sender.recordStatus();
});
afterEach(async () => {
  await sender.stop();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

test("each member gets only their projects; administrator-only and named items follow the Workbench rules", async () => {
  const alice = join_("alice", "member", [
    { project_id: alpha, role: "member" },
  ]);
  const bob = join_("bob", "member", [{ project_id: beta, role: "member" }]);
  const olive = join_("olive", "observer", [
    { project_id: alpha, role: "observer" },
  ]);
  bind(owner, "ou-owner");
  bind(alice, "ou-alice");
  bind(bob, "ou-bob");
  bind(olive, "ou-olive");
  expect(feishuBindings(db, scope).map((b) => b.member)).toEqual([
    owner,
    alice,
    bob,
    olive,
  ]);
  await ticks(1);

  action(alpha, "H-1");
  decision(alpha, "Q-1", {});
  decision(alpha, "Q-2", { category: "spending" }); // high-risk: administrator only
  decision(alpha, "Q-3", { decider: `human:${owner}` }); // named to the administrator
  decision(alpha, "Q-4", { decider: `human:${alice}` }); // named to Alice
  action(beta, "H-1");
  await ticks();

  expect(received()).toEqual({
    "ou-owner": [
      "alpha/H-1",
      "alpha/Q-1",
      "alpha/Q-2",
      "alpha/Q-3",
      "alpha/Q-4",
      "beta/H-1",
    ],
    "ou-alice": ["alpha/H-1", "alpha/Q-1", "alpha/Q-4"],
    "ou-bob": ["beta/H-1"],
  });
  // Every card went to its own member's Feishu user.
  for (const [to] of remote.create.mock.calls as unknown as [string][])
    expect(["ou-owner", "ou-alice", "ou-bob"]).toContain(to);
});

test("a member's click acts as that member with their project role", async () => {
  const alice = join_("alice", "member", [
    { project_id: alpha, role: "member" },
  ]);
  bind(owner, "ou-owner");
  bind(alice, "ou-alice");
  await ticks(1);
  action(alpha, "H-1");
  await ticks();

  // Alice cannot press the administrator's card, only her own.
  receive("action", click("ou-alice", cardOf("ou-owner", "H-1"), "complete"));
  expect(jobs).toEqual([]);
  receive("action", click("ou-alice", cardOf("ou-alice", "H-1"), "complete"));
  expect(jobs).toHaveLength(1);
  app.execute(jobs[0]!);
  const done = store.uow.read((tx) => tx.human_actions.get(alpha, "H-1"));
  expect(done?.status).toBe("done");
  const event = db
    .prepare("SELECT doc FROM events WHERE project_id=? AND type=?")
    .get(alpha, "ext_message_interaction");
  expect(JSON.parse(String(event?.doc)).actor).toMatchObject({
    kind: "human",
    member_id: alice,
    project_role: "member",
    via: "feishu",
  });
});

test("revoking a grant stops reminders and makes earlier cards stale", async () => {
  const alice = join_("alice", "member", [
    { project_id: alpha, role: "member" },
  ]);
  bind(owner, "ou-owner");
  bind(alice, "ou-alice");
  await ticks(1);
  action(alpha, "H-1");
  await ticks();
  expect(received()["ou-alice"]).toEqual(["alpha/H-1"]);

  store.memberAccounts((db, at) =>
    setMemberProjectGrants(db, host, alice, [], at),
  );
  action(alpha, "H-2");
  await ticks();
  expect(received()["ou-alice"]).toEqual(["alpha/H-1"]);
  expect(received()["ou-owner"]).toEqual(["alpha/H-1", "alpha/H-2"]);

  receive("action", click("ou-alice", cardOf("ou-alice", "H-1"), "complete"));
  app.execute(jobs[0]!);
  expect(
    store.uow.read((tx) => tx.human_actions.get(alpha, "H-1"))?.status,
  ).toBe("open");
});

test("bindings are per member; one Feishu user binds one member; deactivation unbinds", async () => {
  const alice = join_("alice", "member", [
    { project_id: alpha, role: "member" },
  ]);
  const bob = join_("bob", "member", [{ project_id: alpha, role: "member" }]);
  bind(owner, "ou-owner");
  bind(alice, "ou-alice");
  // Bob's code sent from Alice's Feishu account does not bind him.
  bind(bob, "ou-alice");
  expect(feishuBindings(db, scope).map((b) => [b.member, b.open_id])).toEqual([
    [owner, "ou-owner"],
    [alice, "ou-alice"],
  ]);
  // A second code for a bound member is refused; unbinding is one's own.
  expect(() =>
    store.uow.run(() => manageFeishuBinding(db, alice, "code", now)),
  ).toThrow();
  store.memberAccounts((db, at) =>
    deactivateMemberAccount(db, host, alice, at),
  );
  expect(feishuBindings(db, scope).map((b) => b.member)).toEqual([owner]);
  expect(
    db
      .prepare("SELECT count(*) AS n FROM feishu_bindings WHERE member=?")
      .get(alice)?.n,
  ).toBe(0);
  action(alpha, "H-1");
  await ticks();
  expect(Object.keys(received())).toEqual(["ou-owner"]);
});
