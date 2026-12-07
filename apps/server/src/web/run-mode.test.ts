/** C-896: the run mode for Workbench and scripts; C-897: switching it. */
import {
  activeOwner,
  type MemberId,
  RUN_MODE_CHANGED_EVENT,
  setRunMode,
} from "@cardigan/domain";
import { persistRunModeEffect } from "@cardigan/store";
import { afterEach, expect, test } from "vitest";
import { call, type WebHarness, webHarness } from "../../test-support/web.js";
import { requestRoute } from "./http.js";

const PASSWORD = "run-mode-password";
let h: WebHarness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

test("GET /api/run-mode returns the mode, restore time and patrol interval", async () => {
  h = await webHarness({ password: PASSWORD });
  const harness = h;
  const cookie = await harness.login(PASSWORD);
  const read = async () => {
    const res = await call(harness.port, "/api/run-mode", { cookie });
    expect(res.status).toBe(200);
    return res.json;
  };
  expect(await read()).toEqual({
    mode: "normal",
    until: null,
    patrol_interval_minutes: 30,
    updated_at: null,
    updated_by: null,
  });
  const until = new Date(Date.now() + 3_600_000).toISOString();
  harness.store.uow.run((tx) => {
    const effect = setRunMode(
      { kind: "human" },
      { mode: "slow", until, patrol_interval_minutes: 120 },
      {
        current: undefined,
        member_id: "M-1" as MemberId,
        clock: { now: () => new Date().toISOString() },
        ids: tx.global_ids,
      },
    );
    if (!effect.ok) throw new Error(effect.error.message);
    persistRunModeEffect(harness.store.database, tx, effect.value);
  });
  expect(await read()).toMatchObject({
    mode: "slow",
    until,
    patrol_interval_minutes: 120,
    updated_by: "M-1",
  });
  expect((await call(harness.port, "/api/run-mode")).status).toBe(401);
  expect(
    (
      await call(harness.port, "/api/run-mode", {
        cookie,
        method: "PUT",
        body: "{}",
        headers: {
          "content-type": "application/json",
          origin: `http://${harness.hostHeader}`,
        },
      })
    ).status,
  ).toBe(405);
  expect(requestRoute("/api/run-mode")).toBe("/api/run-mode");
});

/** C-897: Workbench switching through the owner's login session. */
function post(harness: WebHarness, body: unknown, cookie?: string) {
  return call(harness.port, "/api/run-mode", {
    ...(cookie === undefined ? {} : { cookie }),
    method: "POST",
    body: JSON.stringify(body),
    headers: {
      "content-type": "application/json",
      origin: `http://${harness.hostHeader}`,
    },
  });
}

function modeEvents(harness: WebHarness) {
  return harness.store.uow
    .read((tx) => tx.global_events.listAfter(0))
    .filter((e) => e.type === RUN_MODE_CHANGED_EVENT)
    .map((e) => e.payload);
}

test("C-897 POST /api/run-mode switches as the owner and answers the read-back view", async () => {
  h = await webHarness({ password: PASSWORD });
  const harness = h;
  const cookie = await harness.login(PASSWORD);
  const owner = harness.store.uow.read((tx) => activeOwner(tx.members.list()));
  expect(owner).toBeDefined();
  const until = new Date(Date.now() + 7_200_000).toISOString();
  const slow = await post(
    harness,
    { mode: "slow", until, patrol_interval_minutes: 90 },
    cookie,
  );
  expect(slow.status).toBe(200);
  expect(slow.json).toMatchObject({
    mode: "slow",
    until,
    patrol_interval_minutes: 90,
    updated_by: owner?.id,
  });
  const rest = await post(harness, { mode: "rest", until: null }, cookie);
  expect(rest.status).toBe(200);
  expect(rest.json).toMatchObject({
    mode: "rest",
    until: null,
    patrol_interval_minutes: null,
  });
  expect(modeEvents(harness)).toEqual([
    expect.objectContaining({
      member_id: owner?.id,
      from: "normal",
      to: "slow",
      until,
      patrol_interval_minutes: 90,
      reason: "manual",
    }),
    expect.objectContaining({ from: "slow", to: "rest", reason: "manual" }),
  ]);
  const normal = await post(harness, { mode: "normal" }, cookie);
  expect(normal.json).toMatchObject({ mode: "normal", until: null });
});

test("C-897 POST /api/run-mode refuses bad values with the domain message and writes nothing", async () => {
  h = await webHarness({ password: PASSWORD });
  const harness = h;
  const cookie = await harness.login(PASSWORD);
  const refused = async (body: unknown, message: RegExp) => {
    const res = await post(harness, body, cookie);
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.json)).toMatch(message);
  };
  await refused(
    { mode: "slow", patrol_interval_minutes: 29 },
    /巡检间隔必须是 30 到 1440 分钟之间的整数/,
  );
  await refused(
    { mode: "slow", patrol_interval_minutes: 1441 },
    /巡检间隔必须是 30 到 1440 分钟之间的整数/,
  );
  await refused(
    { mode: "rest", until: new Date(Date.now() - 60_000).toISOString() },
    /恢复时间必须晚于当前时间/,
  );
  await refused({ mode: "pause" }, /运行模式只能是 normal、slow 或 rest/);
  await refused({ mode: "rest", extra: 1 }, /运行模式请求无效/);
  await refused(
    { mode: "slow", patrol_interval_minutes: "60" },
    /运行模式请求无效/,
  );
  expect(modeEvents(harness)).toEqual([]);
  const read = await call(harness.port, "/api/run-mode", { cookie });
  expect(read.json).toMatchObject({ mode: "normal", updated_at: null });
  expect((await post(harness, { mode: "rest" })).status).toBe(401);
  expect(modeEvents(harness)).toEqual([]);
});

test("C-897 a switch first records a restore that is already due", async () => {
  let now = Date.parse("2026-12-07T08:00:00.000Z");
  h = await webHarness({
    password: PASSWORD,
    clock: { now: () => new Date(now).toISOString() },
  });
  const harness = h;
  const cookie = await harness.login(PASSWORD);
  const until = new Date(now + 3_600_000).toISOString();
  expect((await post(harness, { mode: "rest", until }, cookie)).status).toBe(
    200,
  );
  now += 2 * 3_600_000;
  const res = await post(harness, { mode: "slow" }, cookie);
  expect(res.status).toBe(200);
  expect(res.json).toMatchObject({
    mode: "slow",
    patrol_interval_minutes: 180,
  });
  expect(modeEvents(harness)).toEqual([
    expect.objectContaining({ from: "normal", to: "rest", reason: "manual" }),
    expect.objectContaining({ from: "rest", to: "normal", reason: "expired" }),
    expect.objectContaining({ from: "normal", to: "slow", reason: "manual" }),
  ]);
});
