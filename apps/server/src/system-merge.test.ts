import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type EntityChange,
  type ProjectId,
  setProjectPreferences,
  systemConfirmMerge,
  updateCard,
} from "@cardigan/domain";
import { loadCommandState, persistEffect } from "@cardigan/mcp-server";
import { Store } from "@cardigan/store";
import { expect, test, vi } from "vitest";
import { systemMergeFixture } from "../../../packages/domain/src/commands/system-merge/test-fixtures.js";
import type { MergeGit } from "./git.js";
import { MergeExecutor, runSystemCommand } from "./merge-loop.js";
import { needsYou } from "./web/read.js";

async function setup() {
  const fixture = await systemMergeFixture();
  // Use normal domain check transitions before saving the synthetic future snapshot.
  fixture.check();
  const state = fixture.f.state;
  const project = state.project_id as ProjectId;
  const root = mkdtempSync(join(tmpdir(), "cardigan-system-merge-"));
  const store = Store.open({ dataDir: root });
  store.createProject({ id: project });
  const clock = { now: () => "2026-01-02T00:00:00Z" };
  store.uow.run((tx) => {
    const keys = [
      "machines",
      "project_preferences",
      "cards",
      "work_items",
      "assignments",
      "runs",
      "deliveries",
      "reviews",
      "decisions",
    ] as const;
    const changes = keys.flatMap((collection) =>
      (state[collection] ?? []).map((entity) => ({ collection, entity })),
    ) as EntityChange[];
    persistEffect(tx, project, {
      data: null,
      changes,
      events: state.events,
      timeline: [],
      token_requests: [],
    });
    // Snapshot import preserves the counters used by subsequent real transactions.
    for (const kind of [
      "card",
      "work_item",
      "assignment",
      "run",
      "delivery",
      "review",
      "decision",
    ] as const) {
      const lists = {
        card: state.cards,
        work_item: state.work_items,
        assignment: state.assignments,
        run: state.runs,
        delivery: state.deliveries,
        review: state.reviews,
        decision: state.decisions,
      };
      const maximum = Math.max(
        0,
        ...lists[kind].map((e) => Number(e.id.replace(/\D/g, ""))),
      );
      for (let n = 0; n < maximum; n++) tx.ids.next(project, kind);
    }
    for (const card of [undefined, ...state.cards.map((c) => c.id)]) {
      const max = Math.max(
        0,
        ...state.events.filter((e) => e.card_id === card).map((e) => e.seq),
      );
      for (let n = 0; n < max; n++) tx.ids.nextEventSequence(project, card);
    }
  });
  let current = store;
  const read = () => current.uow.read((tx) => loadCommandState(tx, project));
  const reopen = () => {
    current.close();
    current = Store.open({ dataDir: root });
    return current;
  };
  const close = () => {
    current.close();
    rmSync(root, { recursive: true, force: true });
  };
  return {
    store,
    root,
    openPeer: () => Store.open({ dataDir: root }),
    project,
    state,
    q: fixture.q,
    clock,
    read,
    reopen,
    close,
  };
}

function publisher(project: ProjectId, mutate?: () => void) {
  const published = vi.fn();
  const git: MergeGit = {
    projectOf: () => ({
      project_id: project,
      source_repo: "synthetic-source",
      base_branch: "main",
    }),
    sync: async () => "up_to_date",
    merge: async () => {
      throw new Error("Expected guarded publication");
    },
    prepare: async () => {
      mutate?.();
      return {
        status: "candidate",
        candidate_sha: "d".repeat(40),
        previous_sha: "b".repeat(40),
        tree_sha: "c".repeat(40),
      };
    },
    publish: async (_project, _completion, candidate, guard) =>
      guard(published)
        ? {
            status: "merged",
            merge_sha: candidate.candidate_sha,
            previous_sha: candidate.previous_sha,
            tree_sha: candidate.tree_sha,
          }
        : { status: "stale" },
  };
  return { git, published };
}

test("C-577: a disabled gate hands the stored system decision back once, even with a historical pass", async () => {
  const f = await setup();
  try {
    const { git, published } = publisher(f.project);
    const loop = new MergeExecutor({
      store: f.store,
      clock: f.clock,
      git,
      gate: {
        configuration: {
          errors: [],
          forProject: () => ({ status: "disabled" }),
        },
        execution: { mode: "local", dataDir: f.root },
      },
    });
    await loop.tick();
    expect(f.read().decisions.find((q) => q.id === f.q.id)).toMatchObject({
      decider: "human",
      status: "open",
      target: f.q.target,
    });
    expect(
      needsYou(f.read(), f.clock.now(), "disabled").decisions.map((q) => q.id),
    ).toContain(f.q.id);
    await loop.tick();
    expect(
      f
        .read()
        .events.filter(
          (e) =>
            e.type === "decision_requested" &&
            (e.payload as { previous_decider?: string }).previous_decider ===
              "system",
        ),
    ).toHaveLength(1);
    expect(published).not.toHaveBeenCalled();
    expect(loop.confirmationErrorCount).toBe(0);
  } finally {
    f.close();
  }
});

