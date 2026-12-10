import type { MemoryPrincipal } from "@cardigan/domain";
import { expect, test } from "vitest";
import {
  distillationMemoryFacts,
  editMemoryEntry,
  getMemory,
  proposeMemory,
  setMemoryOwnerDelegation,
  settleMemoryProposalsAsOwner,
} from "./memory.js";
import { withTempStore } from "./test-support.js";

/** C-958: what a distillation reads from memory, and the owner's settlement. */
const now = "2026-12-10T00:00:00.000Z";
const later = "2026-12-10T01:00:00.000Z";
const pm: MemoryPrincipal = {
  kind: "pm_office",
  assignment_id: "A-1",
  role_id: "pm",
};
const rule = (key: string, owner_confirm: boolean) => ({
  key,
  kind: "rule",
  owner_confirm,
  title: `规则 ${key}`,
  summary: "提交按钮固定在底部",
  body: "正文",
  load: "on_match",
  sources: [{ kind: "card_entry", ref: "C-21#1" }],
  reason: "提炼",
});

test("facts name each proposal's state, owner confirmation and delegation", () =>
  withTempStore((store) => {
    store.createProject({ id: "a" });
    proposeMemory(store, "a", pm, rule("ui/submit", true), now);
    proposeMemory(store, "a", pm, rule("ui/plain", false), now);
    proposeMemory(store, "a", pm, rule("release/note", true), now);
    setMemoryOwnerDelegation(
      store,
      "a",
      { kind: "owner" },
      "release",
      true,
      now,
    );
    const facts = distillationMemoryFacts(store, "a", [
      { key: "ui/submit", revision: 1 },
      { key: "ui/plain", revision: 1 },
      { key: "release/note", revision: 1 },
      { key: "ui/submit", revision: 2 },
      { key: "missing", revision: 1 },
    ]);
    expect(facts[0]).toMatchObject({
      key: "ui/submit",
      revision: 1,
      status: "proposed",
      entry_status: "pending",
      owner_confirm: true,
      delegated: false,
      title: "规则 ui/submit",
    });
    expect(facts[0]?.current).toBeUndefined();
    expect(facts[1]).toMatchObject({ owner_confirm: false });
    expect(facts[2]).toMatchObject({ delegated: true });
    expect(facts.slice(3)).toEqual([undefined, undefined]);
    // Another project's entries are invisible.
    store.createProject({ id: "b" });
    expect(
      distillationMemoryFacts(store, "b", [{ key: "ui/submit", revision: 1 }]),
    ).toEqual([undefined]);
  }));

test("the owner's settlement runs inside the caller's transaction and rolls back with it", () =>
  withTempStore((store) => {
    store.createProject({ id: "a" });
    proposeMemory(store, "a", pm, rule("ui/submit", true), now);
    proposeMemory(store, "a", pm, rule("ui/order", true), now);
    const ids = new Map(
      ["ui/submit", "ui/order"].map((key) => [
        key,
        getMemory(store, "a", key)?.revisions.find((r) => r.number === 1)
          ?.id as string,
      ]),
    );
    const id = (key: string) => ids.get(key) as string;
    // A failure later in the same transaction undoes the confirmation.
    expect(() =>
      store.uow.run(() => {
        settleMemoryProposalsAsOwner(
          store,
          "a",
          { confirm: [id("ui/submit")], reject: [] },
          later,
        );
        throw new Error("card command failed");
      }),
    ).toThrow("card command failed");
    expect(getMemory(store, "a", "ui/submit")?.entry.status).toBe("pending");
    store.uow.run(() =>
      settleMemoryProposalsAsOwner(
        store,
        "a",
        {
          confirm: [id("ui/submit")],
          reject: [id("ui/order")],
          note: "提炼 C-21 #1",
        },
        later,
      ),
    );
    const submit = getMemory(store, "a", "ui/submit");
    expect(submit?.entry.status).toBe("active");
    expect(submit?.revisions[0]).toMatchObject({
      status: "confirmed",
      decided_by: { kind: "human" },
      decision_note: "提炼 C-21 #1",
    });
    expect(getMemory(store, "a", "ui/order")?.revisions[0]?.status).toBe(
      "rejected",
    );
    // An owner's own edit shows as the current owner revision.
    editMemoryEntry(
      store,
      "a",
      { kind: "owner" },
      { key: "ui/submit", body: "改了再确认" },
      later,
    );
    expect(
      distillationMemoryFacts(store, "a", [
        { key: "ui/submit", revision: 1 },
      ])[0],
    ).toMatchObject({
      status: "superseded",
      current: { revision: 2, decided_by_owner: true, decided_at: later },
    });
  }));
