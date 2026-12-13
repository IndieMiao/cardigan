import { expect, test } from "vitest";
import {
  LoginLimiter,
  MAX_LOGIN_FAILURES,
  MAX_LOGIN_LIMITER_KEYS,
} from "./login-limiter.js";

test("C-986: a looser threshold per key, and a bounded number of keys", () => {
  const limiter = new LoginLimiter();
  for (let n = 0; n < MAX_LOGIN_FAILURES; n++) {
    limiter.recordFailure("login:alice", 0);
    limiter.recordFailure("login:*", 0, MAX_LOGIN_FAILURES * 5);
  }
  expect(limiter.retryAfterSeconds("login:alice", 1)).toBeGreaterThan(0);
  expect(limiter.retryAfterSeconds("login:*", 1)).toBeUndefined();
  // Recently failing keys survive; the oldest are dropped past the cap.
  for (let n = 0; n < MAX_LOGIN_LIMITER_KEYS; n++)
    limiter.recordFailure(`login:spray-${n}`, 0);
  limiter.recordFailure("login:alice", 0);
  expect(limiter.failures("login:alice")).toBe(MAX_LOGIN_FAILURES + 1);
  // The global counter is never dropped.
  expect(limiter.failures("login:*")).toBe(MAX_LOGIN_FAILURES);
  expect(limiter.failures("login:spray-0")).toBe(0);
  expect(limiter.failures(`login:spray-${MAX_LOGIN_LIMITER_KEYS - 1}`)).toBe(1);
});
