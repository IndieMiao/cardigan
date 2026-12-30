// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ApiError, type ProjectGroupsView } from "../api.js";
import { changeControl } from "../testing/controls.js";
import { fakeClient } from "../testing/fixtures.js";
import { openSettingsTab } from "../testing/settings-nav.js";
import { SettingsPage } from "./SettingsPage.js";

/** C-1110: 设置 → 高级 → 项目组 (C-1109 方案 B), the administrator's only. */

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.location.hash = "";
});
beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

const PROJECTS = [
  { id: "fnk-app", code: "FNKA", name: "fnk-app" },
  { id: "fuenke", code: "FNKD", name: "fuenke" },
  { id: "fnk-collab", code: "FNKC", name: "fnk-collab" },
  { id: "sentinel", code: "SEN", name: "sentinel" },
  { id: "kestrel", code: "KES", name: "kestrel" },
] as const;

function groupsView(
  groups: readonly { name: string; projects: readonly string[] }[],
): ProjectGroupsView {
  const groupOf = new Map(
    groups.flatMap((g) => g.projects.map((p) => [p, g.name] as const)),
  );
  return {
    groups: groups.map((g) => ({
      name: g.name,
      projects: g.projects.map(
        (id) =>
          PROJECTS.find((p) => p.id === id) ?? { id, code: null, name: id },
      ),
      updated_at: "2026-12-27T15:00:00.000Z",
    })),
    projects: PROJECTS.map((p) => ({ ...p, group: groupOf.get(p.id) ?? null })),
  };
}

const FNK = { name: "FNK", projects: ["fnk-app", "fuenke"] };

function setup(
  overrides: {
    setProjectGroup?: (
      name: string,
      projects: readonly string[],
    ) => Promise<ProjectGroupsView>;
    clearProjectGroup?: (name: string) => Promise<ProjectGroupsView>;
    groups?: ProjectGroupsView;
  } = {},
) {
  // The server: what a save or a clear wrote is what the next read returns.
  let stored = overrides.groups ?? groupsView([FNK]);
  const projectGroups = vi.fn(async () => stored);
  const setProjectGroup = vi.fn(
    overrides.setProjectGroup ??
      (async (name: string, projects: readonly string[]) => {
        stored = groupsView([{ name, projects }]);
        return stored;
      }),
  );
  const clearProjectGroup = vi.fn(
    overrides.clearProjectGroup ??
      (async () => {
        stored = groupsView([]);
        return stored;
      }),
  );
  const onSaved = vi.fn();
  window.location.hash = "#/p/fnk-collab/settings";
  render(
    <SettingsPage
      client={fakeClient({ projectGroups, setProjectGroup, clearProjectGroup })}
      projectId="fnk-collab"
      onProjectGroupsSaved={onSaved}
    />,
  );
  openSettingsTab("项目组");
  return { projectGroups, setProjectGroup, clearProjectGroup, onSaved };
}

const table = () => screen.findByRole("table", { name: "项目组" });
const drawer = () => screen.getByRole("dialog");
const box = (name: RegExp) =>
  within(drawer()).getByRole("checkbox", { name }) as HTMLButtonElement;

test("the panel lists each group with its projects; a group opens in a drawer with its projects ticked", async () => {
  setup({
    groups: groupsView([
      FNK,
      { name: "OPS", projects: ["sentinel", "kestrel"] },
    ]),
  });
  const list = await table();
  for (const label of ["组名", "项目", "更新时间"])
    expect(
      within(list).getByRole("columnheader", { name: label }),
    ).toBeTruthy();
  const row = within(list)
    .getByRole("button", { name: "FNK" })
    .closest("tr") as HTMLElement;
  expect(
    within(row)
      .getAllByRole("cell")
      .map((c) => c.textContent),
  ).toContain("fnk-app（FNKA）、fuenke（FNKD）");
  fireEvent.click(within(list).getByRole("button", { name: "FNK" }));
  expect(
    within(drawer()).getByRole("heading", { name: "项目组 FNK" }),
  ).toBeTruthy();
  expect(box(/^fnk-app/).getAttribute("aria-checked")).toBe("true");
  expect(box(/^fuenke/).getAttribute("aria-checked")).toBe("true");
  expect(box(/^fnk-collab/).getAttribute("aria-checked")).toBe("false");
  // A project in another group must leave it first.
  expect(box(/^sentinel.* · OPS 组$/).disabled).toBe(true);
  // An unchanged group has nothing to save.
  expect(
    within(drawer())
      .getByRole("button", { name: "保存" })
      .getAttribute("aria-disabled"),
  ).toBe("true");
});

