import type {
  MemoryPrincipal,
  MemorySourceCheck,
  ProjectId,
} from "@cardigan/domain";
import { editMemoryEntry, getMemory, listMemory, Store } from "@cardigan/store";
import { expect, test } from "vitest";
import {
  NOW,
  project_id,
  seedProject,
} from "../../../packages/mcp-server/src/test-support.js";
import type { MergeGit } from "./git.js";
import { MemoryDriftObserver } from "./memory-drift.js";

/**
 * C-884: the host's drift pass. A project entry citing a repository file
 * that changed on the baseline waits for review and PM Office is rung once;
 * editing the entry to cite the new commit clears it at once. Git is read
 * again only after a memory write or the interval, and an unchanged
 * baseline reuses the result; failures leave things as they were.
 */

const owner: MemoryPrincipal = { kind: "owner" };
const MINUTE = 60_000;
const INTERVAL = 10 * MINUTE;
const HEAD = "a".repeat(40);
const NEXT = "b".repeat(40);
const NEW = "1".repeat(40);
const README = "repo:docs/design/README.md@c2f8e07d";
const at = (ms: number) => new Date(Date.parse(NOW) + ms).toISOString();

function setup() {
  const store = Store.open({ dbPath: ":memory:" });
  store.createProject({ id: project_id });
  seedProject(store);
  write(store, README, NOW);
  return store;
}

function write(store: Store, ref: string, now: string) {
  editMemoryEntry(
    store,
    project_id,
    owner,
    {
      key: "art/overall",
      kind: "rule",
      title: "整体美术风格",
      summary: "低饱和",
      body: "",
      sources: [
        { kind: "repo", ref },
        { kind: "card_entry", ref: "C-12#3" },
      ],
    },
    now,
  );
}

/** A Git fake: the baseline, and per cited commit what changed since. */
function fakeGit(state: {
  baseline: string;
  changes: Record<string, MemorySourceCheck | Error>;
  bound?: boolean;
}) {
  const calls: string[] = [];
  const git = {
    projectOf: (id: ProjectId) =>
      state.bound === false
        ? undefined
        : { project_id: id, source_repo: "/repo", base_branch: "main" },
    baseline: async () => {
      calls.push("baseline");
      if (state.baseline === "") throw new Error("no baseline");
      return state.baseline;
    },
    memorySourceCheck: async (
      _project: unknown,
      cited: string,
      baseline: string,
      path: string,
    ) => {
      calls.push(`${cited} ${baseline} ${path}`);
      const change = state.changes[cited];
      if (change instanceof Error) throw change;
      return change ?? { status: "checked" as const, commits: [] };
    },
  } as unknown as MergeGit;
  return { git, calls };
}

const clockAt = () => {
  let now = NOW;
  return {
    clock: { now: () => now },
    set: (value: string) => {
      now = value;
    },
  };
};

const driftEvents = (store: Store) =>
  store.uow
    .read((tx) => tx.events.listAfter(project_id, undefined, 0))
    .filter((e) => e.type === "memory_source_drifted");

const officeBells = (store: Store) =>
  store.listNotifications({ project_id, recipient_kind: "pm_office" });

test("a changed source puts its entry in review and rings PM Office once", async () => {
  const store = setup();
  try {
    const { git, calls } = fakeGit({
      baseline: HEAD,
      changes: { c2f8e07d: { status: "checked", commits: [NEW] } },
    });
    const time = clockAt();
    const observer = new MemoryDriftObserver(store, git, time.clock, INTERVAL);
    await observer.tick(project_id);
    expect(calls).toEqual([
      "baseline",
      `c2f8e07d ${HEAD} docs/design/README.md`,
    ]);
    expect(listMemory(store, project_id)[0]?.drift).toMatchObject([
      {
        source_ref: README,
        reason: "changed",
        latest_commit: NEW,
        commits: 1,
        baseline_branch: "main",
        baseline_sha: HEAD,
        detected_at: NOW,
      },
    ]);
    const [event] = driftEvents(store);
    expect(event?.card_id).toBeUndefined();
    expect(event?.payload).toMatchObject({
      entries: [
        {
          key: "art/overall",
          revision: 1,
          source_ref: README,
          reason: "changed",
          latest_commit: NEW,
          commits: 1,
        },
      ],
      baseline_branch: "main",
      baseline_sha: HEAD,
    });
    expect((event?.payload as { body?: string } | undefined)?.body).toContain(
      "- art/overall r1「整体美术风格」：docs/design/README.md 在 main 上有 1 个新提交",
    );
    expect(officeBells(store)).toMatchObject([
      { event_id: event?.id, kind: "comment", status: "pending" },
    ]);

    // Within the interval nothing is read.
    time.set(at(MINUTE));
    await observer.tick(project_id);
    expect(calls).toHaveLength(2);
    // After it, the baseline is read again; an unchanged one reuses the result.
    time.set(at(INTERVAL + MINUTE));
    await observer.tick(project_id);
    expect(calls).toHaveLength(3);
    // A new observer (restart) reads Git again but rings nobody again.
    await new MemoryDriftObserver(store, git, time.clock, INTERVAL).tick(
      project_id,
    );
    expect(driftEvents(store)).toHaveLength(1);
    expect(officeBells(store)).toHaveLength(1);
  } finally {
    store.close();
  }
});

