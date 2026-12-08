/**
 * C-925 contract: a work item that installs the packages on its card on the
 * machine's emulator is only placed (assignment and queue migration alike)
 * on a machine of the architecture those packages need, unless the human
 * wrote one. SEN-C-549 W-1927: arm64-only packages, mac-mini (arm64) full,
 * steamdeck (x64) free.
 */
import { expect, test } from "vitest";
import type {
  Assignment,
  Attachment,
  Card,
  Event,
  Machine,
  Run,
  WorkItem,
} from "../entities.js";
import type { MachinePlacement } from "../machine-placement.js";
import type { WorkItemRequirements } from "../machine-requirements.js";
import type { CommandState } from "./core.js";
import { assign } from "./pm.js";
import { migrateQueuedRun } from "./queued-run-migration.js";
import {
  fixture,
  human,
  id,
  now,
  placement,
  ports,
  run,
  value,
} from "./test-fixtures.js";

const system = { kind: "system" as const, project_id: human.project_id };
const A1 = id("assignment", 1);
const W1 = id("work_item", 1);
const R1 = id("run", 1);
const C1 = id("card", 1);
const C2 = id("card", 2);
const host = (machine: string, arch: string): Machine => ({
  id: machine,
  label: machine,
  herdr_machine: machine,
  os: arch === "arm64" ? "darwin" : "linux",
  arch,
  tags: [],
  max_assignments: 6,
  status: "online",
  last_seen: now,
});
const healthy = (emulators: { limit: number; occupied: number }) =>
  ({
    remote_binding: "allowed",
    observation_target_matches: true,
    health: { status: "passed", available: true },
    capabilities: [
      { key: "harness.codex", version: "1.2.3", available: true },
      { key: "android.emulator", version: "35", available: true },
      { key: "android.device", version: "1", available: true },
      { key: "android.any", version: null, available: true },
      { key: "godot", version: "4.4", available: true },
    ],
    limit: 6,
    occupied: 1,
    resources: new Map([["android.emulator", emulators]]),
  }) satisfies MachinePlacement;
const apk = (
  n: number,
  abis: readonly string[],
  extra: Record<string, unknown> = {},
): Attachment =>
  ({
    id: `attachment-${n}`,
    card_id: C1,
    sha256: String(n).padStart(64, "0"),
    mime: "application/vnd.android.package-archive",
    size: 1024,
    uploaded_by: "human",
    storage_path: `attachments/${n}`,
    attach_to: {
      kind: "timeline_entry",
      id: `${C1}#1` as never,
    },
    kind: "evidence",
    android_abis: abis,
    ...extra,
  }) as Attachment;
const ARM64 = ["arm64-v8a"];
const BOTH = ["arm64-v8a", "x86_64"];
const W1927: WorkItemRequirements = {
  capabilities: ["android.emulator", "godot"],
};

const selected = (requested: WorkItemRequirements = {}): Event => ({
  id: "0".repeat(25).concat("9") as never,
  seq: 900,
  card_id: C1,
  type: "machine_selected",
  actor: system,
  payload: {
    work_item_id: W1,
    assignment_id: A1,
    machine_id: "mac-mini",
    requested,
  } as never,
  created_at: now,
});

/** W1 asks for an emulator; mac-mini's are all busy, steamdeck's are free. */
function state(
  attachments: readonly Attachment[],
  options: {
    requirements?: WorkItemRequirements;
    queued?: boolean;
    machines?: readonly Machine[];
    related?: readonly string[];
  } = {},
): CommandState {
  const s = fixture();
  const queued: Run = {
    ...run(1),
    status: "queued",
    queue_reason: "concurrency_limit",
    queue_entered_at: "2025-12-31T22:30:00.000Z",
  };
  const item = (w: WorkItem): WorkItem => {
    if (w.id !== W1) return w;
    const { assignment_id, ...rest } = w;
    return {
      ...rest,
      status: "todo",
      requirements: options.requirements ?? W1927,
      ...(options.queued && assignment_id ? { assignment_id } : {}),
    } as WorkItem;
  };
  return {
    ...s,
    cards: s.cards.map((c) =>
      c.id === C1
        ? {
            ...c,
            related_cards: (options.related ?? []) as Card["related_cards"],
          }
        : c,
    ),
    machines: [
      ...(options.machines ?? []),
      host("mac-mini", "arm64"),
      host("steamdeck", "x64"),
    ],
    roles: s.roles.map((r) => ({ ...r, worktree: "none" })),
    read_machine_placement: () =>
      placement([
        ["mac-mini", healthy({ limit: 1, occupied: 1 })],
        ["steamdeck", healthy({ limit: 1, occupied: 0 })],
        ["mac-studio", healthy({ limit: 1, occupied: 0 })],
      ]),
    work_items: s.work_items.map(item),
    assignments: options.queued
      ? s.assignments.map((x) =>
          x.id === A1
            ? ({
                ...x,
                machine_id: "mac-mini",
                runtime_state: "not_provisioned",
                session_ref: undefined,
                employee_id: "E-13",
              } as unknown as Assignment)
            : x,
        )
      : s.assignments.filter((x) => x.id !== A1),
    runs: options.queued ? [queued] : [],
    attachments: [...attachments],
    events: options.queued ? [selected()] : [],
  };
}

