// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ExecutionAssignment, ExecutionData } from "../api.js";
import { splitStanding } from "../execution-display.js";
import { executionDisplayFixture } from "../testing/execution-display-fixture.js";
import { fakeClient } from "../testing/fixtures.js";
import { ExecutionPage } from "./ExecutionPage.js";

// C-919: in-service standing Assignments are pinned in their own group.
// The C-314 fixture has A-4 (PM Ops), A-5 (host ops) and A-8 (PM front desk,
// external); A-9 is an extra released PM Ops.
beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  window.location.hash = "#/p/p-1/execution?view=all";
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
  window.history.replaceState(null, "", "/");
});
const withReleased = (): ExecutionData => {
  const data = executionDisplayFixture();
  const ops = data.assignments[3] as ExecutionAssignment;
  return {
    ...data,
    assignments: [
      ...data.assignments,
      {
        ...ops,
        id: "A-9",
        status: "released",
        runtime_state: "released",
        last_mcp_activity_at: "2026-11-15T07:50:00Z",
      },
    ],
  };
};
const show = (data: ExecutionData = withReleased()) =>
  render(
    <ExecutionPage
      projectId="p-1"
      client={fakeClient({
        execution: async () => data,
        executionRuns: async () => ({ runs: [], total: 0, next_cursor: null }),
      })}
    />,
  );
/** Table rows in order: "[group]" for a heading, otherwise the Assignment id. */
const rows = () =>
  [...document.querySelectorAll(".execution-table tbody:not([hidden]) tr")]
    .filter((row) => row.closest("tbody")?.hidden !== true)
    .map((row) => {
      const toggle = row.querySelector("button[aria-controls]");
      if (toggle)
        return `[${toggle.getAttribute("aria-label")?.replace(/^(折叠|展开)|分组$/gu, "")}]`;
      return row.querySelector(".execution-open")?.textContent;
    });
const click = (name: string) =>
  fireEvent.click(screen.getByRole("button", { name }));
function displayItem(name: string) {
  fireEvent.keyDown(screen.getByRole("button", { name: "显示" }), {
    key: "ArrowDown",
  });
  fireEvent.click(screen.getByRole("menuitemcheckbox", { name }));
  fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
}
const standingTop = ["[常驻]", "A-8", "A-4", "A-5"];

test("sorting by either header only reorders the rows below the standing group", async () => {
  show();
  await screen.findByRole("table");
  // Newest activity first; A-9 is newest but released, so it stays below.
  expect(rows()).toEqual([
    ...standingTop,
    "A-9",
    "A-7",
    "A-6",
    "A-3",
    "A-2",
    "A-1",
  ]);
  click("最近活动");
  expect(rows()).toEqual([
    ...standingTop,
    "A-1",
    "A-2",
    "A-3",
    "A-6",
    "A-7",
    "A-9",
  ]);
  click("运行状态");
  expect(rows().slice(0, 4)).toEqual(standingTop);
  expect(rows().slice(-2)).toEqual(["A-9", "A-6"]);
  click("运行状态");
  expect(rows().slice(0, 4)).toEqual(standingTop);
  expect(rows().slice(4, 6)).toEqual(["A-9", "A-6"]);
  // The standing group folds like any other group.
  click("折叠常驻分组");
  expect(rows()[0]).toBe("[常驻]");
  expect(rows()).not.toContain("A-8");
  expect(screen.getByRole("button", { name: "展开常驻分组" })).toBeTruthy();
  // Toolbar filters still apply to standing rows.
  fireEvent.change(screen.getByRole("searchbox"), {
    target: { value: "W-1" },
  });
  expect(rows()).toEqual(["A-1"]);
});

