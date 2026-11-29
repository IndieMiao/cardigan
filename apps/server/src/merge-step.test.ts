import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  fenceLongOperations,
  liveLongOperations,
  releaseLongOperationFence,
} from "@cardigan/host";
import { Store } from "@cardigan/store";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { MergeStageError, mergeFailureReason } from "./merge-failure.js";
import {
  batchSubject,
  DEFAULT_MERGE_STEP_TIMEOUT_MS,
  holdMergeStep,
  MERGE_STEP_LINGER_MS,
  MergeStepDeferred,
  MergeStepTimeout,
  mergeStep,
  mergeStepTimeoutMs,
  stepTimedOut,
} from "./merge-step.js";

let root: string;
let store: Store;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "cg-merge-step-"));
  store = Store.open({ dataDir: root, dbPath: ":memory:" });
  store.createProject({ id: "cardigan" });
});
afterEach(async () => {
  vi.useRealTimers();
  store.close();
  await rm(root, { recursive: true, force: true });
});

const card = { project_id: "cardigan", card_id: "C-7", subject: "合并 C-7" };
const rows = () =>
  liveLongOperations(store).map((op) => ({
    kind: op.kind,
    card_id: op.card_id,
    label: op.label,
  }));

test("C-799: a running merge step is a managed operation naming its card and step; one burst shares one row", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const seen: unknown[] = [];
  await mergeStep(store, card, "同步源仓库", () => {
    seen.push(rows());
  });
  // The next step of the same pass reuses the standing row; a step shorter
  // than the rename delay costs no write.
  await mergeStep(store, card, "读取基线", () => {
    seen.push(rows());
  });
  const first = [
    { kind: "merge_step", card_id: "C-7", label: "合并 C-7 的「同步源仓库」" },
  ];
  expect(seen).toEqual([first, first]);
  // It outlives the burst briefly, then goes.
  expect(rows()).toEqual(first);
  await vi.advanceTimersByTimeAsync(MERGE_STEP_LINGER_MS);
  expect(rows()).toEqual([]);
  // A failure keeps its stage tag and still releases the step.
  await expect(
    mergeStep(store, card, "发布合并", () => {
      throw new Error("push rejected");
    }),
  ).rejects.toMatchObject({ stage: "发布合并" });
  await expect(
    mergeStep(store, card, "发布合并", () => {
      throw new Error("push rejected");
    }),
  ).rejects.toBeInstanceOf(MergeStageError);
  await vi.advanceTimersByTimeAsync(MERGE_STEP_LINGER_MS);
  expect(rows()).toEqual([]);
});

test("C-799: under a restart fence no step starts, an idle row goes at once, and a running step ends without the linger", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  // No row yet: registration and the fence check are one transaction.
  fenceLongOperations(store);
  const work = vi.fn();
  await expect(mergeStep(store, card, "同步源仓库", work)).rejects.toEqual(
    new MergeStepDeferred("合并 C-7 的「同步源仓库」"),
  );
  expect(work).not.toHaveBeenCalled();
  releaseLongOperationFence(store);
  // A lingering row: a fence taken now sees it; the next step does not start
  // and the row is dropped so the restart need not wait out the linger.
  await mergeStep(store, card, "同步源仓库", () => {});
  expect(fenceLongOperations(store)).toHaveLength(1);
  expect(() => holdMergeStep(store, card, "读取基线")).toThrow(
    MergeStepDeferred,
  );
  expect(rows()).toEqual([]);
  releaseLongOperationFence(store);
  // A step running when the fence comes is waited for; its end frees the
  // registry immediately.
  const release = holdMergeStep(store, card, "发布合并");
  expect(fenceLongOperations(store)).toHaveLength(1);
  release();
  release();
  expect(rows()).toEqual([]);
  releaseLongOperationFence(store);
});

test("C-799: overlapping steps keep the row until the last one ends; it names a running step or one that ended within the delay", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  store.createProject({ id: "other" });
  const named = () =>
    liveLongOperations(store).map((op) => [
      op.project_id,
      op.card_id,
      op.label,
    ]);
  const a = holdMergeStep(store, card, "同步源仓库");
  const b = holdMergeStep(
    store,
    { project_id: "other", card_id: "C-3", subject: "合并 C-3" },
    "发布合并",
  );
  // The row names a running step, the first one while it runs.
  expect(named()).toEqual([["cardigan", "C-7", "合并 C-7 的「同步源仓库」"]]);
  const before = fenceLongOperations(store);
  releaseLongOperationFence(store);
  a();
  await vi.advanceTimersByTimeAsync(MERGE_STEP_LINGER_MS - 1);
  expect(named()).toEqual([["cardigan", "C-7", "合并 C-7 的「同步源仓库」"]]);
  await vi.advanceTimersByTimeAsync(1);
  // V-3519: the step that ended is no longer named; the running one in the
  // other project is, on the same row (a fence taken earlier still sees it).
  const after = fenceLongOperations(store);
  releaseLongOperationFence(store);
  expect(
    after.map((op) => [op.id, op.project_id, op.card_id, op.label]),
  ).toEqual([[before[0]?.id, "other", "C-3", "合并 C-3 的「发布合并」"]]);
  // A step that starts after the named one ended is named in turn once it
  // outlasts the delay; one starting while the named one runs changes
  // nothing.
  b();
  const c = holdMergeStep(
    store,
    { project_id: "cardigan", card_id: "C-9", subject: "合并 C-9" },
    "同步源仓库",
  );
  await vi.advanceTimersByTimeAsync(MERGE_STEP_LINGER_MS);
  expect(named()).toEqual([["cardigan", "C-9", "合并 C-9 的「同步源仓库」"]]);
  const d = holdMergeStep(store, card, "读取基线");
  await vi.advanceTimersByTimeAsync(MERGE_STEP_LINGER_MS * 4);
  expect(named()).toEqual([["cardigan", "C-9", "合并 C-9 的「同步源仓库」"]]);
  c();
  await vi.advanceTimersByTimeAsync(MERGE_STEP_LINGER_MS);
  expect(named()).toEqual([["cardigan", "C-7", "合并 C-7 的「读取基线」"]]);
  d();
  await vi.advanceTimersByTimeAsync(MERGE_STEP_LINGER_MS);
  expect(rows()).toEqual([]);
});