const migrate = (s: CommandState, admissible = ["steamdeck", "mac-studio"]) =>
  migrateQueuedRun(
    s,
    system,
    {
      run_id: R1,
      admissible,
      reason: "android.emulator 名额 1/1 已满",
      queued_at: "2025-12-31T22:30:00.000Z",
    },
    { ...ports(), unreservedAssignment: () => true },
  );
const assignW1 = (s: CommandState) =>
  value(assign(s, human, { work_item_id: W1, role_id: "coder" }, ports()));
const audit = (events: readonly Event[]) =>
  events.find((e) => e.type === "machine_selected")?.payload as Record<
    string,
    unknown
  >;

test("SEN-C-549 W-1927: an arm64-only package keeps the queued Run off the free x64 steamdeck", () => {
  const result = migrate(state([apk(7, ARM64)], { queued: true }), [
    "steamdeck",
  ]);
  expect(result.ok).toBe(false);
  expect(result.ok ? "" : result.error.message).toContain(
    "steamdeck (arch=arm64（本卡安卓包 attachment-7（arm64-v8a）只能装在 arm64 机器的模拟器上）",
  );
  // Without the package the same Run moves to steamdeck, as before C-925.
  expect(
    value(migrate(state([], { queued: true }), ["steamdeck"])).data.machine_id,
  ).toBe("steamdeck");
});

test("the migration may still go to another arm64 machine, and the audit names the source", () => {
  const s = state([apk(7, ARM64)], {
    queued: true,
    machines: [host("mac-studio", "arm64")],
  });
  const effect = value(migrate(s));
  expect(effect.data.machine_id).toBe("mac-studio");
  expect(audit(effect.events)).toMatchObject({
    machine_id: "mac-studio",
    // `requested` stays what the caller asked for; the arch is derived anew.
    requested: {},
    derived_requirements: {
      arch: "arm64",
      source: {
        kind: "card_packages",
        card_id: C1,
        packages: [{ attachment_id: "attachment-7", abis: ARM64 }],
      },
      reason:
        "本卡安卓包 attachment-7（arm64-v8a）只能装在 arm64 机器的模拟器上",
    },
    excluded: expect.arrayContaining([
      {
        machine_id: "steamdeck",
        reasons: [
          "arch=arm64（本卡安卓包 attachment-7（arm64-v8a）只能装在 arm64 机器的模拟器上）",
        ],
      },
    ]),
  });
});

test("assignment waits for an arm64 machine instead of taking the free x64 one", () => {
  const effect = assignW1(state([apk(7, ARM64)]));
  expect(effect.data.machine_id).toBe("mac-mini");
  expect(audit(effect.events)).toMatchObject({
    queued_on: ["android.emulator 名额 1/1"],
    derived_requirements: { arch: "arm64" },
  });
  expect(effect.events.some((e) => e.type === "package_arch_unspecified")).toBe(
    false,
  );
  // Packages without native code, or with both ABIs, leave the choice open.
  for (const files of [[], [apk(7, [])], [apk(7, BOTH)]]) {
    const open = assignW1(state(files));
    expect(open.data.machine_id).toBe("steamdeck");
    expect(audit(open.events)).not.toHaveProperty("derived_requirements");
  }
  // Every live package counts: one arm64-only among several.
  expect(
    assignW1(state([apk(7, BOTH), apk(8, []), apk(9, ARM64)])).data.machine_id,
  ).toBe("mac-mini");
});

