import type { MemoryPrincipal } from "@cardigan/domain";
import { expect, test } from "vitest";
import {
  CapabilityGuideError,
  deleteCapabilityGuide,
  listCapabilityGuides,
  setCapabilityGuide,
} from "./capability-guides.js";
import {
  editMemoryEntry,
  getMemory,
  listMemoryEvents,
  proposeMemory,
  retireMemoryEntry,
} from "./memory.js";
import {
  launchProjectMemory,
  memorySeenBy,
  migrateProjectCapabilityGuides,
  projectCapabilityNote,
  projectCapabilityTopics,
  readMemoryBriefing,
} from "./memory-briefing.js";
import { withTempStore } from "./test-support.js";

const now = "2026-12-04T00:00:00.000Z";
const later = "2026-12-04T01:00:00.000Z";
const owner: MemoryPrincipal = { kind: "owner" };
const human = {
  kind: "human" as const,
  project_id: "sensen",
  member_id: "M-1",
  project_role: "owner" as const,
  via: "cli" as const,
} as const;

const palette = {
  key: "art/palette",
  kind: "rule",
  title: "色板",
  summary: "主色 #6B8E5A，按色值验收",
  body: "C-21 色值。",
  load: "pinned",
  applies_to: { roles: ["design_director", "coder"] },
};
const director = {
  key: "art/acceptance-overall",
  kind: "rule",
  title: "整体验收",
  summary: "从整体风格验收，PM 不能代批",
  body: "Q-154",
  load: "pinned",
  applies_to: { roles: ["design_director"] },
};
const version = {
  key: "release/version",
  kind: "rule",
  title: "版本号",
  summary: "versionName 0.4.x 最后发过的号 +1",
  body: "",
  load: "on_match",
  applies_to: { capabilities: ["release-builds"], tags: ["release"] },
};

test("launch: pinned for the role only; replaces the session's seen rows", () =>
  withTempStore((store) => {
    store.createProject({ id: "sensen" });
    expect(
      launchProjectMemory(store, "sensen", "A-1", "coder", now),
    ).toBeUndefined();
    for (const input of [palette, director, version])
      editMemoryEntry(store, "sensen", owner, input, now);
    const coder = launchProjectMemory(store, "sensen", "A-1", "coder", now);
    expect(coder).toEqual({
      total: 3,
      pinned: {
        selected: [
          {
            key: "art/palette",
            revision: 1,
            title: "色板",
            summary: "主色 #6B8E5A，按色值验收",
            line: '- art/palette r1："主色 #6B8E5A，按色值验收"',
          },
        ],
        omitted: 0,
        chars: [...'- art/palette r1："主色 #6B8E5A，按色值验收"'].length,
        budget: { entries: 10, chars: 1500 },
      },
    });
    expect(memorySeenBy(store, "sensen", "A-1").map((s) => s.key)).toEqual([
      "art/palette",
    ]);
    const design = launchProjectMemory(
      store,
      "sensen",
      "A-2",
      "design_director",
      now,
    );
    expect(design?.pinned.selected.map((p) => p.key)).toEqual([
      "art/acceptance-overall",
      "art/palette",
    ]);
  }));

test("get_updates briefing: on_match once for a hitting work item, nothing for others", () =>
  withTempStore((store) => {
    store.createProject({ id: "sensen" });
    for (const input of [palette, version])
      editMemoryEntry(store, "sensen", owner, input, now);
    launchProjectMemory(store, "sensen", "A-1", "coder", now);
    const releaseWork = {
      role_id: "coder",
      capabilities: ["release-builds"],
      tags: ["dev"],
      paths: [],
    };
    const first = readMemoryBriefing(store, "sensen", {
      assignment_id: "A-1",
      role_id: "coder",
      work: releaseWork,
      now,
    });
    expect(first.matched.map((m) => [m.key, m.revision, m.summary])).toEqual([
      ["release/version", 1, "versionName 0.4.x 最后发过的号 +1"],
    ]);
    expect(first.updated).toEqual([]);
    const again = readMemoryBriefing(store, "sensen", {
      assignment_id: "A-1",
      role_id: "coder",
      work: releaseWork,
      now,
    });
    expect(again).toEqual({
      matched: [],
      updated: [],
      removed: [],
      omitted: 0,
    });

    launchProjectMemory(store, "sensen", "A-3", "coder", now);
    const unrelated = readMemoryBriefing(store, "sensen", {
      assignment_id: "A-3",
      role_id: "coder",
      work: {
        role_id: "coder",
        capabilities: ["android.emulator"],
        tags: ["dev"],
        paths: [],
      },
      now,
    });
    expect(unrelated).toEqual({
      matched: [],
      updated: [],
      removed: [],
      omitted: 0,
    });
  }));

