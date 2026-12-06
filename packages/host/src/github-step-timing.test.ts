import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import {
  formatGithubDuration,
  formatGithubStepTiming,
  githubStepTiming,
} from "./github-step-timing.js";
import { createMergeCheckLog } from "./merge-gate-log.js";
import type { CheckoutResult } from "./temporary-checkout.js";

const run = { created_at: "2026-12-06T07:00:00Z" };
const step = (
  name: string,
  conclusion: string | null,
  started_at?: string | null,
  completed_at?: string | null,
) => ({
  name,
  conclusion,
  ...(started_at !== undefined ? { started_at } : {}),
  ...(completed_at !== undefined ? { completed_at } : {}),
});

test("C-894: timed steps list name, conclusion, start, end, duration and the queue wait", () => {
  const text = formatGithubStepTiming(
    githubStepTiming(run, {
      started_at: "2026-12-06T07:01:05Z",
      completed_at: "2026-12-06T08:03:10Z",
      steps: [
        step(
          "Set up job",
          "success",
          "2026-12-06T07:01:05Z",
          "2026-12-06T07:01:07Z",
        ),
        step(
          "build",
          "success",
          "2026-12-06T07:01:07Z",
          "2026-12-06T07:04:30Z",
        ),
        step(
          "test",
          "failure",
          "2026-12-06T07:04:30.000Z",
          "2026-12-06T08:03:10Z",
        ),
      ],
    }),
  );
  expect(text.split("\n")).toEqual([
    "=== GitHub 步骤耗时 ===",
    "排队：1 分 5 秒（运行创建 2026-12-06T07:00:00Z，作业开始 2026-12-06T07:01:05Z）",
    "作业：1 小时 2 分 5 秒（开始 2026-12-06T07:01:05Z，结束 2026-12-06T08:03:10Z）",
    "1. Set up job · success · 2026-12-06T07:01:05Z → 2026-12-06T07:01:07Z · 2 秒",
    "2. build · success · 2026-12-06T07:01:07Z → 2026-12-06T07:04:30Z · 3 分 23 秒",
    "3. test · failure · 2026-12-06T07:04:30Z → 2026-12-06T08:03:10Z · 58 分 40 秒",
    "",
  ]);
});

test("C-894: missing or malformed times read 未知 without throwing", () => {
  const text = formatGithubStepTiming(
    githubStepTiming(
      { created_at: "not a date" },
      {
        steps: [
          step("install", "success"),
          step("build", null, "2026-12-06T07:01:07Z", null),
          step(
            "lint",
            "success",
            "2026-12-06T07:05:00Z",
            "2026-12-06T07:04:00Z",
          ),
          { name: 42, conclusion: "bad\nvalue" } as never,
        ],
      },
    ),
  );
  expect(text.split("\n")).toEqual([
    "=== GitHub 步骤耗时 ===",
    "排队：未知（运行创建 未知，作业开始 未知）",
    "作业：未知（开始 未知，结束 未知）",
    "1. install · success · 未知 → 未知 · 未知",
    "2. build · 未知 · 2026-12-06T07:01:07Z → 未知 · 未知",
    "3. lint · success · 2026-12-06T07:05:00Z → 2026-12-06T07:04:00Z · 未知",
    "4. 未知 · 未知 · 未知 → 未知 · 未知",
    "",
  ]);
  expect(
    formatGithubStepTiming(githubStepTiming(run, { steps: [] })),
  ).toContain("没有步骤记录");
  expect(
    formatGithubStepTiming(
      githubStepTiming(run, { steps: undefined as never }),
    ),
  ).toContain("没有步骤记录");
});

test("C-894: skipped steps keep their skipped conclusion with or without times", () => {
  const text = formatGithubStepTiming(
    githubStepTiming(run, {
      started_at: "2026-12-06T07:00:10Z",
      steps: [
        step("e2e", "skipped", "2026-12-06T07:09:00Z", "2026-12-06T07:09:00Z"),
        step("Recovered vitest-timeout", "skipped", null, null),
      ],
    }),
  );
  expect(text).toContain(
    "1. e2e · skipped · 2026-12-06T07:09:00Z → 2026-12-06T07:09:00Z · 0 秒",
  );
  expect(text).toContain(
    "2. Recovered vitest-timeout · skipped · 未知 → 未知 · 未知",
  );
  expect(text).toContain("排队：10 秒");
});

test("C-894: durations and step names stay bounded", () => {
  expect(formatGithubDuration(0, 59_400)).toBe("59 秒");
  expect(formatGithubDuration(0, 3_600_000)).toBe("1 小时 0 分 0 秒");
  expect(formatGithubDuration(undefined, 1)).toBe("未知");
  const many = githubStepTiming(run, {
    steps: Array.from({ length: 250 }, (_, i) =>
      step(`${"x".repeat(300)}${i}`, "success"),
    ),
  });
  expect(many.steps).toHaveLength(200);
  const line = formatGithubStepTiming(many).split("\n")[3] ?? "";
  expect(line.startsWith(`1. ${"x".repeat(200)}… · success`)).toBe(true);
});

const passed: CheckoutResult = {
  status: "passed",
  checks: [{ name: "build", status: "passed", exit_code: 0 }],
  cleanup_errors: [],
};

test("C-894: the check log shows GitHub timing, but executors without it log as before", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "c894-"));
  try {
    const github = await createMergeCheckLog({
      dataDir,
      project: "p",
      attempt: "github",
      env: { SECRET: "secret-step-value-1234567890" },
    });
    const finished = await github.finish({
      ...passed,
      githubTiming: githubStepTiming(run, {
        started_at: "2026-12-06T07:00:30Z",
        steps: [
          step(
            "build secret-step-value-1234567890",
            "success",
            "2026-12-06T07:00:30Z",
            "2026-12-06T07:02:00Z",
          ),
        ],
      }),
    });
    expect(finished).not.toHaveProperty("githubTiming");
    const text = await readFile(
      join(dataDir, "merge-gate/logs/p", finished.log_ref),
      "utf8",
    );
    expect(text).toContain("=== GitHub 步骤耗时 ===");
    expect(text).toContain("排队：30 秒");
    expect(text).toContain(
      "1. build [REDACTED] · success · 2026-12-06T07:00:30Z → 2026-12-06T07:02:00Z · 1 分 30 秒",
    );
    expect(text).not.toContain("secret-step-value");
    // Timing precedes the per-check sections so the first page shows it.
    expect(text.indexOf("GitHub 步骤耗时")).toBeLessThan(
      text.indexOf("=== build ==="),
    );

    const failed = await createMergeCheckLog({
      dataDir,
      project: "p",
      attempt: "failed",
    });
    const failedLog = await failed.finish({
      status: "failed",
      checks: [{ name: "test", status: "failed", exit_code: 1 }],
      cleanup_errors: [],
      githubTiming: githubStepTiming(run, { steps: [step("test", "failure")] }),
    });
    const failedText = await readFile(
      join(dataDir, "merge-gate/logs/p", failedLog.log_ref),
      "utf8",
    );
    expect(failedText.indexOf("检查 test 未通过")).toBeLessThan(
      failedText.indexOf("GitHub 步骤耗时"),
    );

    const local = await createMergeCheckLog({
      dataDir,
      project: "p",
      attempt: "local",
    });
    const localLog = await local.finish(passed);
    expect(
      await readFile(
        join(dataDir, "merge-gate/logs/p", localLog.log_ref),
        "utf8",
      ),
    ).toBe("合并检查 p / local\n\n=== build ===\n未输出内容\n\n检查全部通过\n");
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});
