// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ApiError, type CardiganClient } from "../api.js";
import { changeControl } from "../testing/controls.js";
import { fakeClient } from "../testing/fixtures.js";
import { selectMenu } from "../testing/menu.js";
import { projectTemplatesApi } from "../testing/project-templates.js";
import { openSettingsTab, unfoldDetails } from "../testing/settings-nav.js";
import { fromDraft, toDraft } from "./project-template-draft.js";
import { SettingsPage } from "./SettingsPage.js";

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

function setup(
  overrides: Partial<CardiganClient> = {},
  api = projectTemplatesApi(),
) {
  const client = fakeClient({ ...api, ...overrides });
  render(<SettingsPage client={client} projectId="p-1" />);
  openSettingsTab("项目模板");
  return { api, client };
}
const table = () => screen.findByRole("table", { name: "项目模板" });
const drawer = () => screen.getByRole("dialog");
const row = (name: string) =>
  within(screen.getByRole("table", { name: "项目模板" }))
    .getByRole("button", { name })
    .closest("tr") as HTMLElement;
const cells = (tr: HTMLElement) =>
  Object.fromEntries(
    within(tr)
      .getAllByRole("cell")
      .map((c) => [c.dataset.label ?? c.dataset.record, c.textContent]),
  );

async function create(
  kind: "空白" | "复制模板" | "从项目另存",
  id: string,
  pick?: () => void,
) {
  fireEvent.click(screen.getByRole("button", { name: "新建模板" }));
  const form = await screen.findByRole("form", { name: "新建项目模板" });
  fireEvent.click(within(form).getByRole("button", { name: kind }));
  pick?.();
  changeControl(within(form).getByLabelText("模板编号"), {
    target: { value: id },
  });
  fireEvent.click(within(form).getByRole("button", { name: "创建模板" }));
  await screen.findByText(/已建项目模板/);
  await within(drawer()).findByRole("heading", { name: "概况" });
}

test("the list shows name, source, version, state and projects in use; the built-in one only copies", async () => {
  setup();
  await table();
  for (const label of ["名称", "编号", "来源", "版本", "在用项目", "状态"])
    expect(screen.getByRole("columnheader", { name: label })).toBeTruthy();
  expect(cells(row("通用"))).toMatchObject({
    编号: "general",
    来源: "内置",
    版本: "v1",
    在用项目: "1 个",
    aside: "启用",
  });
  fireEvent.click(screen.getByRole("button", { name: "通用" }));
  await screen.findByRole("button", { name: "复制为新模板" });
  expect(within(drawer()).queryByRole("button", { name: "编辑" })).toBeNull();
  expect(
    within(drawer()).queryByRole("button", { name: "更多项目模板操作" }),
  ).toBeNull();
  // Status first; the blocks are folded under “详情”.
  expect(within(drawer()).getByText("内置，只能复制")).toBeTruthy();
  await unfoldDetails(drawer());
  for (const block of [
    "角色",
    "流程偏好",
    "高危路径",
    "卡片模板",
    "检查命令",
    "默认机器",
    "版本历史",
  ])
    expect(
      within(drawer()).getByRole("heading", { name: block, level: 3 }),
    ).toBeTruthy();
  expect(within(drawer()).getByText("pnpm build")).toBeTruthy();
  expect(
    within(drawer()).getByText(".github/**、deploy/**、infra/**"),
  ).toBeTruthy();
});

