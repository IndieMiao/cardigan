/**
 * C-1008: Needs You counts per viewer, computed in the read worker and, for
 * a member, kept per command-state snapshot. A write gives a new snapshot,
 * so answers, read marks and grants change the counts at once; the one
 * clock-driven counted row set (stalled system merges) is part of the key,
 * so a threshold passing on an unchanged snapshot still changes them.
 */
import type {
  CardId,
  Decision,
  DecisionId,
  MemberId,
  ProjectGrantInput,
} from "@cardigan/domain";
import { issueMemberInvitation } from "@cardigan/store";
import { afterEach, expect, test } from "vitest";
import { call, type WebHarness, webHarness } from "../../test-support/web.js";
import { project_id, seedWebProject } from "../../test-support/web-data.js";
import { needsCountsFor } from "./needs-viewer.js";
import { runWorkbenchRead } from "./read-ops.js";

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
  seedWebProject(h.store, h.dataDir);
  return h;
}
const p = (suffix: string) => `/api/projects/${project_id}${suffix}`;
const cookieOf = (response: { headers: Record<string, unknown> }) =>
  String(response.headers["set-cookie"]).split(";")[0] ?? "";
function post(h: WebHarness, path: string, body: unknown, cookie?: string) {
  return call(h.port, path, {
    method: "POST",
    body: JSON.stringify(body),
    headers: {
      "content-type": "application/json",
      origin: `http://127.0.0.1:${h.port}`,
      "idempotency-key": `${path}-${JSON.stringify(body)}`,
    },
    ...(cookie === undefined ? {} : { cookie }),
  });
}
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
  return {
    cookie: cookieOf(response),
    member_id: (response.json as { member_id: MemberId }).member_id,
  };
}
function addDecision(h: WebHarness, id: string, extra: Partial<Decision>) {
  h.store.uow.run((tx) => {
    const base = tx.decisions.get(project_id, "D-1" as DecisionId);
    if (!base) throw new Error("missing fixture");
    tx.decisions.put(project_id, {
      ...base,
      id: id as DecisionId,
      key: id as DecisionId,
      ...extra,
    } as Decision);
  });
}
function appendEvent(
  h: WebHarness,
  type: string,
  payload: Record<string, unknown>,
  card_id?: string,
  created_at = new Date().toISOString(),
) {
  h.store.uow.run((tx) => {
    tx.events.append(project_id, {
      id: tx.ids.nextEventId(),
      ...(card_id ? { card_id: card_id as CardId } : {}),
      seq: tx.ids.nextEventSequence(project_id, card_id as CardId | undefined),
      type,
      actor: { kind: "system", project_id },
      payload,
      created_at,
    });
  });
}
interface Counts {
  total_pending: number;
  tabs: Record<string, { count: number; attention: number }>;
  viewer_role?: string;
}
const counts = async (h: WebHarness, cookie: string) =>
  (await call(h.port, p("/needs-you/counts"), { cookie })).json as Counts;

