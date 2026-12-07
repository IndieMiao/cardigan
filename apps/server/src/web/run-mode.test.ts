/** C-896: the read-only run mode for Workbench and scripts. */
import { type MemberId, setRunMode } from "@cardigan/domain";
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
        method: "POST",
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