test("保存 sends the ticked projects once; the table and the switcher then show the server's answer", async () => {
  const { setProjectGroup, onSaved } = setup();
  fireEvent.click(within(await table()).getByRole("button", { name: "FNK" }));
  fireEvent.click(box(/^fnk-collab/));
  fireEvent.click(within(drawer()).getByRole("button", { name: "保存" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(setProjectGroup.mock.calls).toEqual([
    ["FNK", ["fnk-app", "fuenke", "fnk-collab"]],
  ]);
  expect(onSaved).toHaveBeenCalledTimes(1);
  expect(onSaved.mock.calls[0]?.[0].groups[0].projects).toHaveLength(3);
  const row = within(await table())
    .getByRole("button", { name: "FNK" })
    .closest("tr") as HTMLElement;
  expect(row.textContent).toContain("fnk-collab（FNKC）");
});

test("a failed save keeps the drawer, the draft and the reason; the group is unchanged", async () => {
  const { setProjectGroup, projectGroups, onSaved } = setup({
    setProjectGroup: async () => {
      throw new ApiError(409, "project_group_rejected", "项目已在别的组里");
    },
  });
  fireEvent.click(within(await table()).getByRole("button", { name: "FNK" }));
  fireEvent.click(box(/^fnk-collab/));
  fireEvent.click(within(drawer()).getByRole("button", { name: "保存" }));
  expect(await within(drawer()).findByText(/项目已在别的组里/)).toBeTruthy();
  expect(setProjectGroup).toHaveBeenCalledTimes(1);
  expect(onSaved).not.toHaveBeenCalled();
  expect(box(/^fnk-collab/).getAttribute("aria-checked")).toBe("true");
  // The table is read again and still shows the group as it was.
  await waitFor(() => expect(projectGroups).toHaveBeenCalledTimes(2));
  const row = screen
    .getByRole("table", { name: "项目组", hidden: true })
    .querySelector("tr:last-child") as HTMLElement;
  expect(row.textContent).not.toContain("fnk-collab");
});

test("closing with unsaved ticks asks first; keeping them leaves the drawer open", async () => {
  setup();
  fireEvent.click(within(await table()).getByRole("button", { name: "FNK" }));
  fireEvent.click(box(/^fnk-collab/));
  fireEvent.click(within(drawer()).getByRole("button", { name: "取消" }));
  const ask = await screen.findByRole("dialog", { name: "放弃未保存的修改？" });
  fireEvent.click(within(ask).getByRole("button", { name: "继续编辑" }));
  expect(screen.getByRole("heading", { name: "项目组 FNK" })).toBeTruthy();
  fireEvent.click(within(drawer()).getByRole("button", { name: "取消" }));
  fireEvent.click(
    within(
      await screen.findByRole("dialog", { name: "放弃未保存的修改？" }),
    ).getByRole("button", { name: "放弃修改" }),
  );
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

test("switching to another settings panel with unsaved ticks asks first", async () => {
  setup();
  fireEvent.click(within(await table()).getByRole("button", { name: "FNK" }));
  fireEvent.click(box(/^fnk-collab/));
  // The drawer is modal; the panel switch is the in-app guarded way out.
  const { guardLeave } = await import("../leave-guard.js");
  const left = vi.fn();
  act(() => guardLeave(left));
  expect(left).not.toHaveBeenCalled();
  expect(
    await screen.findByRole("dialog", { name: "放弃未保存的修改？" }),
  ).toBeTruthy();
});

test("a new group needs a free, valid name and two projects", async () => {
  const { setProjectGroup } = setup();
  await table();
  fireEvent.click(screen.getByRole("button", { name: "新建项目组" }));
  const name = within(drawer()).getByLabelText("组名");
  const save = within(drawer()).getByRole("button", { name: "保存" });
  changeControl(name, { target: { value: "FNK" } });
  expect(within(drawer()).getByText("已有同名项目组")).toBeTruthy();
  changeControl(name, { target: { value: "-bad" } });
  expect(within(drawer()).getByText(/以字母或数字开头/)).toBeTruthy();
  changeControl(name, { target: { value: "OPS" } });
  fireEvent.click(box(/^sentinel/));
  expect(save.getAttribute("aria-disabled")).toBe("true");
  fireEvent.click(save);
  expect(setProjectGroup).not.toHaveBeenCalled();
  fireEvent.click(box(/^kestrel/));
  expect(save.getAttribute("aria-disabled")).toBeNull();
  fireEvent.click(save);
  await waitFor(() =>
    expect(setProjectGroup.mock.calls).toEqual([
      ["OPS", ["sentinel", "kestrel"]],
    ]),
  );
});

test("解散项目组 asks, then clears the group", async () => {
  const { clearProjectGroup, onSaved } = setup();
  fireEvent.click(within(await table()).getByRole("button", { name: "FNK" }));
  fireEvent.keyDown(
    within(drawer()).getByRole("button", { name: "更多项目组操作" }),
    { key: "Enter" },
  );
  fireEvent.click(await screen.findByRole("menuitem", { name: "解散项目组" }));
  const ask = await screen.findByRole("dialog", { name: "解散项目组 FNK？" });
  fireEvent.click(within(ask).getByRole("button", { name: "解散" }));
  await waitFor(() => expect(clearProjectGroup.mock.calls).toEqual([["FNK"]]));
  expect(await screen.findByText("没有项目组")).toBeTruthy();
  expect(onSaved).toHaveBeenCalledTimes(1);
});

test("a member's settings have no 项目组 entry, and a link to it is refused", () => {
  const projectGroups = vi.fn();
  window.location.hash = "#/p/p-1/settings?tab=project-groups";
  render(
    <SettingsPage
      client={fakeClient({ projectGroups })}
      projectId="p-1"
      admin={false}
    />,
  );
  expect(screen.getByText("仅管理员可以访问")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "项目组" })).toBeNull();
  expect(projectGroups).not.toHaveBeenCalled();
});