test("A3: merge loop confirms once, produces only a Needs You notice, and records done through fake guarded publisher", async () => {
  const f = await setup();
  try {
    const { git, published } = publisher(f.project);
    const executor = new MergeExecutor({ store: f.store, git, clock: f.clock });
    await Promise.all([executor.tick(), executor.tick()]);
    expect(published).toHaveBeenCalledTimes(1);
    expect(f.read().cards[0]?.status).toBe("done");
    expect(
      f.read().events.filter((e) => e.type === "decision_resolved"),
    ).toHaveLength(1);
    const view = needsYou(f.read(), f.clock.now(), "enabled");
    expect(view.decisions).toEqual([]);
    expect(view.notices).toMatchObject([
      { kind: "merge", resolved_by: "system" },
    ]);
  } finally {
    f.close();
  }
});

test("A3: separate connections, restart and failed commits cannot duplicate or lose a system resolution", async () => {
  const f = await setup();
  try {
    expect(() =>
      f.store.uow.run((tx) => {
        const result = systemConfirmMerge(
          loadCommandState(tx, f.project),
          { kind: "system", project_id: f.project },
          { decision_id: f.q.id },
          { clock: f.clock, ids: tx.ids },
        );
        if (!result.ok) throw new Error(result.error.message);
        persistEffect(tx, f.project, result.value);
        throw new Error("rollback");
      }),
    ).toThrow("rollback");
    expect(f.read().decisions[0]?.status).toBe("open");
    const resolve = (store: Store) =>
      runSystemCommand(
        store,
        f.project,
        (s, a, p) => systemConfirmMerge(s, a, { decision_id: f.q.id }, p),
        f.clock,
      );
    const peer = f.openPeer();
    try {
      expect(resolve(f.store).ok).toBe(true);
      expect(resolve(peer).ok).toBe(true);
    } finally {
      peer.close();
    }
    const restarted = f.reopen();
    expect(resolve(restarted).ok).toBe(true);
    expect(
      f.read().events.filter((e) => e.type === "decision_resolved"),
    ).toHaveLength(1);
    const { git, published } = publisher(f.project);
    await new MergeExecutor({ store: restarted, git, clock: f.clock }).tick();
    expect(published).toHaveBeenCalledTimes(1);
  } finally {
    f.close();
  }
});

test.each(["pause", "human condition"])(
  "A3: %s committed after preparation prevents publication; next tick reconciles authority",
  async (change) => {
    const f = await setup();
    try {
      let changed = false;
      const { git, published } = publisher(f.project, () => {
        if (changed) return;
        changed = true;
        f.store.uow.run((tx) => {
          if (change === "pause") {
            const result = setProjectPreferences(
              loadCommandState(tx, f.project),
              {
                kind: "human" as const,
                project_id: f.project,
                member_id: "M-1",
                project_role: "owner" as const,
                via: "cli" as const,
              },
              { auto_merge_paused: true },
              { clock: f.clock, ids: tx.ids },
            );
            if (!result.ok) throw new Error(result.error.message);
            persistEffect(tx, f.project, result.value);
          } else {
            const card = tx.cards.list(f.project)[0];
            if (!card) throw new Error("Missing fixture card");
            tx.cards.put(f.project, { ...card, sensitive: true });
          }
        });
      });
      const executor = new MergeExecutor({
        store: f.store,
        git,
        clock: f.clock,
      });
      await executor.tick();
      expect(published).not.toHaveBeenCalled();
      expect(f.read().cards[0]?.status).toBe("awaiting_merge");
      await executor.tick();
      if (change === "human condition") {
        expect(f.read().decisions.find((q) => q.id === f.q.id)?.status).toBe(
          "superseded",
        );
        expect(f.read().decisions.at(-1)?.decider).toBe("human");
        f.clock.now = () => "2026-01-02T01:00:00Z";
        await executor.tick();
        const events = f.read().events;
        expect(
          events.findLast((e) => e.type === "merge_blocked")?.payload,
        ).toMatchObject({
          reasons: [expect.stringMatching(/敏感.*须由人亲自确认/u)],
        });
        expect(events.some((e) => e.type === "merge_blocked_reminded")).toBe(
          false,
        );
        expect(published).not.toHaveBeenCalled();
      } else {
        f.store.uow.run((tx) => {
          const result = setProjectPreferences(
            loadCommandState(tx, f.project),
            {
              kind: "human" as const,
              project_id: f.project,
              member_id: "M-1",
              project_role: "owner" as const,
              via: "cli" as const,
            },
            { auto_merge_paused: false },
            { clock: f.clock, ids: tx.ids },
          );
          if (!result.ok) throw new Error(result.error.message);
          persistEffect(tx, f.project, result.value);
        });
        await executor.tick();
        expect(published).toHaveBeenCalledTimes(1);
      }
    } finally {
      f.close();
    }
  },
);

