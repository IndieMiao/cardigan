import { MemoryError, type MemoryPrincipal } from "@cardigan/domain";
import { expect, test } from "vitest";
import {
  addMemoryAsset,
  decideMemory,
  editMemoryEntry,
  getMemory,
  getMemoryAsset,
  listMemory,
  listMemoryEvents,
  listMemoryOwnerQueue,
  memoryAssetDigests,
  memoryVersion,
  proposeMemory,
  retireMemoryEntry,
  reviewMemory,
  rollbackMemoryEntry,
  searchMemory,
  setMemoryEntryOwnerConfirm,
} from "./memory.js";
import { withTempStore } from "./test-support.js";

const now = "2026-12-04T00:00:00.000Z";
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
const digest = (c: string) => c.repeat(64);

const refusal = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    if (error instanceof MemoryError) return error.code;
    throw error;
  }
  return null;
};

const style = {
  key: "art.style",
  kind: "rule",
  title: "整体美术风格",
  summary: "低饱和水彩",
  body: "人物线条细。",
  load: "pinned",
  applies_to: { roles: ["ui_ux_designer"], tags: ["art"] },
};

test("propose → PM approve → confirmed; history kept; events with idempotency", () =>
  withTempStore((store) => {
    store.createProject({ id: "a" });
    store.createProject({ id: "b" });
    const created = editMemoryEntry(store, "a", owner, style, now);
    expect(created.entry).toMatchObject({
      id: "MEM-1",
      key: "art.style",
      status: "active",
      current_revision_id: "MR-1",
    });
    const idem = {
      scope: "assignment:A-2",
      key: "k1",
      request: { summary: "高饱和" },
    };
    const proposed = proposeMemory(
      store,
      "a",
      agent,
      { key: "art.style", summary: "高饱和", sources, reason: "新口径" },
      now,
      { idempotency: idem },
    );
    expect(proposed.revision).toMatchObject({
      id: "MR-2",
      number: 2,
      status: "proposed",
      review_stage: "pm",
      base_revision_id: "MR-1",
      // Omitted fields inherit from the current revision.
      title: "整体美术风格",
      load: "pinned",
    });
    // Same key and request: the recorded result, no second revision.
    expect(
      proposeMemory(
        store,
        "a",
        agent,
        { key: "art.style", summary: "高饱和", sources, reason: "新口径" },
        now,
        { idempotency: idem },
      ),
    ).toEqual(proposed);
    expect(
      refusal(() =>
        proposeMemory(
          store,
          "a",
          agent,
          { key: "art.style", summary: "别的", sources, reason: "x" },
          now,
          { idempotency: { ...idem, request: { summary: "别的" } } },
        ),
      ),
    ).toBe("idempotency_conflict");
    expect(getMemory(store, "a", "art.style")?.revisions).toHaveLength(2);

    expect(
      refusal(() =>
        reviewMemory(
          store,
          "a",
          agent,
          { revision_id: "MR-2", verdict: "accept" },
          now,
        ),
      ),
    ).toBe("unauthorized");
    reviewMemory(
      store,
      "a",
      pm,
      { revision_id: "MR-2", verdict: "accept" },
      now,
    );
    const detail = getMemory(store, "a", "art.style");
    expect(detail?.current?.summary).toBe("高饱和");
    expect(detail?.revisions.map((r) => [r.number, r.status])).toEqual([
      [2, "confirmed"],
      [1, "superseded"],
    ]);
    // Another project sees nothing.
    expect(getMemory(store, "b", "art.style")).toBeUndefined();
    expect(listMemory(store, "b")).toEqual([]);
    expect(listMemoryEvents(store, "a").map((e) => e.type)).toEqual([
      "memory_edited",
      "memory_change_proposed",
      "memory_proposal_reviewed",
    ]);
    expect(memoryVersion(store, "a")).toBe(3);
    expect(memoryVersion(store, "b")).toBe(0);
  }));

