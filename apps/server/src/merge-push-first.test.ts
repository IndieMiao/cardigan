import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProjectId } from "@cardigan/domain";
import type { RemoteHeadResult } from "@cardigan/git-transport";
import { loadCommandState } from "@cardigan/mcp-server";
import { Store } from "@cardigan/store";
import { afterEach, expect, test, vi } from "vitest";
import { MergePushExecutor, type MergePushOptions } from "./merge-push-loop.js";

// C-1057: `project new` pushes the initial commit itself. The first merge push
// reads the remote head with the route's key instead of asking the human.
const cleanup: (() => void)[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const close of cleanup.splice(0)) close();
});

const A = "a".repeat(40),
  B = "b".repeat(40);
function fixture(remote: RemoteHeadResult) {
  const dataDir = mkdtempSync(join(tmpdir(), "cg-push-first-"));
  const project_id = "push-first" as ProjectId;
  const project = { project_id, source_repo: "/unused", base_branch: "main" };
  const config = {
    target: "f".repeat(64),
    branch: "main",
    baseBranch: "main",
    registered: true,
    remote: "file:///unused",
  };
  let time = Date.parse("2035-01-01T00:00:00.000Z");
  const clock = { now: () => new Date(time).toISOString() };
  const store = Store.open({ dataDir, clock });
  store.createProject({ id: project_id, name: "First push fixture" });
  cleanup.push(() => {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  // No push record yet: central main was A (project new), one merge made B.
  store.uow.run((tx) => {
    const append = (type: string, payload: Record<string, unknown>) => {
      const id = tx.ids.nextEventId();
      tx.events.append(project_id, {
        id,
        seq: tx.ids.nextEventSequence(project_id),
        type,
        actor: { kind: "system", project_id },
        payload,
        created_at: clock.now(),
      });
      return id;
    };
    const merge_event_id = append("card_merged", {
      result: { kind: "merged", previous_sha: A, merge_sha: B },
    });
    append("merge_push_queued", {
      target: config.target,
      branch: config.branch,
      sha: B,
      merge_event_id,
    });
  });
  const push = vi
    .fn<NonNullable<MergePushOptions["git"]["push"]>>()
    .mockResolvedValue({ status: "pushed" });
  const remoteHead = vi
    .fn<NonNullable<MergePushOptions["git"]["remoteHead"]>>()
    .mockResolvedValue(remote);
  const git: MergePushOptions["git"] = {
    projectOf: () => project,
    push,
    remoteHead,
    pushRange: async () => ({
      head: B,
      chain: [
        { sha: B, parent: A, author: "F", committer: "F", subject: "merge" },
      ],
      truncated: false,
    }),
  };
  const errors: unknown[] = [];
  const executor = () =>
    new MergePushExecutor({
      store,
      git,
      clock,
      onError: (e) => errors.push(e),
      configuration: {
        errors: [],
        forProject: () => ({
          status: "enabled",
          checks: [],
          env: {},
          totalTimeoutMs: 1000,
          push: [config],
        }),
      },
    });
  const state = () => store.uow.read((tx) => loadCommandState(tx, project_id));
  const events = (type: string) =>
    state().events.filter((e) => e.type === type);
  return {
    push,
    remoteHead,
    executor,
    state,
    events,
    errors,
    advance: (ms: number) => {
      time += ms;
    },
  };
}

test("FEY-H-3: remote main equals the central boundary, so the first push goes out without a Needs You item", async () => {
  const f = fixture({ status: "read", sha: A });
  await f.executor().tick();
  expect(f.remoteHead).toHaveBeenCalledTimes(1);
  expect(f.push).toHaveBeenCalledTimes(1);
  expect(f.events("merge_push_held")).toHaveLength(0);
  expect(f.state().human_actions).toHaveLength(0);
  expect(
    (
      f.events("merge_push_boundary_verified")[0]?.payload as
        | { description?: string }
        | undefined
    )?.description,
  ).toContain("与中心 main 的推送起点一致");
  expect(
    (
      f.events("merge_pushed")[0]?.payload as
        | { description?: string }
        | undefined
    )?.description,
  ).toContain("与中心一致");
  expect(f.errors).toEqual([]);
});

test("a remote main with commits the center lacks still pauses for the human", async () => {
  const f = fixture({ status: "read", sha: "d".repeat(40) });
  await f.executor().tick();
  expect(f.push).not.toHaveBeenCalled();
  expect(f.events("merge_push_held")[0]?.payload).toMatchObject({
    reasons: ["boundary"],
    remote_head: "d".repeat(40),
  });
  expect(f.state().human_actions[0]?.instructions).toContain(
    `当前为 ${"d".repeat(12)}，不在中心 main`,
  );
});

test("an unreadable remote trusts nothing: nothing is pushed and the failure backs off with its reason", async () => {
  const f = fixture({ status: "failed", reason: "network", exit_code: 128 });
  await f.executor().tick();
  await f.executor().tick();
  expect(f.remoteHead).toHaveBeenCalledTimes(1);
  expect(f.push).not.toHaveBeenCalled();
  expect(f.events("merge_push_failed")[0]?.payload).toMatchObject({
    reason: "network",
    remote_read: true,
    description: "读取远程 main 当前提交时网络连接失败，未推送，将按退避重试",
  });
  expect(f.events("merge_push_held")).toHaveLength(0);
  // The next attempt reads the remote again; a readable equal head pushes.
  f.remoteHead.mockResolvedValue({ status: "read", sha: A });
  f.advance(60_000);
  await f.executor().tick();
  expect(f.remoteHead).toHaveBeenCalledTimes(2);
  expect(f.push).toHaveBeenCalledTimes(1);
  expect(f.events("merge_pushed")).toHaveLength(1);
  expect(f.errors).toEqual([]);
});
