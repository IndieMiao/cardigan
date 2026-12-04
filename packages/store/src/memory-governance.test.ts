import {
  MEMORY_BODY_MAX_LENGTH,
  type MemoryLedgerRecord,
  type MemoryPrincipal,
  memoryLedgerLine,
} from "@cardigan/domain";
import { expect, test } from "vitest";
import {
  appendMemoryLedger,
  editMemoryEntry,
  getMemory,
  listMemory,
  listMemoryEvents,
  listMemoryOwnerDelegations,
  proposeMemory,
  recordMemoryUse,
  reviewMemory,
  setMemoryEntryOwnerConfirm,
  setMemoryOwnerDelegation,
} from "./memory.js";
import { launchProjectMemory, readMemoryBriefing } from "./memory-briefing.js";
import { withTempStore } from "./test-support.js";

/** C-882: usage counts, owner delegation by key group, and the fact ledger. */

const now = "2026-12-04T00:00:00.000Z";
const later = "2026-12-05T00:00:00.000Z";
const owner: MemoryPrincipal = { kind: "owner" };
const pm: MemoryPrincipal = {
  kind: "pm_office",
  assignment_id: "A-1",
  role_id: "pm",
};
const agent: MemoryPrincipal = {
  kind: "agent",
  assignment_id: "A-2",
  role_id: "coder",
};
const sources = [{ kind: "card_entry", ref: "C-12#3" }];

const refusal = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
  return null;
};

const palette = {
  key: "art/palette",
  kind: "rule",
  title: "色板",
  summary: "主色 #6B8E5A",
  body: "C-21 色值。",
  load: "pinned",
  applies_to: { roles: ["coder"] },
};
const version = {
  key: "release/version",
  kind: "rule",
  title: "版本号",
  summary: "versionName 0.4.x 最后发过的号 +1",
  body: "",
  load: "on_match",
  applies_to: { capabilities: ["release-builds"] },
};

const publication = (n: number): MemoryLedgerRecord => ({
  source: "publication",
  event_id: `E-${n}`,
  entry_ref: `C-29#${n}`,
  at: now,
  decision_id: "Q-337",
  attachment_id: `attachment-${n}`,
  version: `0.4.${n}`,
  version_code: 2026120400 + n,
  url: `https://example.invalid/sensen/0.4.${n}/app.apk`,
  sha256: "a".repeat(64),
  source_commit: null,
});

test("usage: launch and get_updates count injections, get_memory reads count gets", () =>
  withTempStore((store) => {
    store.createProject({ id: "sensen" });
    editMemoryEntry(store, "sensen", owner, palette, now);
    editMemoryEntry(store, "sensen", owner, version, now);
    const zero = listMemory(store, "sensen");
    expect(zero.map((i) => i.usage)).toEqual([
      { gets: 0, injections: 0, last_get_at: null, last_injected_at: null },
      { gets: 0, injections: 0, last_get_at: null, last_injected_at: null },
    ]);
    launchProjectMemory(store, "sensen", "A-2", "coder", now);
    readMemoryBriefing(store, "sensen", {
      assignment_id: "A-2",
      role_id: "coder",
      work: {
        role_id: "coder",
        capabilities: ["release-builds"],
        tags: [],
        paths: [],
      },
      now: later,
    });
    // A read with nothing new counts nothing.
    readMemoryBriefing(store, "sensen", {
      assignment_id: "A-2",
      role_id: "coder",
      work: {
        role_id: "coder",
        capabilities: ["release-builds"],
        tags: [],
        paths: [],
      },
      now: later,
    });
    const entry = getMemory(store, "sensen", "release/version");
    recordMemoryUse(store, "sensen", [entry?.entry.id ?? ""], "get", later);
    const byKey = Object.fromEntries(
      listMemory(store, "sensen").map((i) => [i.entry.key, i.usage]),
    );
    expect(byKey["art/palette"]).toEqual({
      gets: 0,
      injections: 1,
      last_get_at: null,
      last_injected_at: now,
    });
    expect(byKey["release/version"]).toEqual({
      gets: 1,
      injections: 1,
      last_get_at: later,
      last_injected_at: later,
    });
    expect(getMemory(store, "sensen", "release/version")?.usage).toEqual(
      byKey["release/version"],
    );
  }));