test("owner_confirm: PM approval waits for the owner; get still returns the old revision", () =>
  withTempStore((store) => {
    store.createProject({ id: "a" });
    editMemoryEntry(store, "a", owner, { ...style, owner_confirm: true }, now);
    proposeMemory(
      store,
      "a",
      agent,
      { key: "art.style", summary: "赛璐璐", sources, reason: "试试" },
      now,
    );
    const forwarded = reviewMemory(
      store,
      "a",
      pm,
      { revision_id: "MR-2", verdict: "accept" },
      now,
    );
    expect(forwarded.revision).toMatchObject({
      status: "proposed",
      review_stage: "owner",
    });
    expect(getMemory(store, "a", "art.style")?.current?.summary).toBe(
      "低饱和水彩",
    );
    const queue = listMemoryOwnerQueue(store, "a");
    expect(queue).toHaveLength(1);
    expect(queue[0]?.revision.owner_summary).toEqual([
      "修改记忆「整体美术风格」（art.style，r1 → r2）",
      "内容：赛璐璐",
      "理由：试试",
    ]);
    expect(listMemory(store, "a")[0]).toMatchObject({
      open_proposals: 1,
      owner_pending: 1,
    });
    // PM cannot confirm; only the owner.
    expect(
      refusal(() =>
        decideMemory(
          store,
          "a",
          pm,
          { revision_id: "MR-2", verdict: "confirm" },
          now,
        ),
      ),
    ).toBe("unauthorized");
    decideMemory(
      store,
      "a",
      owner,
      { revision_id: "MR-2", verdict: "confirm" },
      now,
    );
    expect(getMemory(store, "a", "art.style")?.current?.summary).toBe("赛璐璐");
    expect(listMemoryOwnerQueue(store, "a")).toEqual([]);
  }));

test("a human edit takes effect at once and stales open proposals", () =>
  withTempStore((store) => {
    store.createProject({ id: "a" });
    editMemoryEntry(store, "a", owner, style, now);
    proposeMemory(
      store,
      "a",
      agent,
      { key: "art.style", summary: "A", sources, reason: "r" },
      now,
    );
    editMemoryEntry(store, "a", owner, { key: "art.style", body: "人改" }, now);
    const detail = getMemory(store, "a", "art.style");
    expect(detail?.current?.body).toBe("人改");
    expect(detail?.revisions.find((r) => r.id === "MR-2")?.status).toBe(
      "stale",
    );
    expect(
      refusal(() =>
        reviewMemory(
          store,
          "a",
          pm,
          { revision_id: "MR-2", verdict: "accept" },
          now,
        ),
      ),
    ).toBe("stale_target");
  }));

test("assets: bound to the entry; a replacement leaves the old image in the old revision", () =>
  withTempStore((store) => {
    store.createProject({ id: "a" });
    store.createProject({ id: "b" });
    editMemoryEntry(store, "a", owner, style, now);
    const first = addMemoryAsset(
      store,
      "a",
      owner,
      "art.style",
      { sha256: digest("a"), size: 3, mime: "image/png", filename: "v1.png" },
      now,
    );
    expect(first.id).toBe("MA-1");
    editMemoryEntry(
      store,
      "a",
      owner,
      { key: "art.style", assets: [first.id] },
      now,
    );
    const second = addMemoryAsset(
      store,
      "a",
      owner,
      "art.style",
      { sha256: digest("b"), size: 4, mime: "image/png", filename: "v2.png" },
      now,
    );
    editMemoryEntry(
      store,
      "a",
      owner,
      { key: "art.style", assets: [second.id] },
      now,
    );
    const detail = getMemory(store, "a", "art.style");
    expect(
      detail?.revisions.map((r) => [r.number, r.assets.map((a) => a.asset_id)]),
    ).toEqual([
      [3, ["MA-2"]],
      [2, ["MA-1"]],
      [1, []],
    ]);
    expect(getMemoryAsset(store, "a", "MA-1")?.sha256).toBe(digest("a"));
    expect(getMemoryAsset(store, "b", "MA-1")).toBeUndefined();
    expect(memoryAssetDigests(store)).toEqual(
      new Set([digest("a"), digest("b")]),
    );
    // Agents attach images through a proposal, not a direct upload.
    expect(
      refusal(() =>
        addMemoryAsset(
          store,
          "a",
          agent,
          "art.style",
          { sha256: digest("c"), size: 1, mime: "image/png", filename: "x" },
          now,
        ),
      ),
    ).toBe("unauthorized");
    const proposal = proposeMemory(
      store,
      "a",
      agent,
      { key: "art.style", sources, reason: "加参考" },
      now,
      {
        newAssets: [
          {
            sha256: digest("c"),
            size: 5,
            mime: "image/jpeg",
            filename: "ref.jpg",
            caption: "反例",
            polarity: "negative",
          },
        ],
      },
    );
    expect(proposal.revision?.assets).toEqual([
      { asset_id: "MA-2", caption: "", polarity: "neutral" },
      { asset_id: "MA-3", caption: "反例", polarity: "negative" },
    ]);
    // A revision cannot list an asset of another entry.
    editMemoryEntry(
      store,
      "a",
      owner,
      { ...style, key: "release.naming", kind: "rule" },
      now,
    );
    expect(
      refusal(() =>
        editMemoryEntry(
          store,
          "a",
          owner,
          { key: "release.naming", assets: ["MA-1"] },
          now,
        ),
      ),
    ).toBe("validation_failed");
  }));

