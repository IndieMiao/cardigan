import { expect, test } from "vitest";
import {
  HOST_OPS_MACHINE_SECTIONS,
  hostOpsSectionScope,
  machineHostOpsOwner,
  readinessItemScope,
} from "./machine-host-ops.js";

test("stray emulators are machine-level; everything else stays with the project (C-1094)", () => {
  expect(HOST_OPS_MACHINE_SECTIONS).toEqual(["unregistered_emulators"]);
  for (const section of HOST_OPS_MACHINE_SECTIONS)
    expect(hostOpsSectionScope(section)).toBe("machine");
  for (const section of [
    // Attributed to one project's Assignments; only it may stop them.
    "orphan_processes",
    "dispatch_stalls",
    "lost",
    "paused",
    "findings",
    "sessions",
    "launch_warnings",
    "worker_maintenance",
    "idle_scarce_sessions",
    "prompt_confirmations",
  ])
    expect(hostOpsSectionScope(section)).toBe("project");
});

test("disk, network and jump readiness are machine-level; the binding's items are not (C-1094)", () => {
  for (const key of ["disk", "network", "jump"])
    expect(readinessItemScope(key)).toBe("machine");
  for (const key of [
    "mcp",
    "tunnel",
    "helper",
    "agent_tools",
    "config",
    "avd:Pixel_7",
    "simulator:iPhone 15",
  ])
    expect(readinessItemScope(key)).toBe("project");
});

test("the designated project handles the machine; unavailable, the next available one does (C-1094)", () => {
  const bound = [
    { project_id: "alpha", available: true },
    { project_id: "cardigan", available: true },
    { project_id: "sensen", available: true },
  ];
  expect(machineHostOpsOwner(bound, "cardigan")).toBe("cardigan");
  expect(
    machineHostOpsOwner(
      bound.map((c) =>
        c.project_id === "cardigan" ? { ...c, available: false } : c,
      ),
      "cardigan",
    ),
  ).toBe("alpha");
  // Not bound to the machine at all: the first available bound project.
  expect(machineHostOpsOwner(bound.slice(2), "cardigan")).toBe("sensen");
  expect(
    machineHostOpsOwner(
      bound.map((c) => ({ ...c, available: false })),
      "cardigan",
    ),
  ).toBeUndefined();
  expect(machineHostOpsOwner([], "cardigan")).toBeUndefined();
});
