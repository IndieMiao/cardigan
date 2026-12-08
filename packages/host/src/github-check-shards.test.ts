import { describe, expect, test, vi } from "vitest";
import type { CheckRequest } from "./check-executor.js";
import {
  GITHUB_CHECK_NAMES,
  GithubCheckPoller,
  inspectGithubCheckRun,
  SHARDED_WORKFLOW_STEPS,
  TEST_SHARD_JOBS,
  TEST_SHARD_MARKER,
  TEST_SHARD_STEPS,
} from "./github-check-poller.js";
import type { GithubJob, GithubRun } from "./github-client.js";
import { githubJobLog } from "./github-job-log.js";
import { parseGithubStepContract } from "./github-step-contract.js";
import { formatGithubStepTiming } from "./github-step-timing.js";

// C-916: the check job plus two test shard jobs of one sharded run.
const start = Date.parse("2026-12-08T00:00:00Z");
const RUN = 7;
const run: GithubRun = {
  id: RUN,
  run_attempt: 1,
  path: ".github/workflows/cardigan-check.yml",
  event: "workflow_dispatch",
  head_branch: "main",
  head_sha: "a".repeat(40),
  actor: { login: "fixture[bot]" },
  display_title: `cardigan/C-7/D-1/attempt-7/merge_check/${"b".repeat(40)}/${"c".repeat(40)}`,
  html_url: `https://github.com/fixture/project/actions/runs/${RUN}`,
  created_at: new Date(start).toISOString(),
  status: "completed",
  conclusion: "success",
};
const external = {
  provider: "github" as const,
  run_id: RUN,
  run_attempt: 1 as const,
  html_url: run.html_url,
  workflow_sha: run.head_sha,
};
const checks = GITHUB_CHECK_NAMES.map((name) => ({ name, run: "true" }));
const request: CheckRequest = {
  project: "p",
  kind: "merge_check",
  sha: "b".repeat(40),
  tree: "c".repeat(40),
  checks,
};
const docsOnly: CheckRequest = {
  ...request,
  checks: checks.map((check) =>
    ["test", "e2e"].includes(check.name)
      ? { ...check, skipReason: "docs_only" as const }
      : check,
  ),
};
const iso = (seconds: number) => new Date(start + seconds * 1000).toISOString();
type Conclusions = Readonly<Record<string, string | null>>;
function makeJob(
  id: number,
  name: string,
  main: readonly string[],
  conclusions: Conclusions = {},
  conclusion = "success",
): GithubJob {
  const receipts = (step: string) =>
    step.startsWith("Recovered ") ? "skipped" : "success";
  return {
    id,
    run_id: RUN,
    run_attempt: 1,
    head_sha: run.head_sha,
    name,
    status: "completed",
    conclusion,
    started_at: iso(id),
    completed_at: iso(id + 600),
    steps: [
      "Set up job",
      ...main,
      "Post Setup Node",
      "Post Checkout candidate",
      "Complete job",
    ].map((step, index) => ({
      name: step,
      number: index + 1,
      status: "completed",
      conclusion:
        step in conclusions ? (conclusions[step] ?? null) : receipts(step),
      started_at: iso(id + 2 * index),
      completed_at: iso(id + 2 * index + 1),
    })),
  };
}
const checkJob = (conclusions: Conclusions = {}, conclusion = "success") =>
  makeJob(101, "check", SHARDED_WORKFLOW_STEPS, conclusions, conclusion);
const shard = (
  index: 1 | 2,
  conclusions: Conclusions = {},
  conclusion = "success",
) =>
  makeJob(
    200 + index,
    TEST_SHARD_JOBS[index - 1] as string,
    TEST_SHARD_STEPS,
    conclusions,
    conclusion,
  );
const sharded = () => [checkJob(), shard(1), shard(2)];

