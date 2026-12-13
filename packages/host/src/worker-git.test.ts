import {
  type ExecutionConfig,
  WorkerPreparationFailure,
  workerGit,
  workerGitFailure,
} from "@cardigan/runtime-herdr";
import { afterEach, expect, test, vi } from "vitest";
import { launchFailureReason } from "./launch-publish.js";
import { describePreparationFailure } from "./wake-preparation.js";
import { explainStaleGitHelper, WorkerGitTransport } from "./worker-git.js";
import { observedStaleGitHelpers } from "./worker-readiness.js";

vi.mock("./worker-readiness.js", () => ({
  observedStaleGitHelpers: vi.fn(() => []),
}));
vi.mock("@cardigan/runtime-herdr", async (original) => ({
  ...(await original<typeof import("@cardigan/runtime-herdr")>()),
  workerGit: vi.fn(),
}));
afterEach(() => vi.resetAllMocks());

const execution: Extract<ExecutionConfig, { mode: "agent-ssh" }> = {
  mode: "agent-ssh",
  dataDir: "/private/data",
  agentRoot: "/workers/fixture",
  machine: "fixture-worker",
  gid: 2001,
  identityFile: "/private/key",
  knownHostsFile: "/private/known-hosts",
  target: {
    project_id: "fixture",
    machine_id: "worker-a",
    session: "fixture",
    generation: "one",
    fingerprint: "a".repeat(64),
  },
  gitHelper: { python: "/usr/bin/python3", path: "/opt/worker/worker-git.py" },
};
// The diagnostic an old worker-git.py produced on a pack push (SEN-C-794).
const denied = () =>
  workerGitFailure("receive-pack", {
    code: 128,
    stderr:
      "fatal: Could not read from remote repository.\nPlease make sure you have the correct access rights\nssh: Permission denied",
  });

// C-997: a fetch that fails on a machine whose readiness found a drifted Git
// helper says so, instead of only a permission error.
test("a Git failure on a binding with a stale Git helper names the helper first", () => {
  vi.mocked(observedStaleGitHelpers).mockReturnValue(["worker-git.py"]);
  const error = explainStaleGitHelper(execution, denied());
  expect(error).toBeInstanceOf(WorkerPreparationFailure);
  const message = (error as Error).message;
  expect(message).toMatch(
    /^本机 worker-git\.py 与当前部署不一致（helper 版本过旧），拉取或交付失败多半由此引起，请先按待办升级 helper：Worker Git operation failed \(receive-pack: /u,
  );
  // Explaining twice never repeats the hint.
  expect((explainStaleGitHelper(execution, error) as Error).message).toBe(
    message,
  );
  expect(observedStaleGitHelpers).toHaveBeenCalledWith(
    execution.target?.fingerprint,
  );
  // The Run's failure line and the launch failure reason both keep it.
  const failure = describePreparationFailure(error);
  expect(failure.message).toContain("worker-git.py 与当前部署不一致");
  expect(failure.message).toContain("Worker Git operation failed");
  expect(launchFailureReason("directory preparation", error, {})).toContain(
    "worker-git.py 与当前部署不一致",
  );
});

test("a Git failure is unchanged when the latest readiness found the Git helpers current", () => {
  const error = denied();
  const message = error.message;
  expect(explainStaleGitHelper(execution, error)).toBe(error);
  expect(error.message).toBe(message);
  expect(explainStaleGitHelper(execution, "not an error")).toBe("not an error");
});

test("worker Git operations through the transport carry the stale helper", async () => {
  vi.mocked(observedStaleGitHelpers).mockReturnValue([
    "worker-git.py",
    "worker-primitives.py",
  ]);
  vi.mocked(workerGit).mockRejectedValue(denied());
  const transport = new WorkerGitTransport(execution, "fixture", "A-1");
  await expect(
    transport.files.exists("/workers/fixture/repos/fixture"),
  ).rejects.toThrow(
    /^本机 worker-git\.py、worker-primitives\.py 与当前部署不一致/u,
  );
});