test("C-1008: viewer counts follow answers, named deciders, read marks and roles", async () => {
  const h = await start();
  const owner = cookieOf(
    await post(h, "/api/login", { password: OWNER_PASSWORD }),
  );
  const grant = [{ project_id, role: "member" as const }];
  const alice = await join(h, "alice", "member", grant);
  const bob = await join(h, "bob", "member", grant);
  const olive = await join(h, "olive", "observer", [
    { project_id, role: "observer" },
  ]);
  addDecision(h, "Q-50", { category: "spending" });
  // Raised by a person: once answered it leaves Needs You (no follow-up).
  addDecision(h, "Q-51", { raised_by: "human:M-1" as never });
  addDecision(h, "Q-52", { decider: `human:${bob.member_id}` as never });

  // The worker's answer is the one the full body for that person gives.
  for (const viewer of [alice, bob]) {
    const full = await call(h.port, p("/needs-you"), { cookie: owner });
    const derived = needsCountsFor(
      full.body,
      (await counts(h, owner)) as never,
      { role: "member", member_id: viewer.member_id },
    );
    expect(await counts(h, viewer.cookie)).toEqual(derived);
  }
  // D-1, Q-51 and H-1 are everyone's; Q-52 is Bob's; Q-50 is the owner's.
  expect((await counts(h, alice.cookie)).total_pending).toBe(3);
  expect((await counts(h, bob.cookie)).total_pending).toBe(4);
  // Repeated reads of an unchanged project answer the same.
  expect((await counts(h, alice.cookie)).total_pending).toBe(3);
  const observer = await counts(h, olive.cookie);
  const ownerCounts = await counts(h, owner);
  expect(observer.total_pending).toBe(0);
  expect(observer.viewer_role).toBe("observer");
  for (const tab of ["decisions", "merges", "actions"])
    expect(observer.tabs[tab]).toEqual({
      count: ownerCounts.tabs[tab]?.count,
      attention: 0,
    });

  // An answer is a write: the next counts already leave it out.
  const answered = await post(
    h,
    p("/decisions/Q-51/resolve"),
    { option: "wait" },
    alice.cookie,
  );
  expect(answered.status).toBe(200);
  expect((await counts(h, alice.cookie)).total_pending).toBe(2);
  expect((await counts(h, bob.cookie)).total_pending).toBe(3);

  // A delegated resolution is a notice; read marks are per person.
  appendEvent(
    h,
    "decision_resolved",
    { decision_id: "D-1", via: "delegated" },
    "C-1",
  );
  expect((await counts(h, alice.cookie)).tabs.notices?.attention).toBe(1);
  expect((await counts(h, bob.cookie)).tabs.notices?.attention).toBe(1);
  const page = (
    await call(h.port, p("/needs-you?section=notices"), {
      cookie: alice.cookie,
    })
  ).json as { notices: { id: string }[] };
  const notice = page.notices[0]?.id;
  expect(notice).toBeDefined();
  const read = await post(
    h,
    p("/notices/read"),
    { notice_ids: [notice] },
    alice.cookie,
  );
  expect(read.status).toBe(200);
  expect((await counts(h, alice.cookie)).tabs.notices?.attention).toBe(0);
  expect((await counts(h, bob.cookie)).tabs.notices?.attention).toBe(1);
  // Notices never count toward what is pending.
  expect((await counts(h, alice.cookie)).total_pending).toBe(2);
});

test("C-1008: a system merge passing its stall threshold is counted on the same snapshot", async () => {
  const h = await start();
  const opened = "2026-03-01T00:00:00.000Z";
  h.store.uow.run((tx) => {
    const card = tx.cards.get(project_id, "C-2" as CardId);
    if (!card) throw new Error("missing fixture");
    tx.cards.put(project_id, { ...card, status: "awaiting_merge" });
  });
  addDecision(h, "Q-60", {
    decider: "system",
    trigger: "merge_confirmation",
    card_id: "C-2" as CardId,
    affected_cards: ["C-2" as CardId],
    kind: "approve",
    target: { delivery_id: "V-9" },
    status: "open",
  } as Partial<Decision>);
  appendEvent(h, "decision_requested", { decision_id: "Q-60" }, "C-2", opened);
  const at = (minutes: number) =>
    new Date(Date.parse(opened) + minutes * 60_000).toISOString();
  const read = async (now: string, viewer?: "member") => {
    const result = await runWorkbenchRead(h.store, {
      kind: "needs",
      project: project_id,
      counts: true,
      now,
      mergeGateStatus: "disabled",
      member: "M-2",
      ...(viewer ? { viewer: { role: viewer, member_id: "M-2" } } : {}),
    });
    return JSON.parse(result.body ?? "null") as Counts;
  };
  const early = await read(at(29), "member");
  const ownerEarly = await read(at(29));
  // No write in between: only the clock moved past 30 minutes.
  const late = await read(at(31), "member");
  const ownerLate = await read(at(31));
  expect(late.tabs.merges?.count).toBe((early.tabs.merges?.count ?? 0) + 1);
  expect(late.tabs.merges?.attention).toBe(
    (early.tabs.merges?.attention ?? 0) + 1,
  );
  expect(late.total_pending).toBe(early.total_pending + 1);
  expect(ownerLate.tabs.merges?.count).toBe(
    (ownerEarly.tabs.merges?.count ?? 0) + 1,
  );
  // And back: an earlier clock on the same snapshot answers as before.
  expect(await read(at(29), "member")).toEqual(early);
});