test("a pinned entry changed mid-session: the next read says rN → rM with the new summary, once", () =>
  withTempStore((store) => {
    store.createProject({ id: "sensen" });
    editMemoryEntry(store, "sensen", owner, palette, now);
    launchProjectMemory(store, "sensen", "A-1", "coder", now);
    editMemoryEntry(
      store,
      "sensen",
      owner,
      { key: "art/palette", summary: "主色改为 #5A7E4A" },
      later,
    );
    const read = () =>
      readMemoryBriefing(store, "sensen", {
        assignment_id: "A-1",
        role_id: "coder",
        now: later,
      });
    expect(read().updated).toEqual([
      {
        key: "art/palette",
        revision: 2,
        title: "色板",
        summary: "主色改为 #5A7E4A",
        from_revision: 1,
        line: "记忆已更新：art/palette r1 → r2",
      },
    ]);
    expect(read().updated).toEqual([]);
    // A fresh launch starts from what it injects: no notice for r2.
    retireMemoryEntry(
      store,
      "sensen",
      owner,
      "art/palette",
      true,
      "不再用",
      later,
    );
    expect(read().removed.map((r) => r.key)).toEqual(["art/palette"]);
    expect(
      launchProjectMemory(store, "sensen", "A-1", "coder", later),
    ).toBeUndefined();
    expect(memorySeenBy(store, "sensen", "A-1")).toEqual([]);
  }));

const signing =
  "受管签名：签名文件在 $CARDIGAN_SIGNING_DIR/sensen.jks，口令由主机注入，不落盘。\n\n步骤：\n1. 打 release 包；\n2. 用 request_signature 送签。";
const builds =
  "出包脚本 scripts/release.sh，产物命名 sensen/dynamicfarm/test/<version>-<sha12>/app.apk。";

test("sensen-godot project notes migrate: same text before and after, repeatable, old rows read-only", () =>
  withTempStore((store) => {
    store.createProject({ id: "sensen" });
    setCapabilityGuide(
      store,
      human,
      "sensen",
      { scope: "project", key: "managed-signing" },
      signing,
      now,
    );
    setCapabilityGuide(
      store,
      human,
      "sensen",
      { scope: "project", key: "release-builds" },
      builds,
      now,
    );
    setCapabilityGuide(
      store,
      human,
      "sensen",
      { scope: "capability", key: "android.emulator" },
      "模拟器说明",
      now,
    );
    const legacy = listCapabilityGuides(store, "sensen");
    const before = ["managed-signing", "release-builds"].map((topic) =>
      projectCapabilityNote(store, "sensen", topic, legacy),
    );
    const topicsBefore = projectCapabilityTopics(store, "sensen");

    const first = migrateProjectCapabilityGuides(store, "sensen", now);
    expect(first).toEqual({
      migrated: ["managed-signing", "release-builds"],
      existing: [],
      differs: [],
      failed: [],
    });
    const migrated = getMemory(store, "sensen", "capability/managed-signing");
    expect(migrated?.entry).toMatchObject({
      kind: "reference",
      status: "active",
    });
    expect(migrated?.current).toMatchObject({
      status: "confirmed",
      load: "on_match",
      applies_to: {
        capabilities: ["managed-signing"],
        roles: [],
        tags: [],
        paths: [],
      },
      body: signing,
      author: { kind: "system" },
    });

    const after = ["managed-signing", "release-builds"].map((topic) =>
      projectCapabilityNote(store, "sensen", topic),
    );
    expect(after).toEqual(before);
    expect(after).toEqual([signing, builds]);
    expect(projectCapabilityTopics(store, "sensen")).toEqual(topicsBefore);

    const events = listMemoryEvents(store, "sensen").length;
    expect(migrateProjectCapabilityGuides(store, "sensen", later)).toEqual({
      migrated: [],
      existing: ["managed-signing", "release-builds"],
      differs: [],
      failed: [],
    });
    expect(listMemoryEvents(store, "sensen")).toHaveLength(events);
    expect(
      getMemory(store, "sensen", "capability/managed-signing")?.revisions,
    ).toHaveLength(1);
    // Capability-scope notes are not touched.
    expect(listCapabilityGuides(store, "sensen")).toEqual(legacy);

    // One editable copy: the migrated topic is edited in memory only.
    const refused = (run: () => unknown) => {
      try {
        run();
      } catch (error) {
        return error instanceof CapabilityGuideError ? error.code : "other";
      }
      return null;
    };
    expect(
      refused(() =>
        setCapabilityGuide(
          store,
          human,
          "sensen",
          { scope: "project", key: "release-builds" },
          "改",
          later,
        ),
      ),
    ).toBe("illegal_transition");
    expect(
      refused(() =>
        deleteCapabilityGuide(store, human, "sensen", {
          scope: "project",
          key: "release-builds",
        }),
      ),
    ).toBe("illegal_transition");
    expect(
      refused(() =>
        setCapabilityGuide(
          store,
          human,
          "sensen",
          { scope: "capability", key: "android.emulator" },
          "新",
          later,
        ),
      ),
    ).toBeNull();

    // Edits in memory are what Agents read; a retired entry reads as none.
    editMemoryEntry(
      store,
      "sensen",
      owner,
      { key: "capability/release-builds", body: "新流程" },
      later,
    );
    expect(projectCapabilityNote(store, "sensen", "release-builds")).toBe(
      "新流程",
    );
    retireMemoryEntry(
      store,
      "sensen",
      owner,
      "capability/release-builds",
      true,
      "停用",
      later,
    );
    expect(projectCapabilityNote(store, "sensen", "release-builds")).toBeNull();
    expect(projectCapabilityTopics(store, "sensen")).toEqual([
      "managed-signing",
    ]);
  }));