test("editing the entry to cite the new commit clears it at once", async () => {
  const store = setup();
  try {
    const state = {
      baseline: HEAD,
      changes: {
        c2f8e07d: { status: "checked", commits: [NEW] },
      } as Record<string, MemorySourceCheck | Error>,
    };
    const { git } = fakeGit(state);
    const time = clockAt();
    const observer = new MemoryDriftObserver(store, git, time.clock, INTERVAL);
    await observer.tick(project_id);
    expect(listMemory(store, project_id)[0]?.drift).toHaveLength(1);
    write(store, `repo:docs/design/README.md@${NEW}`, at(MINUTE));
    time.set(at(2 * MINUTE));
    // A memory write: checked without waiting for the interval.
    await observer.tick(project_id);
    expect(listMemory(store, project_id)[0]?.drift).toBeUndefined();
    expect(
      store.database
        .prepare("SELECT COUNT(*) AS n FROM memory_source_drift")
        .get(),
    ).toEqual({ n: 0 });
    // Later the file changes again on a new baseline: a new reminder.
    state.baseline = NEXT;
    state.changes[NEW] = { status: "checked", commits: [NEXT] };
    time.set(at(INTERVAL + 3 * MINUTE));
    await observer.tick(project_id);
    expect(getMemory(store, project_id, "art/overall")?.drift).toMatchObject([
      { revision_id: expect.any(String), latest_commit: NEXT },
    ]);
    expect(driftEvents(store)).toHaveLength(2);
  } finally {
    store.close();
  }
});

test("a commit that cannot be compared is listed too", async () => {
  const store = setup();
  try {
    const { git } = fakeGit({
      baseline: HEAD,
      changes: { c2f8e07d: { status: "not_on_baseline" } },
    });
    await new MemoryDriftObserver(store, git, clockAt().clock).tick(project_id);
    expect(listMemory(store, project_id)[0]?.drift).toMatchObject([
      { reason: "not_on_baseline", latest_commit: null },
    ]);
    expect(
      (driftEvents(store)[0]?.payload as { body?: string } | undefined)?.body,
    ).toContain("docs/design/README.md@c2f8e07d 的提交不在 main 上，无法核对");
  } finally {
    store.close();
  }
});

test("Git failures and unbound projects change nothing", async () => {
  const store = setup();
  try {
    const warnings: string[] = [];
    const failing = fakeGit({
      baseline: HEAD,
      changes: { c2f8e07d: new Error("git exploded") },
    });
    await new MemoryDriftObserver(
      store,
      failing.git,
      clockAt().clock,
      INTERVAL,
      (line) => warnings.push(line),
    ).tick(project_id);
    expect(warnings).toEqual([
      `记忆 art/overall 的来源 ${README} 未能核对，下次重试：git exploded`,
    ]);
    const noBaseline = fakeGit({ baseline: "", changes: {} });
    await new MemoryDriftObserver(store, noBaseline.git, clockAt().clock).tick(
      project_id,
    );
    expect(noBaseline.calls).toEqual(["baseline"]);
    const unbound = fakeGit({ baseline: HEAD, changes: {}, bound: false });
    await new MemoryDriftObserver(store, unbound.git, clockAt().clock).tick(
      project_id,
    );
    await new MemoryDriftObserver(store, undefined, clockAt().clock).tick(
      project_id,
    );
    expect(unbound.calls).toEqual([]);
    expect(listMemory(store, project_id)[0]?.drift).toBeUndefined();
    expect(driftEvents(store)).toEqual([]);
    expect(officeBells(store)).toEqual([]);
  } finally {
    store.close();
  }
});