test.each([false, true])(
  "employee and machine grouping keep one standing group on top without repeats; narrow=%s",
  async (narrow) => {
    vi.stubGlobal("matchMedia", () => ({
      matches: narrow,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    show();
    await screen.findByRole("button", { name: "查看 A-1 详情" });
    const groupNames = () =>
      screen
        .getAllByRole("button", { name: /^折叠.+分组$/ })
        .map((b) => b.getAttribute("aria-label"));
    const once = () => {
      for (const id of ["A-8", "A-4", "A-5"])
        expect(
          screen.getAllByRole("button", { name: `查看 ${id} 详情` }),
        ).toHaveLength(1);
    };
    // Ungrouped: the standing group is the only group.
    expect(groupNames()).toEqual(["折叠常驻分组"]);
    displayItem("分组");
    // 王熙凤's group holds only the released A-9; A-4 stays pinned.
    expect(groupNames()).toEqual([
      "折叠常驻分组",
      "折叠王熙凤分组",
      "折叠未分配员工分组",
      "折叠赵云分组",
      "折叠孙悟空分组",
      "折叠赵云分组",
    ]);
    once();
    expect(screen.queryByRole("button", { name: "折叠大乔分组" })).toBeNull();
    expect(screen.queryByRole("button", { name: "折叠张良分组" })).toBeNull();
    displayItem("分组字段：机器");
    expect(groupNames()).toEqual(["折叠常驻分组", "折叠fixture分组"]);
    once();
    const standing = narrow
      ? screen.getByRole("region", { name: "常驻分组" })
      : screen.getByRole("rowgroup", { name: "常驻" });
    expect(
      within(standing)
        .getAllByRole("button", { name: /^查看 A-\d+ 详情$/ })
        .map((b) => b.textContent),
    ).toEqual(["A-8", "A-4", "A-5"]);
    click("卡片");
    const lanes = screen
      .getAllByRole("region", { name: /泳道$/ })
      .map((r) => r.getAttribute("aria-label"));
    expect(lanes).toEqual(["机器泳道", "常驻泳道", "fixture泳道"]);
    expect(
      within(screen.getByRole("region", { name: "常驻泳道" }))
        .getAllByRole("listitem")
        .map((li) => li.getAttribute("aria-label")),
    ).toEqual(["张良 A-8", "王熙凤 A-4", "大乔 A-5"]);
    once();
  },
);

test("employee lanes name each person in the mixed standing lane only", async () => {
  show();
  await screen.findByRole("table");
  click("卡片");
  const standing = screen.getByRole("region", { name: "常驻泳道" });
  for (const name of ["张良", "王熙凤", "大乔"])
    expect(within(standing).getByText(name)).toBeTruthy();
  // An employee's own lane keeps the name in its title only.
  const lane = screen.getByRole("region", { name: "孙悟空泳道" });
  expect(within(lane).getAllByText("孙悟空")).toHaveLength(1);
});

test("without in-service standing rows there is no empty group; released ones keep the old rules", async () => {
  window.location.hash = "#/p/p-1/execution?view=released";
  const view = show();
  await screen.findByRole("table");
  expect(rows()).toEqual(["A-9", "A-6"]);
  expect(screen.queryByRole("button", { name: /常驻分组$/ })).toBeNull();
  // The released PM keeps its role label in the ordinary rows.
  expect(screen.getByText("常驻 PM · 后台")).toBeTruthy();
  view.unmount();
  window.location.hash = "#/p/p-1/execution?view=all";
  const data = withReleased();
  show({
    ...data,
    assignments: data.assignments.filter(
      (a) => a.work_item_id || a.status === "released",
    ),
  });
  await screen.findByRole("table");
  expect(rows()).toEqual(["A-9", "A-7", "A-6", "A-3", "A-2", "A-1"]);
  expect(screen.queryByRole("button", { name: /常驻分组$/ })).toBeNull();
  displayItem("分组");
  expect(screen.queryByRole("button", { name: /常驻分组$/ })).toBeNull();
  click("卡片");
  expect(screen.queryByRole("region", { name: "常驻泳道" })).toBeNull();
});

test("the fixed order is front desk, PM Ops, host ops, then other standing roles by id", () => {
  const base = executionDisplayFixture().assignments[3] as ExecutionAssignment;
  const as = (
    id: string,
    role_id: string,
    standing_mode: string | null,
  ): ExecutionAssignment => ({ ...base, id, role_id, standing_mode });
  const { standing, rest } = splitStanding([
    as("A-10", "observer", null),
    as("A-3", "host_ops", null),
    as("A-2", "pm", "ops"),
    as("A-9", "pm", "office"),
    as("A-4", "auditor", null),
    { ...as("A-5", "pm", "office"), status: "released" },
    { ...as("A-6", "coder", null), work_item_id: "W-6" },
  ]);
  expect(standing?.rows.map((a) => a.id)).toEqual([
    "A-9",
    "A-2",
    "A-3",
    "A-4",
    "A-10",
  ]);
  expect(rest.map((a) => a.id)).toEqual(["A-5", "A-6"]);
  expect(splitStanding(rest).standing).toBeUndefined();
});