test("rollback, archive, restore and owner_confirm are owner actions", () =>
  withTempStore((store) => {
    store.createProject({ id: "a" });
    editMemoryEntry(store, "a", owner, style, now);
    editMemoryEntry(
      store,
      "a",
      owner,
      { key: "art.style", summary: "新" },
      now,
    );
    expect(
      refusal(() =>
        rollbackMemoryEntry(
          store,
          "a",
          pm,
          "art.style",
          { target_revision_id: "MR-1" },
          now,
        ),
      ),
    ).toBe("unauthorized");
    const rolled = rollbackMemoryEntry(
      store,
      "a",
      owner,
      "art.style",
      { target_revision_id: "MR-1" },
      now,
    );
    expect(rolled.revision).toMatchObject({
      number: 3,
      status: "confirmed",
      summary: "低饱和水彩",
      rolled_back_from: "MR-1",
    });
    retireMemoryEntry(store, "a", owner, "art.style", true, "旧图作废", now);
    expect(listMemory(store, "a")).toEqual([]);
    expect(
      listMemory(store, "a", { statuses: ["retired"] }).map((i) => i.entry.key),
    ).toEqual(["art.style"]);
    retireMemoryEntry(store, "a", owner, "MEM-1", false, undefined, now);
    setMemoryEntryOwnerConfirm(store, "a", owner, "art.style", true, now);
    expect(getMemory(store, "a", "art.style")?.entry.owner_confirm).toBe(true);
    expect(
      refusal(() =>
        setMemoryEntryOwnerConfirm(store, "a", pm, "art.style", false, now),
      ),
    ).toBe("unauthorized");
  }));

test("list filters and search see only confirmed content of active entries", () =>
  withTempStore((store) => {
    store.createProject({ id: "a" });
    editMemoryEntry(store, "a", owner, style, now);
    editMemoryEntry(
      store,
      "a",
      owner,
      {
        key: "release.naming",
        kind: "rule",
        title: "出包命名",
        summary: "包名 sensen-<版本>-<渠道>.apk",
        body: "版本号用语义化版本。",
        load: "on_match",
        applies_to: { capabilities: ["release-builds"] },
      },
      now,
    );
    proposeMemory(
      store,
      "a",
      agent,
      {
        key: "draft.only",
        kind: "fact",
        title: "草稿",
        summary: "水彩 未生效",
        body: "",
        sources,
        reason: "r",
      },
      now,
    );
    expect(listMemory(store, "a").map((i) => i.entry.key)).toEqual([
      "art.style",
      "release.naming",
    ]);
    expect(
      listMemory(store, "a", { role: "coder" }).map((i) => i.entry.key),
    ).toEqual(["release.naming"]);
    expect(
      listMemory(store, "a", { capability: "release-builds" }).map(
        (i) => i.entry.key,
      ),
    ).toEqual(["release.naming"]);
    expect(
      listMemory(store, "a", { load: "pinned" }).map((i) => i.entry.key),
    ).toEqual(["art.style"]);
    expect(
      listMemory(store, "a", { statuses: ["pending"] }).map((i) => i.entry.key),
    ).toEqual(["draft.only"]);
    expect(searchMemory(store, "a", "水彩").map((h) => h.entry.key)).toEqual([
      "art.style",
    ]);
    expect(
      searchMemory(store, "a", "语义化 版本").map((h) => h.entry.key),
    ).toEqual(["release.naming"]);
    expect(searchMemory(store, "a", "   ")).toEqual([]);
  }));