test("superseded, expired and other cards' packages do not count", () => {
  for (const files of [
    [apk(7, ARM64), apk(8, BOTH, { supersedes: "attachment-7" })],
    [
      apk(7, ARM64, {
        streamed_artifact: {
          blob_id: "b",
          run_id: R1,
          created_at: now,
          expired: { at: now, reason: "age" },
        },
      }),
    ],
    [apk(7, ARM64, { card_id: C2 })],
  ])
    expect(assignW1(state(files)).data.machine_id).toBe("steamdeck");
});

test("the human's arch wins, and work without an emulator is not narrowed", () => {
  for (const requirements of [
    { ...W1927, arch: "x64" },
    { capabilities: ["android.device", "godot"] },
    { capabilities: ["godot"] },
  ]) {
    const effect = assignW1(state([apk(7, ARM64)], { requirements }));
    // The same machine as without the package.
    expect(effect.data.machine_id).toBe(
      assignW1(state([], { requirements })).data.machine_id,
    );
    expect(audit(effect.events)).not.toHaveProperty("derived_requirements");
    expect(
      effect.events.some((e) => e.type === "package_arch_unspecified"),
    ).toBe(false);
  }
  expect(
    assignW1(
      state([apk(7, ARM64)], { requirements: { ...W1927, arch: "x64" } }),
    ).data.machine_id,
  ).toBe("steamdeck");
  // `android.any` may take the emulator, so it is narrowed.
  expect(
    assignW1(
      state([apk(7, ARM64)], {
        requirements: { capabilities: ["android.any"] },
      }),
    ).data.machine_id,
  ).toBe("mac-mini");
  // So is a migration: the written arch is kept as written.
  expect(
    value(
      migrate(
        state([apk(7, ARM64)], {
          queued: true,
          requirements: { ...W1927, arch: "x64" },
        }),
        ["steamdeck"],
      ),
    ).data.machine_id,
  ).toBe("steamdeck");
});

test("an explicitly chosen machine is taken as chosen", () => {
  expect(
    value(
      assign(
        state([apk(7, ARM64)]),
        human,
        { work_item_id: W1, role_id: "coder", machine_id: "steamdeck" },
        ports(),
      ),
    ).data.machine_id,
  ).toBe("steamdeck");
});

test("packages not linked to the work item only tell PM", () => {
  const linked = assignW1(
    state([apk(7, ARM64, { card_id: C2 })], { related: [C2] }),
  );
  expect(linked.data.machine_id).toBe("steamdeck");
  const hint = linked.events.find((e) => e.type === "package_arch_unspecified");
  expect(hint?.payload).toMatchObject({
    work_item_id: W1,
    machine_id: "steamdeck",
    arch: "arm64",
    basis: "linked_card",
    package_card_id: C2,
    packages: [{ attachment_id: "attachment-7", abis: ARM64 }],
  });
  expect(linked.timeline.at(-1)?.body).toBe(
    `${W1} 要用模拟器，要求里没写 arch；关联卡 ${C2} 的安卓包 attachment-7（arm64-v8a）只有 arm64。系统认不出它要装哪个包，没有自动限制架构（本次派到 steamdeck）；如要装这个包，请在要求里写 arch=arm64`,
  );
  // Without a link, the project's latest package with native code.
  const latest = assignW1(
    state([apk(7, BOTH, { card_id: C2 }), apk(8, ARM64, { card_id: C2 })]),
  );
  expect(
    latest.events.find((e) => e.type === "package_arch_unspecified")?.payload,
  ).toMatchObject({ basis: "latest_project_package", arch: "arm64" });
  // No hint when the latest package runs anywhere, when the card has its own
  // packages, or when the arch is written.
  for (const s of [
    state([apk(7, ARM64, { card_id: C2 }), apk(8, BOTH, { card_id: C2 })]),
    state([apk(7, ARM64, { card_id: C2 }), apk(8, BOTH)], { related: [C2] }),
    state([apk(7, ARM64, { card_id: C2 })], {
      related: [C2],
      requirements: { ...W1927, arch: "x64" },
    }),
  ])
    expect(
      assignW1(s).events.some((e) => e.type === "package_arch_unspecified"),
    ).toBe(false);
});
