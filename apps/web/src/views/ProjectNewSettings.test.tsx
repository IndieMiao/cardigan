// @vitest-environment jsdom
/**
 * C-1043: 设置 → 高级 → 新建项目. A name alone creates; the drawer follows
 * the command's twelve steps, shows a failed step's reason with “重试”,
 * offers the GitHub App install link while the App step waits, and opens
 * the new board once the project is done. Only the administrator sees it.
 */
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
import { changeControl } from "../testing/controls.js";
import { fakeClient } from "../testing/fixtures.js";
import { selectMenu } from "../testing/menu.js";
import {
  projectNewApi,
  projectNewStaffOptions,
} from "../testing/project-new.js";
import { openSettingsTab } from "../testing/settings-nav.js";
import { PROJECT_NEW_POLL_MS } from "./ProjectNewSettings.js";
import { SettingsPage } from "./SettingsPage.js";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  window.location.hash = "";
});
beforeEach(() => {
  Element.prototype.scrollIntoView ??= () => undefined;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

function setup(api = projectNewApi()) {
  const client = fakeClient(api.client);
  const onOpenProject = vi.fn();
  const page = (revision: number) => (
    <SettingsPage
      client={client}
      projectId="p-1"
      revision={revision}
      onOpenProject={onOpenProject}
    />
  );
  let revision = 0;
  const view = render(page(revision));
  openSettingsTab("新建项目");
  return {
    api,
    onOpenProject,
    /** A live update arrived: the page reads again. */
    refresh: () => {
      revision += 1;
      view.rerender(page(revision));
    },
  };
}
const drawer = () => screen.getByRole("dialog");
const panel = () => screen.findByRole("region", { name: "新建项目" });
const newButton = async () =>
  within(await panel()).findByRole("button", { name: "新建项目" });
const stepRow = (label: string) =>
  within(drawer())
    .getByText(label)
    .closest("[data-settings-row]") as HTMLElement | null;

/** Templates and staffing arrived (the default “通用” is selected). */
const templatesLoaded = (form: HTMLElement) =>
  waitFor(() => {
    expect(
      within(form).getByRole("combobox", { name: "项目模板" }).textContent,
    ).toContain("通用");
    expect(
      within(form).getByRole("combobox", { name: "PM Office" }),
    ).toBeTruthy();
  });
/** The command's defaults (C-1045) in the synthetic staffing. */
const DEFAULT_STAFF = {
  employees: ["E-1", "E-2", "E-3"],
  pm_office: "E-4",
  pm_ops: "E-6",
  host_ops: "E-7",
};

async function create(fields: Record<string, string>) {
  fireEvent.click(await newButton());
  const form = await screen.findByRole("form", { name: "新建项目" });
  await templatesLoaded(form);
  for (const [label, value] of Object.entries(fields))
    changeControl(within(form).getByLabelText(label), { target: { value } });
  fireEvent.click(within(form).getByRole("button", { name: "创建" }));
  return form;
}

test("a name alone creates with the default template and shows the steps", async () => {
  const { api } = setup();
  expect(await screen.findByText("没有新建记录")).toBeTruthy();
  const form = await create({ 项目名: "  Demo  " });
  expect(within(form).getByRole("combobox", { name: "项目模板" })).toBeTruthy();
  await screen.findByRole("heading", { name: "步骤" });
  expect(api.calls.created).toEqual([
    { name: "Demo", template: "general", staff: DEFAULT_STAFF },
  ]);
  expect(stepRow("建项目、登记代号")?.textContent).toContain("进行中");
  expect(stepRow("开工需求卡")?.textContent).toContain("未开始");
  expect(within(drawer()).getAllByText(/进行中/).length).toBeGreaterThan(0);
  // Running: nothing to press but close.
  expect(within(drawer()).queryByRole("button", { name: "重试" })).toBeNull();
});

test("repository, code and template are sent as given", async () => {
  const { api } = setup();
  fireEvent.click(await newButton());
  const form = await screen.findByRole("form", { name: "新建项目" });
  await templatesLoaded(form);
  changeControl(within(form).getByLabelText("项目名"), {
    target: { value: "Shop" },
  });
  changeControl(within(form).getByLabelText("仓库地址（可选）"), {
    target: { value: "git@github.com:acme/shop.git" },
  });
  changeControl(within(form).getByLabelText("代号（可选）"), {
    target: { value: "shp" },
  });
  await selectMenu(/项目模板/, "网页应用");
  // Another template offers its own staffing; 创建 waits for it.
  await waitFor(() =>
    expect(
      within(form)
        .getByRole("button", { name: "创建" })
        .hasAttribute("disabled"),
    ).toBe(false),
  );
  fireEvent.click(within(form).getByRole("button", { name: "创建" }));
  await screen.findByRole("heading", { name: "步骤" });
  expect(api.calls.created).toEqual([
    {
      name: "Shop",
      repo_url: "git@github.com:acme/shop.git",
      code: "SHP",
      template: "web-app",
      staff: DEFAULT_STAFF,
    },
  ]);
  expect(api.calls.staffLoads).toEqual(["general", "web-app"]);
});

test("staffing: the command's defaults are preselected and changes are sent", async () => {
  const { api } = setup();
  fireEvent.click(await newButton());
  const form = await screen.findByRole("form", { name: "新建项目" });
  await templatesLoaded(form);
  changeControl(within(form).getByLabelText("项目名"), {
    target: { value: "Demo" },
  });
  const picker = within(form).getByRole("group", { name: "员工" });
  expect(picker.textContent).toContain("已选 3/4");
  // The one-project employee is left out by default.
  const dedicated = within(picker)
    .getByText("编码丁·专")
    .closest("label") as HTMLElement;
  expect(
    within(dedicated).getByRole("checkbox").getAttribute("aria-checked"),
  ).toBe("false");
  fireEvent.click(within(dedicated).getByRole("checkbox"));
  fireEvent.click(
    within(
      within(picker).getByText("审核乙").closest("label") as HTMLElement,
    ).getByRole("checkbox"),
  );
  expect(
    within(form).getByRole("combobox", { name: "主机运维" }).textContent,
  ).toContain("运维甲");
  await selectMenu(/PM Office/, "E-6 经理乙");
  await selectMenu(/PM Ops/, "E-4 经理甲");
  fireEvent.click(within(form).getByRole("button", { name: "创建" }));
  await screen.findByRole("heading", { name: "步骤" });
  expect(api.calls.created).toEqual([
    {
      name: "Demo",
      template: "general",
      staff: {
        employees: ["E-1", "E-3", "E-30"],
        pm_office: "E-6",
        pm_ops: "E-4",
        host_ops: "E-7",
      },
    },
  ]);
});

test("staffing: a seat the rule cannot fill must be chosen first", async () => {
  const api = projectNewApi();
  api.setStaffOptions(projectNewStaffOptions(false));
  setup(api);
  const form = await create({ 项目名: "Demo" });
  expect(
    within(form).getByRole("combobox", { name: /^PM Office/ }).textContent,
  ).toContain("请选择");
  // The empty seat is pointed out and gets the focus.
  const office = within(form).getByRole("combobox", { name: /^PM Office/ });
  await waitFor(() => expect(office.getAttribute("aria-invalid")).toBe("true"));
  expect(within(form).getByRole("alert").textContent).toBe("请选择一项。");
  expect(document.activeElement).toBe(office);
  expect(api.calls.created).toEqual([]);
  await selectMenu(/PM Office/, "E-4 经理甲");
  fireEvent.click(within(form).getByRole("button", { name: "创建" }));
  await screen.findByRole("heading", { name: "步骤" });
  expect(api.calls.created[0]?.staff?.pm_office).toBe("E-4");
});

test("staffing recorded by step 8: 重试 keeps it and offers no choice", async () => {
  const api = projectNewApi([
    {
      project: "demo",
      name: "Demo",
      running: false,
      staff: {
        recorded: true,
        employees: null,
        pm_office: "E-4",
        pm_ops: null,
        host_ops: null,
      },
    },
  ]);
  api.fail("demo", "standing：herdr 没有启动");
  setup(api);
  fireEvent.click(
    within(await screen.findByRole("table", { name: "新建记录" })).getByRole(
      "button",
      { name: "Demo" },
    ),
  );
  await within(drawer()).findByRole("heading", { name: "步骤" });
  expect(
    within(drawer()).queryByRole("heading", { name: "员工与常驻" }),
  ).toBeNull();
  fireEvent.click(within(drawer()).getByRole("button", { name: "重试" }));
  await waitFor(() => expect(api.calls.retried).toEqual(["demo"]));
  expect(api.calls.retriedStaff).toEqual([undefined]);
  expect(api.calls.staffLoads).toEqual([]);
});

test("an unusable code is pointed out and nothing is sent", async () => {
  const { api } = setup();
  const form = await create({ 项目名: "Demo", "代号（可选）": "1AB" });
  expect(within(form).getByText(/以字母开头/)).toBeTruthy();
  expect(
    within(form).getByRole("button", { name: "创建" }).hasAttribute("disabled"),
  ).toBe(true);
  expect(api.calls.created).toEqual([]);
});

test("a refusal stays in the form with what was typed", async () => {
  const api = projectNewApi();
  api.refuseNext("代号 DEMO 已被现有项目占用；用 --code <代号> 换一个");
  setup(api);
  const form = await create({ 项目名: "Demo" });
  expect(await screen.findByText(/代号 DEMO 已被现有项目占用/)).toBeTruthy();
  expect(
    (within(form).getByLabelText("项目名") as HTMLInputElement).value,
  ).toBe("Demo");
});

test("a failed step shows why; 重试 continues at it", async () => {
  const { api, refresh } = setup();
  await create({ 项目名: "Demo" });
  await screen.findByRole("heading", { name: "步骤" });
  api.advance("demo", "项目 demo，代号 DEMO");
  api.advance("demo", "按项目模板 general 第 1 版");
  api.fail("demo", "github：gh 没有登录");
  refresh();
  await waitFor(() =>
    expect(stepRow("GitHub 仓库、部署密钥和检查工作流")?.textContent).toContain(
      "失败",
    ),
  );
  expect(within(drawer()).getByText("github：gh 没有登录")).toBeTruthy();
  expect(stepRow("建项目、登记代号")?.textContent).toContain(
    "项目 demo，代号 DEMO",
  );
  // The staffing is not recorded yet: it can still change, and goes along.
  expect(
    await within(drawer()).findByRole("heading", { name: "员工与常驻" }),
  ).toBeTruthy();
  await waitFor(() =>
    expect(
      within(drawer()).getByRole("combobox", { name: "PM Office" }).textContent,
    ).toContain("经理甲"),
  );
  fireEvent.click(within(drawer()).getByRole("button", { name: "重试" }));
  await waitFor(() => expect(api.calls.retried).toEqual(["demo"]));
  expect(api.calls.retriedStaff).toEqual([DEFAULT_STAFF]);
  await waitFor(() =>
    expect(within(drawer()).queryByRole("button", { name: "重试" })).toBeNull(),
  );
  expect(stepRow("GitHub 仓库、部署密钥和检查工作流")?.textContent).toContain(
    "进行中",
  );
  expect(stepRow("角色和项目偏好")?.textContent).toContain("已完成");
});

test("while the App step waits, the install link is offered", async () => {
  const { api, refresh } = setup();
  await create({ 项目名: "Demo" });
  await screen.findByRole("heading", { name: "步骤" });
  for (let i = 0; i < 3; i++) api.advance("demo");
  const url = "https://github.com/apps/cardigan-bot/installations/new";
  api.wait("demo", url);
  refresh();
  const opened = vi.spyOn(window, "open").mockReturnValue(null);
  fireEvent.click(
    await within(drawer()).findByRole("button", { name: "安装 GitHub App" }),
  );
  expect(opened).toHaveBeenCalledWith(url, "_blank", "noopener,noreferrer");
  expect(stepRow("GitHub App 覆盖仓库")?.textContent).toContain("等待安装");
  // Installed: the command goes on by itself.
  api.advance("demo");
  refresh();
  await waitFor(() =>
    expect(
      within(drawer()).queryByRole("button", { name: "安装 GitHub App" }),
    ).toBeNull(),
  );
  expect(stepRow("仓库克隆到主机")?.textContent).toContain("进行中");
});

test("an install link that is not GitHub's is not shown", async () => {
  const { api, refresh } = setup();
  await create({ 项目名: "Demo" });
  await screen.findByRole("heading", { name: "步骤" });
  for (let i = 0; i < 3; i++) api.advance("demo");
  api.wait("demo", "javascript:alert(1)");
  refresh();
  await waitFor(() =>
    expect(stepRow("GitHub App 覆盖仓库")?.textContent).toContain("等待安装"),
  );
  expect(
    within(drawer()).queryByRole("button", { name: "安装 GitHub App" }),
  ).toBeNull();
});

test("done while watched: the new board opens", async () => {
  const { api, refresh, onOpenProject } = setup();
  await create({ 项目名: "Demo" });
  await screen.findByRole("heading", { name: "步骤" });
  api.finish("demo");
  refresh();
  await waitFor(() => expect(onOpenProject).toHaveBeenCalledWith("demo"));
  expect(onOpenProject).toHaveBeenCalledTimes(1);
  expect(
    within(drawer()).getByRole("button", { name: "打开看板" }),
  ).toBeTruthy();
});

test("back on the page: the list shows each record's progress", async () => {
  const api = projectNewApi([
    { project: "alpha", name: "Alpha", code: "ALP" },
    { project: "beta", name: "Beta", code: "BET" },
  ]);
  api.advance("alpha");
  api.fail("alpha", "setup：launch.yaml 缺启动配置");
  api.finish("beta");
  const { onOpenProject } = setup(api);
  const table = await screen.findByRole("table", { name: "新建记录" });
  for (const label of ["项目名", "编号", "代号", "进度", "状态"])
    expect(
      within(table).getByRole("columnheader", { name: label }),
    ).toBeTruthy();
  const row = (name: string) =>
    within(table).getByRole("button", { name }).closest("tr") as HTMLElement;
  // Newest first.
  expect(
    within(table)
      .getAllByRole("button")
      .map((b) => b.textContent),
  ).toEqual(["Beta", "Alpha"]);
  expect(row("Alpha").textContent).toContain("1/12");
  expect(row("Alpha").textContent).toContain("失败");
  expect(row("Beta").textContent).toContain("12/12");
  expect(row("Beta").textContent).toContain("已建好");
  // A project already done does not jump by itself when opened.
  fireEvent.click(within(table).getByRole("button", { name: "Beta" }));
  fireEvent.click(
    await within(drawer()).findByRole("button", { name: "打开看板" }),
  );
  expect(onOpenProject).toHaveBeenCalledWith("beta");
  expect(onOpenProject).toHaveBeenCalledTimes(1);
});

test("while a creation runs, the page rereads on its own", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const { api } = setup(projectNewApi([{ project: "demo", name: "Demo" }]));
  const table = await screen.findByRole("table", { name: "新建记录" });
  expect(table.textContent).toContain("0/12");
  api.advance("demo");
  await act(async () => {
    vi.advanceTimersByTime(PROJECT_NEW_POLL_MS);
  });
  await waitFor(() => expect(table.textContent).toContain("1/12"));
});

test("a member has no 新建项目 entry", async () => {
  const api = projectNewApi();
  const list = vi.fn(api.client.projectNewList);
  render(
    <SettingsPage
      client={fakeClient({ ...api.client, projectNewList: list })}
      projectId="p-1"
      admin={false}
    />,
  );
  const nav = await screen.findByRole("navigation", { name: "设置分栏" });
  expect(within(nav).queryByRole("button", { name: "新建项目" })).toBeNull();
  expect(list).not.toHaveBeenCalled();
});

test("a member following a link to it is refused", async () => {
  window.location.hash = "#/p/p-1/settings?tab=project-new";
  const api = projectNewApi();
  const list = vi.fn(api.client.projectNewList);
  render(
    <SettingsPage
      client={fakeClient({ ...api.client, projectNewList: list })}
      projectId="p-1"
      admin={false}
    />,
  );
  expect(await screen.findByText("仅管理员可以访问")).toBeTruthy();
  expect(list).not.toHaveBeenCalled();
});