test("validation and unknown projects", () =>
  withTempStore((store) => {
    store.createProject({ id: "a" });
    expect(
      refusal(() => editMemoryEntry(store, "missing", owner, style, now)),
    ).toBe("not_found");
    expect(
      refusal(() =>
        editMemoryEntry(store, "a", owner, { ...style, key: "Bad Key" }, now),
      ),
    ).toBe("validation_failed");
    expect(
      refusal(() =>
        proposeMemory(
          store,
          "a",
          agent,
          { ...style, sources: [], reason: "r" },
          now,
        ),
      ),
    ).toBe("validation_failed");
    expect(
      refusal(() =>
        editMemoryEntry(
          store,
          "a",
          owner,
          { ...style, body: "token=ghp_abcdefghijklmnopqrstuvwxyz0123456789" },
          now,
        ),
      ),
    ).toBe("validation_failed");
    expect(listMemoryEvents(store, "a")).toEqual([]);
  }));

test("plan.md: per-project MEM ids, / keys with prefix filter, accept_with_edits, retire proposals", () =>
  withTempStore((store) => {
    store.createProject({ id: "a" });
    store.createProject({ id: "b" });
    const a = editMemoryEntry(
      store,
      "a",
      owner,
      { ...style, key: "art/palette" },
      now,
    );
    const b = editMemoryEntry(
      store,
      "b",
      owner,
      { ...style, key: "art/palette" },
      now,
    );
    expect([a.entry.id, b.entry.id]).toEqual(["MEM-1", "MEM-1"]);
    editMemoryEntry(
      store,
      "a",
      owner,
      { ...style, key: "release/version" },
      now,
    );
    expect(
      listMemory(store, "a", { key_prefix: "art/" }).map((i) => i.entry.key),
    ).toEqual(["art/palette"]);
    expect(getMemory(store, "a", "release/version")?.entry.id).toBe("MEM-2");
    expect(getMemory(store, "b", "MEM-2")).toBeUndefined();

    const proposed = proposeMemory(
      store,
      "a",
      agent,
      { key: "art/palette", summary: "Agent", sources, reason: "r" },
      now,
    );
    const edited = reviewMemory(
      store,
      "a",
      pm,
      {
        revision_id: proposed.revision?.id as string,
        verdict: "accept_with_edits",
        edits: { summary: "PM 改" },
      },
      now,
    );
    expect(edited.revision).toMatchObject({
      status: "confirmed",
      summary: "PM 改",
      edited_from: proposed.revision?.id,
    });
    expect(
      getMemory(store, "a", "art/palette")?.revisions.find(
        (r) => r.id === proposed.revision?.id,
      )?.status,
    ).toBe("superseded");

    const retire = proposeMemory(
      store,
      "a",
      agent,
      {
        key: "release/version",
        change: "retire",
        sources,
        reason: "并入新规则",
      },
      now,
    );
    reviewMemory(
      store,
      "a",
      pm,
      { revision_id: retire.revision?.id as string, verdict: "accept" },
      now,
    );
    expect(getMemory(store, "a", "release/version")?.entry).toMatchObject({
      status: "retired",
      retired_reason: "并入新规则",
    });
  }));
