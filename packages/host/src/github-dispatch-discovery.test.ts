import { createHash } from "node:crypto";
import { describe, expect, test } from "vitest";
import type { CheckRequest } from "./check-executor.js";
import { githubDispatchIdentity } from "./github-dispatch-discovery.js";
import type { GithubMergeGateExecutor } from "./merge-gate-executors.js";

const config: GithubMergeGateExecutor = {
  name: "github-actions-sensen",
  type: "github",
  repo: "fixture/sensen",
  workflow: ".github/workflows/cardigan-check.yml",
  appId: 1,
  installationId: 2,
  privateKeyFile: "/x/key",
  botLogin: "fixture[bot]",
  failureExcerptBytes: 4096,
  maxConcurrent: 4,
};
const request: CheckRequest = {
  project: "sensen",
  kind: "merge_check",
  attempt: "attempt-1",
  sha: "b".repeat(40),
  tree: "c".repeat(40),
  checks: [{ name: "test", run: "true" }],
};
const context = { card: "C-301", delivery: "D-1", baselineBranch: "main" };

/** The pre-C-876 journal key, computed independently of the implementation. */
function legacyKey(executor: GithubMergeGateExecutor) {
  const {
    branchRetentionMs: _retention,
    queueWaitMs: _queue,
    stepContract: _contract,
    ...rest
  } = executor;
  const { inputs } = githubDispatchIdentity(request, context, executor);
  return createHash("sha256")
    .update(
      JSON.stringify([rest, request.project, context.baselineBranch, inputs]),
    )
    .digest("hex");
}

/** Host policy: polling, admission, result mapping and cleanup. */
const POLICY: readonly Partial<GithubMergeGateExecutor>[] = [
  { jobConclusionAuthoritative: true },
  { stepSettleWaitMs: 90_000, stepSettleIntervalMs: 5_000 },
  { pollIntervalMs: 7_000, restBudgetPerHour: 900, waitStartMs: 60_000 },
  { queueWaitMs: 1, branchRetentionMs: 1 },
  { failureExcerptBytes: 1024 },
  { maxConcurrent: 16 },
  { infraFlakyRules: [] },
];
/** Where the run executes and as whom. */
const IDENTITY: readonly Partial<GithubMergeGateExecutor>[] = [
  { repo: "fixture/other" },
  { workflow: ".github/workflows/other.yml" },
  { appId: 9 },
  { installationId: 9 },
  { privateKeyFile: "/x/other" },
  { botLogin: "other[bot]" },
  { name: "github-actions-other" },
  { scopedChecks: true },
];

describe("C-876: dispatch identity survives host policy changes", () => {
  const key = githubDispatchIdentity(request, context, config).key;

  test.each(POLICY)("policy %o is not dispatch identity", (change) => {
    expect(
      githubDispatchIdentity(request, context, { ...config, ...change }).key,
    ).toBe(key);
  });

  test.each(IDENTITY)("identity %o changes the key", (change) => {
    const changed = { ...config, ...change };
    expect(githubDispatchIdentity(request, context, changed).key).not.toBe(key);
    // Nor can a known key be proven under the changed identity.
    expect(githubDispatchIdentity(request, context, changed, key).key).not.toBe(
      key,
    );
  });

  test("a journal key written before C-876 is still proven under the same config and any admission limit", () => {
    const old = legacyKey(config);
    expect(old).not.toBe(key);
    expect(githubDispatchIdentity(request, context, config, old).key).toBe(old);
    expect(
      githubDispatchIdentity(
        request,
        context,
        { ...config, maxConcurrent: 16 },
        old,
      ).key,
    ).toBe(old);
  });

  test("a pre-C-876 key whose workflow, credentials or inputs changed is not proven", () => {
    const old = legacyKey(config);
    expect(
      githubDispatchIdentity(
        request,
        context,
        { ...config, privateKeyFile: "/x/other" },
        old,
      ).key,
    ).not.toBe(old);
    expect(
      githubDispatchIdentity(
        { ...request, sha: "d".repeat(40) },
        context,
        config,
        old,
      ).key,
    ).not.toBe(old);
  });

  test("a new key is proven against itself after a policy change", () => {
    expect(
      githubDispatchIdentity(
        request,
        context,
        { ...config, jobConclusionAuthoritative: true },
        key,
      ).key,
    ).toBe(key);
  });
});