test("C-799: a batch names its id and members, bounded", () => {
  expect(
    batchSubject({
      id: "MB-122",
      members: ["C-787", "C-789", "C-783"].map((card_id) => ({ card_id })),
    }),
  ).toBe("批次 MB-122（C-787、C-789、C-783）");
  const many = batchSubject({
    id: "MB-9",
    members: Array.from({ length: 12 }, (_, i) => ({ card_id: `C-${i}` })),
  });
  expect(many.endsWith(" 等 12 张）")).toBe(true);
  expect(many).not.toContain("C-8");
});

test("C-854: a step that never settles fails with its stage and deadline, aborts its work and releases the managed operation", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let signal: AbortSignal | undefined;
  const step = mergeStep(
    store,
    card,
    "同步源仓库",
    (s) => {
      signal = s;
      return new Promise<never>(() => {});
    },
    5_000,
  );
  const failure = step.catch((error: unknown) => error);
  expect(rows()).toEqual([
    { kind: "merge_step", card_id: "C-7", label: "合并 C-7 的「同步源仓库」" },
  ]);
  await vi.advanceTimersByTimeAsync(4_999);
  expect(signal?.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  const error = await failure;
  expect(error).toBeInstanceOf(MergeStageError);
  expect(error).toMatchObject({ stage: "同步源仓库" });
  expect((error as MergeStageError).cause).toBeInstanceOf(MergeStepTimeout);
  expect(stepTimedOut(error)).toBe(true);
  expect(mergeFailureReason("C-7", error, "检查或结果记录")).toBe(
    "合并 C-7 在「同步源仓库」环节失败：超过 5 秒未返回，已中止该步骤（限时 CARDIGAN_MERGE_STEP_TIMEOUT_MS）。未发布未经检查的代码",
  );
  // The abandoned work sees the abort; a restart no longer waits for it.
  expect(signal?.aborted).toBe(true);
  expect(signal?.reason).toBeInstanceOf(MergeStepTimeout);
  await vi.advanceTimersByTimeAsync(MERGE_STEP_LINGER_MS);
  expect(rows()).toEqual([]);
  // A step that finishes in time keeps its result and its own failures.
  await expect(
    mergeStep(store, card, "读取基线", () => "sha", 5_000),
  ).resolves.toBe("sha");
  const plain = await mergeStep(
    store,
    card,
    "读取基线",
    () => {
      throw new Error("bad ref");
    },
    5_000,
  ).catch((e: unknown) => e);
  expect(stepTimedOut(plain)).toBe(false);
});

test("C-854: the step deadline defaults to 10 minutes and rejects an invalid setting", () => {
  expect(mergeStepTimeoutMs({})).toBe(DEFAULT_MERGE_STEP_TIMEOUT_MS);
  expect(DEFAULT_MERGE_STEP_TIMEOUT_MS).toBe(600_000);
  expect(mergeStepTimeoutMs({ CARDIGAN_MERGE_STEP_TIMEOUT_MS: "1500" })).toBe(
    1500,
  );
  for (const raw of ["0", "-1", "1.5", "soon", "2147483648"])
    expect(() =>
      mergeStepTimeoutMs({ CARDIGAN_MERGE_STEP_TIMEOUT_MS: raw }),
    ).toThrow(/CARDIGAN_MERGE_STEP_TIMEOUT_MS/);
});

test("C-854: a Git child killed by a signal without output is named, not 未知错误", () => {
  const killed = Object.assign(
    new Error("Command failed: git -c protocol.allow=never fetch --atomic\n"),
    { code: null, signal: "SIGTERM", killed: false },
  );
  expect(
    mergeFailureReason("C-7", new MergeStageError("同步源仓库", killed)),
  ).toBe(
    "合并 C-7 在「同步源仓库」环节失败：Git 进程被信号 SIGTERM 终止，无错误输出。未发布未经检查的代码",
  );
});