test("blank, copy and save-from-project each create one template shown in the list and detail", async () => {
  const api = projectTemplatesApi();
  const created = vi.fn(api.createProjectTemplate);
  setup({ createProjectTemplate: created }, api);
  await table();
  await create("空白", "blank-one");
  expect(within(drawer()).getByText("自建")).toBeTruthy();
  fireEvent.click(within(drawer()).getByRole("button", { name: "关闭抽屉" }));

  await create("复制模板", "copy-one");
  expect(
    within(drawer()).getByRole("heading", { name: "通用（副本） · copy-one" }),
  ).toBeTruthy();
  fireEvent.click(within(drawer()).getByRole("button", { name: "关闭抽屉" }));

  await create("从项目另存", "from-p1");
  expect(screen.getByText(/沿用通用命令：e2e/)).toBeTruthy();
  fireEvent.click(within(drawer()).getByRole("button", { name: "关闭抽屉" }));

  expect(created.mock.calls.map(([input]) => input)).toEqual([
    { id: "blank-one", source: { kind: "blank" } },
    { id: "copy-one", source: { kind: "template", id: "general", version: 1 } },
    { id: "from-p1", source: { kind: "project", project_id: "p-1" } },
  ]);
  await waitFor(() =>
    expect(
      within(screen.getByRole("table", { name: "项目模板" }))
        .getAllByRole("row")
        .slice(1)
        .map((tr) => cells(tr).编号),
    ).toEqual(["general", "blank-one", "copy-one", "from-p1"]),
  );
  expect(cells(row("p-1 的配置"))).toMatchObject({
    来源: "自建",
    版本: "v1",
    在用项目: "0 个",
  });
});

test("saving an edit raises the version by one and the old version stays viewable", async () => {
  const { api } = setup();
  await table();
  await create("复制模板", "team");
  fireEvent.click(
    await within(drawer()).findByRole("button", { name: "编辑" }),
  );
  const form = screen.getByRole("form", { name: "编辑项目模板" });
  changeControl(within(form).getByLabelText("模板名称"), {
    target: { value: "团队" },
  });
  changeControl(within(form).getByLabelText("build"), {
    target: { value: "pnpm -r build" },
  });
  fireEvent.click(within(form).getByRole("button", { name: "保存为新版本" }));
  await screen.findByText("已保存为 v2");
  expect(api.entries.get("team")?.versions.map((v) => v.version)).toEqual([
    1, 2,
  ]);
  expect(
    api.entries.get("team")?.versions[1]?.content.check_commands.build,
  ).toBe("pnpm -r build");
  // C-1083: the drawer shows v2 once it has read the template again.
  await within(drawer()).findByText("v2", { selector: "dd" });

  // History: v1 is still there with its own content.
  changeControl(within(drawer()).getByRole("combobox", { name: "查看版本" }), {
    target: { value: "1" },
  });
  await within(drawer()).findByText("pnpm build");
  const history = within(drawer()).getByRole("table", { name: "版本历史" });
  expect(
    within(history)
      .getAllByRole("row")
      .slice(1)
      .map((tr) => cells(tr).lead),
  ).toEqual(["v2", "v1"]);
  fireEvent.click(within(drawer()).getByRole("button", { name: "关闭抽屉" }));
  await waitFor(() => expect(cells(row("团队")).版本).toBe("v2"));
});

// C-1083: the saved note comes from the save reply; the facts wait for the
// next read of the template, which on a loaded runner lands later.
test("after a save the drawer keeps the old version until the template is read again", async () => {
  const api = projectTemplatesApi();
  let held: Promise<void> | undefined;
  let release = () => {};
  setup(
    {
      projectTemplate: async (id) => {
        await held;
        return api.projectTemplate(id);
      },
    },
    api,
  );
  await table();
  await create("复制模板", "team");
  fireEvent.click(
    await within(drawer()).findByRole("button", { name: "编辑" }),
  );
  const form = screen.getByRole("form", { name: "编辑项目模板" });
  changeControl(within(form).getByLabelText("build"), {
    target: { value: "pnpm -r build" },
  });
  held = new Promise((done) => {
    release = done;
  });
  fireEvent.click(within(form).getByRole("button", { name: "保存为新版本" }));
  await screen.findByText("已保存为 v2");
  expect(within(drawer()).getByText("v1", { selector: "dd" })).toBeTruthy();
  expect(within(drawer()).queryByText("v2", { selector: "dd" })).toBeNull();
  release();
  await within(drawer()).findByText("v2", { selector: "dd" });
});

