import { expect, test } from "vitest";
import type { RejectedToken } from "./auth.js";
import { RevokedTokenWatch } from "./revoked-token-watch.js";

// C-923: a revoked Token is reported once it kept being used past the grace.
const t0 = Date.parse("2026-12-08T09:30:58.000Z");
const MIN = 60_000;
const revoked: RejectedToken = {
  reason: "revoked_token",
  token_id: "tok_old",
  project_id: "sensen",
  assignment_id: "A-1550",
  revoked_at: new Date(t0).toISOString(),
};

test("refusals within the grace after revocation are a rotation race", () => {
  const watch = new RevokedTokenWatch();
  for (let i = 0; i < 10; i++)
    expect(watch.observe(revoked, t0 + i * 10_000)).toBeUndefined();
});

test("three refusals after the grace are reported once, without the Token", () => {
  const watch = new RevokedTokenWatch();
  expect(watch.observe(revoked, t0 + 3 * MIN)).toBeUndefined();
  expect(watch.observe(revoked, t0 + 4 * MIN)).toBeUndefined();
  expect(watch.observe(revoked, t0 + 5 * MIN)).toEqual({
    project_id: "sensen",
    assignment_id: "A-1550",
    token_id: "tok_old",
    revoked_at: revoked.revoked_at,
    requests: 3,
    first_at: new Date(t0 + 3 * MIN).toISOString(),
    last_at: new Date(t0 + 5 * MIN).toISOString(),
  });
  expect(watch.observe(revoked, t0 + 6 * MIN)).toBeUndefined();
});

test("a long pause starts the count again; other reasons are ignored", () => {
  const watch = new RevokedTokenWatch();
  watch.observe(revoked, t0 + 3 * MIN);
  watch.observe(revoked, t0 + 4 * MIN);
  expect(watch.observe(revoked, t0 + 30 * MIN)).toBeUndefined();
  for (const reason of [
    "unknown_token",
    "missing_token",
    "orphaned_token",
    "inactive_assignment",
  ] as const)
    for (let i = 0; i < 5; i++)
      expect(
        watch.observe({ ...revoked, reason }, t0 + 31 * MIN + i),
      ).toBeUndefined();
});

test("the tracked Tokens are bounded", () => {
  const watch = new RevokedTokenWatch({
    grace_ms: 0,
    min_requests: 2,
    window_ms: 10 * MIN,
    max_tokens: 2,
  });
  watch.observe({ ...revoked, token_id: "tok_a" }, t0);
  watch.observe({ ...revoked, token_id: "tok_b" }, t0);
  watch.observe({ ...revoked, token_id: "tok_c" }, t0);
  // tok_a was dropped: its count starts again.
  expect(watch.observe({ ...revoked, token_id: "tok_a" }, t0)).toBeUndefined();
  expect(watch.observe({ ...revoked, token_id: "tok_c" }, t0)).toMatchObject({
    token_id: "tok_c",
    requests: 2,
  });
});