test.each(["pending", "failed", "stale"] as const)(
  "V-1574: ordinary checklist %s committed on another connection after preparation blocks the publisher",
  async (condition) => {
    const f = await setup();
    const peer = f.openPeer();
    const updateCheck = (
      status: "pending" | "failed" | "passed",
      stale = false,
    ) =>
      peer.uow.run((tx) => {
        const state = loadCommandState(tx, f.project);
        const card = state.cards[0];
        if (!card) throw new Error("Missing fixture card");
        const result = updateCard(
          state,
          {
            kind: "human" as const,
            project_id: f.project,
            member_id: "M-1",
            project_role: "owner" as const,
            via: "cli" as const,
          },
          {
            card_id: card.id,
            pre_merge_check: { label: "上线前人工核对", status },
          },
          { clock: f.clock, ids: tx.ids },
        );
        if (!result.ok) throw new Error(result.error.message);
        persistEffect(tx, f.project, result.value);
        if (stale) {
          const saved = tx.cards.get(f.project, card.id);
          if (!saved) throw new Error("Missing saved card");
          tx.cards.put(f.project, {
            ...saved,
            pre_merge_checks: saved.pre_merge_checks?.map((c) => ({
              ...c,
              checked_versions: c.checked_versions?.map((v) => ({
                ...v,
                subject: "f".repeat(40),
              })),
            })),
          });
        }
      });
    try {
      updateCheck("passed");
      let changed = false;
      const { git, published } = publisher(f.project, () => {
        if (changed) return;
        changed = true;
        updateCheck(
          condition === "stale" ? "passed" : condition,
          condition === "stale",
        );
      });
      const executor = new MergeExecutor({
        store: f.store,
        git,
        clock: f.clock,
      });
      await executor.tick();
      expect(changed).toBe(true);
      expect(published).not.toHaveBeenCalled();
      expect(f.read().cards[0]?.status).toBe("awaiting_merge");
      expect(f.read().decisions).toHaveLength(1);
      expect(f.read().decisions[0]?.resolution?.via).toBe("system_rule");
      await executor.tick();
      expect(published).not.toHaveBeenCalled();
      updateCheck("passed");
      await executor.tick();
      expect(published).toHaveBeenCalledTimes(1);
      expect(f.read().cards[0]?.status).toBe("done");
    } finally {
      peer.close();
      f.close();
    }
  },
);

test.each([1, 4])(
  "Flow Lite: a human switch merges in-flight flow %i only once across restarts",
  async (version) => {
    const f = await setup();
    try {
      f.store.uow.run((tx) => {
        const card = tx.cards.get(f.project, f.state.cards[0]?.id);
        if (!card) throw new Error("Missing card");
        tx.cards.put(f.project, { ...card, flow_version: version });
        const q = tx.decisions.get(f.project, f.q.id);
        if (!q) throw new Error("Missing binding");
        tx.decisions.put(f.project, { ...q, decider: "human" });
      });
      const on = runSystemCommand(
        f.store,
        f.project,
        (state, _actor, ports) =>
          setProjectPreferences(
            state,
            {
              kind: "human" as const,
              project_id: f.project,
              member_id: "M-1",
              project_role: "owner" as const,
              via: "cli" as const,
            },
            { auto_merge: "on" },
            ports,
          ),
        f.clock,
      );
      expect(on.ok).toBe(true);
      const store = f.reopen();
      const { git, published } = publisher(f.project);
      const executor = new MergeExecutor({ store, git, clock: f.clock });
      await executor.tick();
      await executor.tick();
      const restarted = f.reopen();
      await new MergeExecutor({ store: restarted, git, clock: f.clock }).tick();
      expect(published).toHaveBeenCalledTimes(1);
      expect(f.read().cards[0]?.flow_version).toBe(version);
      expect(f.read().cards[0]?.status).toBe("done");
      expect(
        f.read().events.filter((event) => event.type === "card_merged"),
      ).toHaveLength(1);
      expect(needsYou(f.read(), f.clock.now(), "enabled").notices).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ resolved_by: "system" }),
        ]),
      );
    } finally {
      f.close();
    }
  },
);