async function inspect(
  jobs: readonly GithubJob[],
  options: {
    request?: CheckRequest;
    runConclusion?: string;
    stepContract?: ReturnType<typeof parseGithubStepContract>;
  } = {},
) {
  const actual = { ...run, conclusion: options.runConclusion ?? "success" };
  return inspectGithubCheckRun({
    client: {
      run: vi.fn(async () => actual),
      jobs: vi.fn(async () => jobs),
    } as never,
    runId: RUN,
    expectedRun: actual,
    request: options.request ?? request,
    stepContract: options.stepContract,
  });
}
function poller(jobs: readonly GithubJob[], runConclusion = "success") {
  let now = start;
  const completed = { ...run, conclusion: runConclusion };
  const client = {
    pollRuns: vi.fn(async () => ({
      unchanged: false as const,
      runs: [completed],
      etag: '"x"',
    })),
    run: vi.fn(async () => completed),
    jobs: vi.fn(async () => jobs),
    cancel: vi.fn(async () => {}),
    jobLog: vi.fn(async (_id: number, open: () => (text: string) => void) =>
      open()("log\n"),
    ),
  };
  const instance = new GithubCheckPoller({
    client: client as never,
    now: () => now,
    waitForLogRetry: async () => {},
  });
  instance.register(external, request, { ...run, status: "queued" });
  return {
    client,
    instance,
    advance: (ms: number) => {
      now += ms;
    },
  };
}
const status = (result: {
  checks: readonly { name: string; status: string }[];
}) =>
  Object.fromEntries(result.checks.map((check) => [check.name, check.status]));