test("migration leaves a topic alone whose key is already taken, and reports notes memory refuses", () =>
  withTempStore((store) => {
    store.createProject({ id: "sensen" });
    setCapabilityGuide(
      store,
      human,
      "sensen",
      { scope: "project", key: "managed-signing" },
      signing,
      now,
    );
    editMemoryEntry(
      store,
      "sensen",
      owner,
      {
        key: "capability/managed-signing",
        kind: "rule",
        title: "签名",
        summary: "所有者写的",
        body: "所有者写的",
        owner_confirm: true,
      },
      now,
    );
    setCapabilityGuide(
      store,
      human,
      "sensen",
      { scope: "project", key: "x".repeat(60) },
      builds,
      now,
    );
    const report = migrateProjectCapabilityGuides(store, "sensen", now);
    expect(report.migrated).toEqual([]);
    expect(report.existing).toEqual(["managed-signing"]);
    // The owner's entry is what Agents read now; the log names it.
    expect(report.differs).toEqual(["managed-signing"]);
    expect(report.failed.map((f) => f.topic)).toEqual(["x".repeat(60)]);
    expect(projectCapabilityNote(store, "sensen", "managed-signing")).toBe(
      "所有者写的",
    );
    // The unmigrated topic still reads from its row.
    expect(projectCapabilityNote(store, "sensen", "x".repeat(60))).toBe(builds);
  }));

test("an unreviewed new-key proposal for capability/<topic> changes nothing: note, topics and old entry points stay; migration still runs", () =>
  withTempStore((store) => {
    store.createProject({ id: "sensen" });
    for (const [topic, note] of [
      ["managed-signing", signing],
      ["release-builds", builds],
    ] as const)
      setCapabilityGuide(
        store,
        human,
        "sensen",
        { scope: "project", key: topic },
        note,
        now,
      );
    const agent: MemoryPrincipal = {
      kind: "agent",
      assignment_id: "A-9",
      role_id: "coder",
    };
    const sources = [{ kind: "card_entry", ref: "C-1#1" }];
    // Same kind as the migration would write, and a different kind.
    const same = proposeMemory(
      store,
      "sensen",
      agent,
      {
        key: "capability/managed-signing",
        kind: "reference",
        title: "签名",
        summary: "别的说法",
        body: "别的说法",
        sources,
        reason: "想改",
      },
      now,
    );
    proposeMemory(
      store,
      "sensen",
      agent,
      {
        key: "capability/release-builds",
        kind: "rule",
        title: "出包",
        summary: "别的说法",
        body: "别的说法",
        sources,
        reason: "想改",
      },
      now,
    );
    expect(same.entry.status).toBe("pending");
    // Before migration: still the old rows, still editable by people.
    expect(projectCapabilityNote(store, "sensen", "managed-signing")).toBe(
      signing,
    );
    expect(projectCapabilityTopics(store, "sensen")).toEqual([
      "managed-signing",
      "release-builds",
    ]);
    setCapabilityGuide(
      store,
      human,
      "sensen",
      { scope: "project", key: "release-builds" },
      builds,
      now,
    );

    const report = migrateProjectCapabilityGuides(store, "sensen", later);
    // The host writes over the pending key (the proposal goes stale); a key
    // whose pending kind differs cannot be written and keeps the old row.
    expect(report.migrated).toEqual(["managed-signing"]);
    expect(report.existing).toEqual([]);
    expect(report.failed.map((f) => f.topic)).toEqual(["release-builds"]);
    const detail = getMemory(store, "sensen", "capability/managed-signing");
    expect(detail?.entry.status).toBe("active");
    expect(detail?.current?.body).toBe(signing);
    expect(
      detail?.revisions.find((r) => r.id === same.revision?.id)?.status,
    ).toBe("stale");
    expect(projectCapabilityNote(store, "sensen", "managed-signing")).toBe(
      signing,
    );
    expect(projectCapabilityNote(store, "sensen", "release-builds")).toBe(
      builds,
    );
    expect(projectCapabilityTopics(store, "sensen")).toEqual([
      "managed-signing",
      "release-builds",
    ]);
  }));