test("a failed save shows the reason and keeps the form; leaving with edits asks first", async () => {
  const updateProjectTemplate = vi
    .fn()
    .mockRejectedValue(
      new ApiError(
        409,
        "project_template_rejected",
        "项目模板 team 已有新版本 2，请在它的基础上修改",
      ),
    );
  setup({ updateProjectTemplate });
  await table();
  await create("空白", "team");
  fireEvent.click(
    await within(drawer()).findByRole("button", { name: "编辑" }),
  );
  const form = screen.getByRole("form", { name: "编辑项目模板" });
  changeControl(within(form).getByLabelText("说明"), {
    target: { value: "改过的说明" },
  });
  fireEvent.click(within(form).getByRole("button", { name: "保存为新版本" }));
  await screen.findByText(/已有新版本 2/);
  expect(updateProjectTemplate).toHaveBeenCalledWith(
    "team",
    expect.objectContaining({ description: "改过的说明" }),
    1,
  );
  expect(
    (within(form).getByLabelText("说明") as HTMLTextAreaElement).value,
  ).toBe("改过的说明");

  // A JSON field that does not parse never reaches the server.
  changeControl(within(form).getByLabelText("其它偏好（JSON）"), {
    target: { value: "{oops" },
  });
  fireEvent.click(within(form).getByRole("button", { name: "保存为新版本" }));
  expect(await within(form).findByText("请填写 JSON 对象")).toBeTruthy();
  expect(updateProjectTemplate).toHaveBeenCalledTimes(1);

  fireEvent.click(within(drawer()).getByRole("button", { name: "关闭抽屉" }));
  const ask = await screen.findByRole("dialog", {
    name: "放弃未保存的修改？",
  });
  fireEvent.click(within(ask).getByRole("button", { name: "继续编辑" }));
  expect(screen.getByRole("form", { name: "编辑项目模板" })).toBeTruthy();
});

test("switching a template off leaves the new-project choices; the built-in one has no switch", async () => {
  const { api } = setup();
  await table();
  await create("空白", "team");
  await selectMenu(/^更多项目模板操作$/, "停用");
  await screen.findByText("已停用，新建项目时不再出现");
  await within(drawer()).findByText("停用", { selector: "dd *" });
  expect(
    (await api.projectTemplateChoices()).templates.map((t) => t.id),
  ).toEqual(["general"]);
  await selectMenu(/^更多项目模板操作$/, "启用");
  await screen.findByText("已启用");
  expect(
    (await api.projectTemplateChoices()).templates.map((t) => t.id),
  ).toEqual(["general", "team"]);
  await selectMenu(/^更多项目模板操作$/, "停用");
  await screen.findByText("已停用，新建项目时不再出现");
  fireEvent.click(within(drawer()).getByRole("button", { name: "关闭抽屉" }));
  await waitFor(() => expect(cells(row("team")).aside).toBe("停用"));
});

test("an untouched template draft round-trips; fields map onto the content", () => {
  const api = projectTemplatesApi();
  const content = api.entries.get("general")?.versions[0]?.content;
  if (!content) throw new Error("missing fixture");
  const back = fromDraft(toDraft(content));
  expect(back).toEqual({ ok: true, content });
  const draft = toDraft(content);
  const edited = fromDraft({
    ...draft,
    flow_version: "",
    numbers: { ...draft.numbers, review_max_rounds: "0" },
    machines: "",
  });
  expect(edited).toEqual({
    ok: false,
    errors: { review_max_rounds: "请输入正整数", machines: "至少填写一台机器" },
  });
  const moved = fromDraft({
    ...draft,
    other: JSON.stringify({ flow_version: 3 }),
  });
  expect(moved.ok).toBe(false);
});