describe("C-916 sharded test check", () => {
  test("passes only with the check job's type check and both shards", async () => {
    const result = await inspect(sharded());
    expect(result.status).toBe("passed");
    expect(status(result)).toEqual(
      Object.fromEntries(GITHUB_CHECK_NAMES.map((name) => [name, "passed"])),
    );
    // Job order from the API does not matter.
    expect((await inspect([shard(2), checkJob(), shard(1)])).status).toBe(
      "passed",
    );
  });

  test.each([
    ["no shard job", () => [checkJob()]],
    ["shard 2 missing", () => [checkJob(), shard(1)]],
    ["shard 1 twice", () => [checkJob(), shard(1), { ...shard(1), id: 299 }]],
    ["an extra job", () => [...sharded(), { ...shard(2), id: 300, name: "x" }]],
    [
      "a shard renamed",
      () => [checkJob(), shard(1), { ...shard(2), name: "test shard 3/2" }],
    ],
    ["shared job ids", () => [checkJob(), shard(1), { ...shard(2), id: 201 }]],
    [
      "shard of another run",
      () => [checkJob(), shard(1), { ...shard(2), run_id: 8 }],
    ],
    [
      "shard of a rerun attempt",
      () => [checkJob(), shard(1), { ...shard(2), run_attempt: 2 }],
    ],
    [
      "shard of another commit",
      () => [checkJob(), shard(1), { ...shard(2), head_sha: "d".repeat(40) }],
    ],
    [
      "shard without its build step",
      () => [
        checkJob(),
        shard(1),
        makeJob(
          202,
          TEST_SHARD_JOBS[1] as string,
          TEST_SHARD_STEPS.filter((step) => step !== "Build for tests"),
        ),
      ],
    ],
    [
      "shard with an unknown step",
      () => [
        checkJob(),
        shard(1),
        makeJob(202, TEST_SHARD_JOBS[1] as string, [
          ...TEST_SHARD_STEPS,
          "extra",
        ]),
      ],
    ],
    [
      "shard skipped as a whole",
      () => [
        checkJob(),
        shard(1),
        { ...shard(2), conclusion: "skipped", steps: [] },
      ],
    ],
  ])(
    "a missing, extra or foreign shard fails the check: %s",
    async (_, jobs) => {
      const result = await inspect(jobs());
      expect(result.status).toBe("failed");
      expect(result.reason).toMatch(/^GitHub 检查步骤合同不符，拒绝通过：/u);
    },
  );

  test("shards never count without the marker, and configured contracts stay single-job", async () => {
    const unmarked = makeJob(
      101,
      "check",
      SHARDED_WORKFLOW_STEPS.filter((step) => step !== TEST_SHARD_MARKER),
    );
    expect(await inspect([unmarked, shard(1), shard(2)])).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("须为唯一"),
    });
    const contract = parseGithubStepContract({
      steps: [TEST_SHARD_MARKER, ...GITHUB_CHECK_NAMES],
      post_steps: ["Post Setup Node", "Post Checkout candidate"],
    });
    const configured = makeJob(101, "check", [
      TEST_SHARD_MARKER,
      ...GITHUB_CHECK_NAMES,
    ]);
    expect(
      (await inspect([configured], { stepContract: contract })).status,
    ).toBe("passed");
    expect(
      await inspect([configured, shard(1), shard(2)], {
        stepContract: contract,
      }),
    ).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("须为唯一"),
    });
  });

  test.each([
    ["failure", "failed", "failed"],
    ["timed_out", "timed_out", "timed_out"],
    ["cancelled", "interrupted", "failed"],
    ["skipped", "not_run", "failed"],
  ])(
    "a shard whose test step concludes %s fails test",
    async (conclusion, test, overall) => {
      const result = await inspect(
        [
          checkJob(),
          shard(1),
          shard(
            2,
            { test: conclusion },
            conclusion === "skipped" ? "success" : "failure",
          ),
        ],
        { runConclusion: conclusion === "skipped" ? "success" : "failure" },
      );
      expect(result.status).toBe(overall);
      expect(status(result)).toMatchObject({
        install: "passed",
        build: "passed",
        test,
        lint: "passed",
      });
      if (conclusion === "skipped")
        expect(result.reason).toBe(
          "GitHub 作业结论为 success，但 test shard 2/2 的步骤 test 结论 skipped，不在允许范围",
        );
      else expect(result.logSource).toEqual({ url: run.html_url, jobId: 202 });
    },
  );

  test("a shard failing before Vitest fails test and names its step", async () => {
    const result = await inspect(
      [
        checkJob(),
        shard(
          1,
          {
            "Install dependencies": "failure",
            test: "skipped",
            "Post Setup Node": "skipped",
          },
          "failure",
        ),
        shard(2),
      ],
      { runConclusion: "failure" },
    );
    expect(result).toMatchObject({
      status: "failed",
      failedGithubStep: "Install dependencies",
      logSource: { url: run.html_url, jobId: 201 },
    });
    expect(status(result).test).toBe("not_run");
  });

  test("the check job's own failures keep its log", async () => {
    const typeCheck = await inspect(
      [
        checkJob(
          { test: "failure", lint: "skipped", deps: "skipped", e2e: "skipped" },
          "failure",
        ),
        shard(1),
        shard(2),
      ],
      { runConclusion: "failure" },
    );
    expect(typeCheck).toMatchObject({
      status: "failed",
      logSource: { jobId: 101 },
    });
    expect(status(typeCheck).test).toBe("failed");
    // A build failure comes first even when a shard failed too.
    const build = await inspect(
      [
        checkJob(
          {
            build: "failure",
            test: "skipped",
            lint: "skipped",
            deps: "skipped",
            e2e: "skipped",
          },
          "failure",
        ),
        shard(1, { test: "failure" }, "failure"),
        shard(2),
      ],
      { runConclusion: "failure" },
    );
    expect(build).toMatchObject({
      status: "failed",
      logSource: { jobId: 101 },
    });
    expect(status(build)).toMatchObject({ build: "failed", test: "failed" });
    // The type check failed in the check job: its log, not a shard's.
    const both = await inspect(
      [
        checkJob(
          { test: "failure", lint: "skipped", deps: "skipped", e2e: "skipped" },
          "failure",
        ),
        shard(1, { test: "failure" }, "failure"),
        shard(2),
      ],
      { runConclusion: "failure" },
    );
    expect(both).toMatchObject({ logSource: { jobId: 101 } });
  });

  test("docs-only skips test in every job; a partial skip never passes", async () => {
    const skipped = { test: "skipped", e2e: "skipped" };
    const result = await inspect(
      [
        checkJob(skipped),
        shard(1, { test: "skipped" }),
        shard(2, { test: "skipped" }),
      ],
      { request: docsOnly },
    );
    expect(result.status).toBe("passed");
    expect(status(result)).toMatchObject({ test: "skipped", e2e: "skipped" });
    const partial = await inspect(
      [checkJob(skipped), shard(1), shard(2, { test: "skipped" })],
      { request: docsOnly },
    );
    expect(partial.status).toBe("failed");
    expect(status(partial).test).toBe("not_run");
    // Without a docs-only request, skipped shards never pass.
    expect(
      (
        await inspect([
          checkJob(),
          shard(1, { test: "skipped" }),
          shard(2, { test: "skipped" }),
        ])
      ).status,
    ).toBe("failed");
  });

  test("an unsettled shard is not judged by diagnosis", async () => {
    const pending = shard(2);
    const result = await inspect([
      checkJob(),
      shard(1),
      { ...pending, status: "in_progress", conclusion: null },
    ]);
    expect(result).toMatchObject({
      status: "executor_unreachable",
      reason: expect.stringContaining("test shard 2/2 状态 in_progress"),
    });
  });
});