test("delegation: only the owner sets it; PM Office then confirms that group's owner_confirm entries", () =>
  withTempStore((store) => {
    store.createProject({ id: "sensen" });
    editMemoryEntry(store, "sensen", owner, version, now);
    editMemoryEntry(store, "sensen", owner, palette, now);
    setMemoryEntryOwnerConfirm(
      store,
      "sensen",
      owner,
      "release/version",
      true,
      now,
    );
    setMemoryEntryOwnerConfirm(
      store,
      "sensen",
      owner,
      "art/palette",
      true,
      now,
    );
    expect(
      refusal(() =>
        setMemoryOwnerDelegation(store, "sensen", pm, "release", true, now),
      ),
    ).toBe("unauthorized");
    expect(
      refusal(() =>
        setMemoryOwnerDelegation(
          store,
          "sensen",
          owner,
          "Release/x",
          true,
          now,
        ),
      ),
    ).toBe("validation_failed");
    expect(
      setMemoryOwnerDelegation(store, "sensen", owner, "release", true, now),
    ).toEqual({ groups: ["release"] });
    // Setting it again changes nothing and writes no event.
    const events = listMemoryEvents(store, "sensen").length;
    setMemoryOwnerDelegation(store, "sensen", owner, "release", true, now);
    expect(listMemoryEvents(store, "sensen")).toHaveLength(events);
    expect(listMemoryEvents(store, "sensen").at(-1)).toMatchObject({
      type: "memory_owner_delegation_changed",
      actor: { kind: "human" },
      payload: { group: "release", delegated: true },
    });
    expect(
      getMemory(store, "sensen", "release/version")?.owner_delegation,
    ).toBe("release");
    expect(
      getMemory(store, "sensen", "art/palette")?.owner_delegation,
    ).toBeNull();

    const delegated = proposeMemory(
      store,
      "sensen",
      agent,
      {
        key: "release/version",
        summary: "0.4.13",
        sources,
        reason: "已发 0.4.12",
      },
      now,
    );
    const accepted = reviewMemory(
      store,
      "sensen",
      pm,
      { revision_id: delegated.revision?.id ?? "", verdict: "accept" },
      now,
    );
    expect(accepted.revision).toMatchObject({
      status: "confirmed",
      owner_delegation: "release",
    });
    // Another group still goes to the owner.
    const art = proposeMemory(
      store,
      "sensen",
      agent,
      { key: "art/palette", summary: "暖灰", sources, reason: "Q-500" },
      now,
    );
    expect(
      reviewMemory(
        store,
        "sensen",
        pm,
        { revision_id: art.revision?.id ?? "", verdict: "accept" },
        now,
      ).revision,
    ).toMatchObject({ status: "proposed", review_stage: "owner" });

    // Taken back: PM Office's edits of the group go to the owner again.
    setMemoryOwnerDelegation(store, "sensen", owner, "release", false, now);
    expect(listMemoryOwnerDelegations(store, "sensen")).toEqual([]);
    const edited = editMemoryEntry(
      store,
      "sensen",
      pm,
      { key: "release/version", summary: "0.4.14", sources, reason: "已发" },
      now,
    );
    expect(edited.revision).toMatchObject({
      status: "proposed",
      review_stage: "owner",
    });
  }));

test("ledger: the first publication starts release/ledger, the next appends, a repeat replays", () =>
  withTempStore((store) => {
    store.createProject({ id: "sensen" });
    expect(appendMemoryLedger(store, "sensen", publication(1), now)).toEqual({
      appended: true,
      key: "release/ledger",
      revision: 1,
      replayed: false,
    });
    expect(appendMemoryLedger(store, "sensen", publication(2), later)).toEqual({
      appended: true,
      key: "release/ledger",
      revision: 2,
      replayed: false,
    });
    expect(appendMemoryLedger(store, "sensen", publication(1), later)).toEqual({
      appended: true,
      key: "release/ledger",
      revision: 1,
      replayed: true,
    });
    const detail = getMemory(store, "sensen", "release/ledger");
    expect(detail?.entry).toMatchObject({ kind: "fact", owner_confirm: false });
    expect(detail?.current?.body).toBe(
      `${memoryLedgerLine(publication(1))}\n${memoryLedgerLine(publication(2))}`,
    );
    expect(detail?.current).toMatchObject({
      load: "on_demand",
      author: { kind: "system" },
      sources: [
        { kind: "card_entry", ref: "C-29#2" },
        { kind: "decision", ref: "Q-337" },
      ],
    });
    const appended = listMemoryEvents(store, "sensen").filter(
      (e) => e.type === "memory_ledger_appended",
    );
    expect(appended.map((e) => e.payload)).toEqual([
      expect.objectContaining({
        source_event_id: "E-1",
        entry_ref: "C-29#1",
        new_entry: true,
      }),
      expect.objectContaining({
        source_event_id: "E-2",
        entry_ref: "C-29#2",
        new_entry: false,
      }),
    ]);
  }));

test("ledger: a full ledger continues under release/ledger-2", () =>
  withTempStore((store) => {
    store.createProject({ id: "sensen" });
    editMemoryEntry(
      store,
      "sensen",
      owner,
      {
        key: "release/ledger",
        kind: "fact",
        title: "发版台账",
        summary: "发版记录",
        body: "x".repeat(MEMORY_BODY_MAX_LENGTH - 50),
      },
      now,
    );
    expect(
      appendMemoryLedger(store, "sensen", publication(3), now),
    ).toMatchObject({
      appended: true,
      key: "release/ledger-2",
      revision: 1,
    });
    expect(getMemory(store, "sensen", "release/ledger-2")?.current?.title).toBe(
      "发版台账（续 2）",
    );
  }));

test("ledger: the host leaves an owner_confirm, retired or non-fact ledger alone", () =>
  withTempStore((store) => {
    store.createProject({ id: "a" });
    appendMemoryLedger(store, "a", publication(1), now);
    setMemoryEntryOwnerConfirm(store, "a", owner, "release/ledger", true, now);
    expect(appendMemoryLedger(store, "a", publication(2), now)).toEqual({
      appended: false,
      key: "release/ledger",
      reason: "owner_confirm",
    });
    expect(getMemory(store, "a", "release/ledger")?.current?.number).toBe(1);

    store.createProject({ id: "b" });
    editMemoryEntry(
      store,
      "b",
      owner,
      { ...version, key: "release/ledger" },
      now,
    );
    expect(appendMemoryLedger(store, "b", publication(1), now)).toEqual({
      appended: false,
      key: "release/ledger",
      reason: "not_fact",
    });
  }));