test.each(["open", "resolved"] as const)(
  "Flow Lite: the loop adopts persisted old non-system confirmations (%s)",
  async (status) => {
    const f = await setup();
    try {
      expect(
        runSystemCommand(
          f.store,
          f.project,
          (s, _a, p) =>
            setProjectPreferences(
              s,
              {
                kind: "human" as const,
                project_id: f.project,
                member_id: "M-1",
                project_role: "owner" as const,
                via: "cli" as const,
              },
              { auto_merge: "on" },
              p,
            ),
          f.clock,
        ).ok,
      ).toBe(true);
      f.store.uow.run((tx) => {
        const card = tx.cards.list(f.project)[0];
        if (!card) throw new Error("Missing card");
        tx.cards.put(f.project, { ...card, flow_version: 1 });
        const q = tx.decisions
          .list(f.project)
          .findLast((q) => q.trigger === "merge_confirmation");
        if (!q) throw new Error("Missing question");
        tx.decisions.put(f.project, {
          ...q,
          decider: "role:pm",
          status,
          ...(status === "resolved"
            ? {
                resolution: {
                  option: "merge",
                  resolved_by: "assignment:A-900",
                  via: "delegated" as const,
                  rationale: "Old merge",
                  raw_quote: "",
                  via_chain: [],
                  at: f.clock.now(),
                },
              }
            : {}),
        });
      });
      const { git, published } = publisher(f.project);
      const executor = new MergeExecutor({
        store: f.store,
        git,
        clock: f.clock,
      });
      await executor.tick();
      await executor.tick();
      await executor.tick();
      expect(published).toHaveBeenCalledTimes(1);
      expect(f.read().cards[0]?.status).toBe("done");
    } finally {
      f.close();
    }
  },
);

test("C-405: loop records pending checks once across restart and reminds PM without granting consent", async () => {
  const f = await setup();
  const { git, published } = publisher(f.project);
  const card = f.state.cards[0];
  if (!card) throw new Error("Missing card");
  try {
    const pending = f.store.uow.run((tx) => {
      const result = updateCard(
        loadCommandState(tx, f.project),
        {
          kind: "human" as const,
          project_id: f.project,
          member_id: "M-1",
          project_role: "owner" as const,
          via: "cli" as const,
        },
        {
          card_id: card.id,
          pre_merge_check: { label: "三次远程验证", status: "pending" },
        },
        { clock: f.clock, ids: tx.ids },
      );
      if (result.ok) persistEffect(tx, f.project, result.value);
      return result;
    });
    expect(pending.ok).toBe(true);
    const errors = vi.fn();
    const options = {
      git,
      clock: f.clock,
      onError: errors,
      mergeBlockedReminderMs: 60_000,
    };
    const loop = new MergeExecutor({ ...options, store: f.store });
    await loop.tick();
    await loop.tick();
    expect(
      f.read().events.filter((e) => e.type === "merge_blocked"),
    ).toHaveLength(1);
    expect(f.read().timeline.some((e) => e.body.includes("三次远程验证"))).toBe(
      true,
    );
    expect(f.read().decisions.find((q) => q.id === f.q.id)?.status).toBe(
      "open",
    );
    expect(loop.confirmationErrorCount).toBe(0);
    const reopened = f.reopen();
    f.clock.now = () => "2026-01-02T00:01:00Z";
    const restarted = new MergeExecutor({ ...options, store: reopened });
    await restarted.tick();
    await restarted.tick();
    expect(
      f.read().events.filter((e) => e.type === "merge_blocked"),
    ).toHaveLength(1);
    expect(
      f.read().events.filter((e) => e.type === "merge_blocked_reminded"),
    ).toHaveLength(1);
    expect(published).not.toHaveBeenCalled();
    expect(errors).not.toHaveBeenCalled();
  } finally {
    f.close();
  }
});

test("C-405: unexpected confirmation exceptions are logged and counted; later ticks still run", async () => {
  const f = await setup();
  const { git } = publisher(f.project);
  try {
    const errors = vi.fn();
    const unit = f.store.uow;
    const access = vi.spyOn(f.store, "uow", "get").mockReturnValue(unit);
    // C-641: system commands commit through the optimistic unit of work.
    const original = unit.optimistic.bind(unit);
    const failure = vi
      .spyOn(unit, "optimistic")
      .mockImplementationOnce(original)
      .mockImplementationOnce(() => {
        throw new Error("Synthetic confirmation storage failure");
      });
    const loop = new MergeExecutor({
      store: f.store,
      git,
      clock: f.clock,
      onError: errors,
    });
    await loop.tick();
    expect(loop.confirmationErrorCount).toBe(1);
    expect(errors).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining("count=1"),
        cause: expect.objectContaining({
          message: "Synthetic confirmation storage failure",
        }),
      }),
    );
    failure.mockRestore();
    access.mockRestore();
    await loop.tick();
    expect(loop.confirmationErrorCount).toBe(1);
  } finally {
    f.close();
  }
});
