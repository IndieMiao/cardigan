/**
 * C-894: step timing copied from the jobs response the poller already read.
 * Never fetched separately; values are provider data and are re-validated
 * when formatted, so a missing or malformed time reads as "未知".
 */
interface StepTimingRow {
  readonly name: unknown;
  readonly conclusion: unknown;
  readonly started_at?: unknown;
  readonly completed_at?: unknown;
}
export interface GithubStepTiming {
  readonly run_created_at?: unknown;
  readonly job_started_at?: unknown;
  readonly job_completed_at?: unknown;
  readonly steps: readonly StepTimingRow[];
  /** C-916: further jobs of the same run (test shards), each in its own section. */
  readonly jobs?: readonly {
    readonly name: unknown;
    readonly job_started_at?: unknown;
    readonly job_completed_at?: unknown;
    readonly steps: readonly StepTimingRow[];
  }[];
}

const MAX_STEPS = 200;
const MAX_NAME = 200;
const UNKNOWN = "未知";

// Structural shapes keep this module free of the GitHub client (no cycle via
// temporary-checkout); the poller passes its verified run and bound job.
interface TimedRun {
  readonly created_at: string;
}
interface TimedJob {
  readonly name?: string;
  readonly started_at?: string | null;
  readonly completed_at?: string | null;
  readonly steps: readonly {
    readonly name: string;
    readonly conclusion: string | null;
    readonly started_at?: string | null;
    readonly completed_at?: string | null;
  }[];
}
const MAX_JOBS = 8;
const rows = (job: TimedJob): StepTimingRow[] =>
  (Array.isArray(job.steps) ? job.steps : [])
    .slice(0, MAX_STEPS)
    .map((step) => ({
      name: step?.name,
      conclusion: step?.conclusion,
      started_at: step?.started_at,
      completed_at: step?.completed_at,
    }));
export function githubStepTiming(
  run: TimedRun,
  job: TimedJob,
  ...more: readonly TimedJob[]
): GithubStepTiming {
  return {
    run_created_at: run.created_at,
    job_started_at: job.started_at,
    job_completed_at: job.completed_at,
    steps: rows(job),
    ...(more.length
      ? {
          jobs: more.slice(0, MAX_JOBS).map((extra) => ({
            name: extra.name,
            job_started_at: extra.started_at,
            job_completed_at: extra.completed_at,
            steps: rows(extra),
          })),
        }
      : {}),
  };
}

function instant(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}
function shownTime(ms: number | undefined) {
  return ms === undefined
    ? UNKNOWN
    : new Date(ms).toISOString().replace(".000Z", "Z");
}
/** Whole seconds; GitHub step boundaries have one-second precision. */
export function formatGithubDuration(from?: number, to?: number): string {
  if (from === undefined || to === undefined || to < from) return UNKNOWN;
  let seconds = Math.round((to - from) / 1000);
  const hours = Math.floor(seconds / 3600);
  seconds -= hours * 3600;
  const minutes = Math.floor(seconds / 60);
  seconds -= minutes * 60;
  return [
    hours ? `${hours} 小时` : "",
    hours || minutes ? `${minutes} 分` : "",
    `${seconds} 秒`,
  ]
    .filter(Boolean)
    .join(" ");
}
function shownName(value: unknown) {
  if (typeof value !== "string") return UNKNOWN;
  const flat = value.replace(/[\p{Cc}\p{Cf}]+/gu, " ").trim();
  if (!flat) return UNKNOWN;
  return flat.length > MAX_NAME ? `${flat.slice(0, MAX_NAME)}…` : flat;
}
function shownConclusion(value: unknown) {
  return typeof value === "string" && /^[a-z_]{1,32}$/u.test(value)
    ? value
    : UNKNOWN;
}

/** Plain-text section for the check log; the caller redacts it. */
export function formatGithubStepTiming(timing: GithubStepTiming): string {
  const created = instant(timing.run_created_at);
  const started = instant(timing.job_started_at);
  const completed = instant(timing.job_completed_at);
  const lines = [
    "=== GitHub 步骤耗时 ===",
    `排队：${formatGithubDuration(created, started)}（运行创建 ${shownTime(created)}，作业开始 ${shownTime(started)}）`,
    `作业：${formatGithubDuration(started, completed)}（开始 ${shownTime(started)}，结束 ${shownTime(completed)}）`,
  ];
  stepLines(lines, timing.steps);
  for (const job of Array.isArray(timing.jobs) ? timing.jobs : []) {
    const from = instant(job.job_started_at);
    const to = instant(job.job_completed_at);
    lines.push(
      "",
      `=== GitHub 步骤耗时：${shownName(job.name)} ===`,
      `排队：${formatGithubDuration(created, from)}（运行创建 ${shownTime(created)}，作业开始 ${shownTime(from)}）`,
      `作业：${formatGithubDuration(from, to)}（开始 ${shownTime(from)}，结束 ${shownTime(to)}）`,
    );
    stepLines(lines, Array.isArray(job.steps) ? job.steps : []);
  }
  return `${lines.join("\n")}\n`;
}
function stepLines(lines: string[], steps: readonly StepTimingRow[]) {
  if (!steps.length) lines.push("没有步骤记录");
  steps.forEach((step, index) => {
    const from = instant(step.started_at);
    const to = instant(step.completed_at);
    lines.push(
      `${index + 1}. ${shownName(step.name)} · ${shownConclusion(step.conclusion)} · ${shownTime(from)} → ${shownTime(to)} · ${formatGithubDuration(from, to)}`,
    );
  });
}