describe("C-916 poller with shards", () => {
  test("logs each shard's steps and timing and downloads the failed shard", async () => {
    const jobs = [
      checkJob(),
      shard(1),
      shard(2, { test: "failure", "Post Setup Node": "success" }, "failure"),
    ];
    const f = poller(jobs, "failure");
    const result = f.instance.poll(external);
    await f.instance.tick();
    const settled = await result;
    expect(settled.status).toBe("failed");
    expect(settled.logSource).toEqual({ url: run.html_url, jobId: 202 });
    const timing = formatGithubStepTiming(settled.githubTiming as never);
    expect(timing).toContain("=== GitHub 步骤耗时 ===");
    for (const name of TEST_SHARD_JOBS)
      expect(timing).toContain(`=== GitHub 步骤耗时：${name} ===`);
    expect(timing).toContain(`${TEST_SHARD_STEPS.length + 1}. test · failure`);
    const opened: unknown[] = [];
    await f.instance.fetchFailureLog(external, (steps) => {
      opened.push(steps);
      return () => {};
    });
    expect(f.client.jobLog).toHaveBeenCalledWith(
      202,
      expect.any(Function),
      undefined,
    );
    // The failure log is split by the failed shard's own steps.
    expect(opened[0]).toEqual(jobs[2]?.steps);
    const sections = new Map<string, string>();
    const router = githubJobLog(
      jobs[2]?.steps ?? [],
      GITHUB_CHECK_NAMES,
      (name, text) => sections.set(name, (sections.get(name) ?? "") + text),
    );
    const testStep = jobs[2]?.steps.find((step) => step.name === "test");
    // Inside the shard's own test step window.
    const inside = new Date(
      Date.parse(testStep?.started_at ?? "") + 500,
    ).toISOString();
    router.write(`${inside} FAIL x.test.ts\n`);
    expect(sections.get("test")).toContain("FAIL x.test.ts");
  });

  test("a completed run with a lagging shard waits, then judges by job conclusions", async () => {
    const lagging = shard(2);
    const jobs = [
      checkJob(),
      shard(1),
      {
        ...lagging,
        steps: lagging.steps.map((step) =>
          step.name === "test"
            ? { ...step, status: "in_progress", conclusion: null }
            : step,
        ),
      },
    ];
    const f = poller(jobs);
    const result = f.instance.poll(external);
    await f.instance.tick();
    expect(f.client.jobs).toHaveBeenCalledTimes(1);
    f.advance(10 * 60_000);
    await f.instance.tick();
    const settled = await result;
    expect(settled.status).toBe("passed");
    expect(settled.note).toContain("test shard 2/2 第");
  });

  test("a lagging shard of a failed job is rejected with that job's log", async () => {
    const failing = shard(1, {}, "failure");
    const jobs = [
      checkJob(),
      {
        ...failing,
        steps: failing.steps.map((step) =>
          step.name === "test"
            ? { ...step, status: "in_progress", conclusion: null }
            : step,
        ),
      },
      shard(2),
    ];
    const f = poller(jobs, "failure");
    const result = f.instance.poll(external);
    await f.instance.tick();
    f.advance(10 * 60_000);
    await f.instance.tick();
    expect(await result).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("test shard 1/2 作业结论为 failure"),
      logSource: { jobId: 201 },
    });
  });
});
