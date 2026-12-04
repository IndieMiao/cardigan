import {
  type MemoryPrincipal,
  memoryRepoTargets,
  memorySourceDrift,
} from "@cardigan/domain";
import { expect, test } from "vitest";
import {
  editMemoryEntry,
  getMemory,
  listMemory,
  listMemoryEvents,
  retireMemoryEntry,
  writeMemorySourceDrift,
} from "./memory.js";
import type { Store } from "./store.js";
import { withTempStore } from "./test-support.js";

/**
 * C-884: drift findings of `repo:` sources. Rows follow the current
 * revision; a new finding writes one memory event, a held source or an
 * edited entry drops its row, and an unread source keeps its row.
 */

const now = "2026-12-04T00:00:00.000Z";
const later = "2026-12-05T00:00:00.000Z";
const owner: MemoryPrincipal = { kind: "owner" };
const HEAD = "a".repeat(40);
const NEXT = "b".repeat(40);
const README = "repo:docs/design/README.md@c2f8e07d";
const RELEASE = "repo:docs/release.md@0123abcd";

const art = {
  key: "art/overall",
  kind: "rule",
  title: "整体美术风格",
  summary: "低饱和",
  body: "",
  sources: [
    { kind: "repo", ref: README },
    { kind: "repo", ref: RELEASE },
  ],
};

function pass(
  store: Store,
  findings: Record<string, readonly string[] | null>,
  at: string,
  baseline = HEAD,
) {
  const targets = memoryRepoTargets(listMemory(store, "sensen"));
  return store.uow.run(() =>
    writeMemorySourceDrift(
      store,
      "sensen",
      targets.map((t) => ({
        revision_id: t.revision_id,
        source_ref: t.source.ref,
      })),
      targets
        .filter((t) => t.source.ref in findings)
        .map((t) => {
          const commits = findings[t.source.ref];
          return {
            revision_id: t.revision_id,
            source_ref: t.source.ref,
            drift: memorySourceDrift(
              t,
              commits === null || commits === undefined
                ? { status: "unknown_commit" }
                : { status: "checked", commits },
              { branch: "main", sha: baseline },
              at,
            ),
          };
        }),
      at,
    ),
  );
}

const drifted = (store: Store) =>
  listMemory(store, "sensen").flatMap((i) =>
    (i.drift ?? []).map((d) => [i.entry.key, d.source_ref, d.reason]),
  );

test("a new finding is listed with the entry and its detail, and writes one memory event", () =>
  withTempStore((store) => {
    store.createProject({ id: "sensen" });
    editMemoryEntry(store, "sensen", owner, art, now);
    const found = pass(
      store,
      { [README]: ["1".repeat(40)], [RELEASE]: [] },
      now,
    );
    expect(found.map((d) => d.source_ref)).toEqual([README]);
    expect(drifted(store)).toEqual([["art/overall", README, "changed"]]);
    expect(getMemory(store, "sensen", "art/overall")?.drift).toMatchObject([
      {
        source_ref: README,
        path: "docs/design/README.md",
        commit: "c2f8e07d",
        latest_commit: "1".repeat(40),
        commits: 1,
        baseline_sha: HEAD,
        detected_at: now,
      },
    ]);
    const events = listMemoryEvents(store, "sensen", 0).filter(
      (e) => e.type === "memory_source_drifted",
    );
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      actor: { kind: "system" },
      payload: { source_ref: README, reason: "changed" },
    });
    // The same finding again (a later baseline): updated, not new.
    expect(
      pass(store, { [README]: ["2".repeat(40), "1".repeat(40)] }, later, NEXT),
    ).toEqual([]);
    expect(getMemory(store, "sensen", "art/overall")?.drift).toMatchObject([
      { commits: 2, baseline_sha: NEXT, detected_at: now },
    ]);
    expect(
      listMemoryEvents(store, "sensen", 0).filter(
        (e) => e.type === "memory_source_drifted",
      ),
    ).toHaveLength(1);
  }));

test("an unread source keeps its row; a source that holds again drops it", () =>
  withTempStore((store) => {
    store.createProject({ id: "sensen" });
    editMemoryEntry(store, "sensen", owner, art, now);
    pass(store, { [README]: ["1".repeat(40)], [RELEASE]: null }, now);
    expect(drifted(store)).toEqual([
      ["art/overall", README, "changed"],
      ["art/overall", RELEASE, "unknown_commit"],
    ]);
    // Git failed for README this pass: its row stays.
    pass(store, { [RELEASE]: [] }, later);
    expect(drifted(store)).toEqual([["art/overall", README, "changed"]]);
  }));

test("editing or retiring the entry clears its findings", () =>
  withTempStore((store) => {
    store.createProject({ id: "sensen" });
    editMemoryEntry(store, "sensen", owner, art, now);
    pass(store, { [README]: ["1".repeat(40)] }, now);
    // The owner updates the entry and cites the new commit.
    editMemoryEntry(
      store,
      "sensen",
      owner,
      {
        ...art,
        sources: [{ kind: "repo", ref: `repo:docs/design/README.md@${HEAD}` }],
      },
      later,
    );
    // The old row no longer shows, before the host's next pass…
    expect(drifted(store)).toEqual([]);
    // …and the next pass removes it.
    expect(pass(store, {}, later)).toEqual([]);
    expect(
      store.database
        .prepare("SELECT COUNT(*) AS n FROM memory_source_drift")
        .get(),
    ).toEqual({ n: 0 });
    pass(store, { [`repo:docs/design/README.md@${HEAD}`]: [NEXT] }, later);
    expect(drifted(store)).toHaveLength(1);
    retireMemoryEntry(
      store,
      "sensen",
      owner,
      "art/overall",
      true,
      "不用了",
      later,
    );
    expect(
      listMemory(store, "sensen", { statuses: ["retired"] })[0]?.drift,
    ).toBe(undefined);
    pass(store, {}, later);
    expect(
      store.database
        .prepare("SELECT COUNT(*) AS n FROM memory_source_drift")
        .get(),
    ).toEqual({ n: 0 });
  }));

test("role and global layers carry no drift", () =>
  withTempStore((store) => {
    store.createProject({ id: "sensen" });
    editMemoryEntry(store, "sensen", owner, art, now);
    pass(store, { [README]: ["1".repeat(40)] }, now);
    editMemoryEntry(store, "sensen", owner, art, now, {
      space: { scope: "global", scope_ref: "" },
    });
    expect(
      listMemory(store, "sensen", {}, { scope: "global", scope_ref: "" })[0]
        ?.drift,
    ).toBeUndefined();
  }));
