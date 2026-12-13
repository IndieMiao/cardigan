// @vitest-environment jsdom
/**
 * C-989: the members page. The administrator lists members, invites, changes
 * the global role and project grants, deactivates and restores; each change
 * is one request, the server's answer replaces that member's row, a failure
 * shows its reason where it happened and keeps the value as it was. Anyone
 * else never reaches the page.
 */
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { App } from "../App.js";
import {
  ApiError,
  type CardiganClient,
  type MemberAdminRow,
  type MembersView,
} from "../api.js";
import { changeControl } from "../testing/controls.js";
import { fakeClient } from "../testing/fixtures.js";
import { SettingsPage } from "./SettingsPage.js";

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
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.location.hash = "";
});

const owner: MemberAdminRow = {
  id: "M-1",
  name: "邵杰",
  title: "所有者",
  avatar: null,
  role: "owner",
  login: "owner",
  status: "active",
  last_login_at: "2026-01-01T00:00:00.000Z",
  grants: null,
};
const lisi: MemberAdminRow = {
  id: "M-2",
  name: "李四",
  title: "成员",
  avatar: null,
  role: "member",
  login: "lisi",
  status: "active",
  last_login_at: null,
  grants: [{ project_id: "p-1", role: "member" }],
};
const projects = [
  { id: "p-1", name: "Cardigan" },
  { id: "p-2", name: "Web" },
];

/** A server holding the members; writes answer the row as now stored. */
function server(overrides: Partial<CardiganClient> = {}) {
  let rows = [lisi, owner];
  const put = (row: MemberAdminRow) => {
    rows = rows.map((r) => (r.id === row.id ? row : r));
    return row;
  };
  const find = (id: string) => rows.find((r) => r.id === id) as MemberAdminRow;
  const calls = {
    members: vi.fn(
      async (): Promise<MembersView> => ({ members: rows, projects }),
    ),
    setMemberRole: vi.fn(async (id: string, role: "member" | "observer") =>
      put({ ...find(id), role }),
    ),
    setMemberGrants: vi.fn(
      async (id: string, grants: MemberAdminRow["grants"]) =>
        put({ ...find(id), grants }),
    ),
    setMemberActive: vi.fn(async (id: string, active: boolean) =>
      put({ ...find(id), status: active ? "active" : "inactive" }),
    ),
    inviteMember: vi.fn(async () => ({
      id: "INV-3",
      role: "member" as const,
      grants: [{ project_id: "p-2", role: "observer" as const }],
      expires_at: "2026-01-04T00:00:00.000Z",
      token: "tok-123",
    })),
  };
  return { client: fakeClient({ ...calls, ...overrides }), calls };
}

async function open(client: CardiganClient) {
  render(<SettingsPage projectId="p-1" client={client} />);
  fireEvent.click(screen.getByRole("button", { name: "成员" }));
  return screen.findByRole("table", { name: "成员列表" });
}
// The table is behind the open drawer (aria-hidden) while a test reads it.
const row = (table: HTMLElement, name: string) =>
  within(table)
    .getAllByRole("row", { hidden: true })
    .find((r) =>
      within(r).queryByRole("button", { name, hidden: true }),
    ) as HTMLElement;
async function drawerFor(table: HTMLElement, name: string) {
  fireEvent.click(within(row(table, name)).getByRole("button", { name }));
  return screen.findByRole("dialog", { name });
}

test("the table lists the administrator first with role, projects, status and last sign-in", async () => {
  const { client } = server();
  const table = await open(client);
  const rows = within(table).getAllByRole("row").slice(1);
  expect(rows.map((r) => r.textContent)).toEqual([
    expect.stringMatching(/^邵杰管理员全部项目在职/),
    "李四成员Cardigan（成员）在职—",
  ]);
  expect(rows[0]?.querySelector("time")?.getAttribute("datetime")).toBe(
    owner.last_login_at,
  );
});

test("changing the role saves at once and the row shows the server's answer", async () => {
  const { client, calls } = server();
  const table = await open(client);
  const drawer = await drawerFor(table, "李四");
  changeControl(within(drawer).getByRole("combobox", { name: "全局角色" }), {
    target: { value: "observer" },
  });
  await waitFor(() =>
    expect(calls.setMemberRole).toHaveBeenCalledWith("M-2", "observer"),
  );
  await waitFor(() =>
    expect(row(table, "李四").textContent).toContain("观察者"),
  );
  expect(calls.setMemberRole).toHaveBeenCalledTimes(1);
  // An observer's grants read as observer, and only observer can be granted.
  expect(row(table, "李四").textContent).toContain("Cardigan（观察者）");
  fireEvent.keyDown(within(drawer).getByRole("combobox", { name: "Web" }), {
    key: "ArrowDown",
  });
  expect(
    screen.getAllByRole("option").map((option) => option.textContent),
  ).toEqual(["无权限", "观察者"]);
});

test("a project grant saves the whole set at once; a failure stays on that project and keeps the old value", async () => {
  const failing = vi.fn(async () => {
    throw new ApiError(400, "validation_failed", "项目 p-2 不存在");
  });
  const { client, calls } = server({ setMemberGrants: failing });
  const table = await open(client);
  const drawer = await drawerFor(table, "李四");
  const web = within(drawer).getByRole("combobox", { name: "Web" });
  changeControl(web, { target: { value: "observer" } });
  await waitFor(() =>
    expect(failing).toHaveBeenCalledWith("M-2", [
      { project_id: "p-1", role: "member" },
      { project_id: "p-2", role: "observer" },
    ]),
  );
  const warning = await within(drawer).findByText(/项目 p-2 不存在/);
  expect(warning.closest("[data-settings-row]")?.textContent).toContain("Web");
  expect(web.textContent).toContain("无权限");
  expect(row(table, "李四").textContent).toContain("Cardigan（成员）");
  // The failure reads the list again.
  await waitFor(() => expect(calls.members).toHaveBeenCalledTimes(2));
});

test("removing a grant sends the rest; the row follows the server", async () => {
  const { client, calls } = server();
  const table = await open(client);
  const drawer = await drawerFor(table, "李四");
  changeControl(within(drawer).getByRole("combobox", { name: "Cardigan" }), {
    target: { value: "" },
  });
  await waitFor(() =>
    expect(calls.setMemberGrants).toHaveBeenCalledWith("M-2", []),
  );
  await waitFor(() =>
    expect(row(table, "李四").textContent).toBe("李四成员—在职—"),
  );
});

test("deactivating asks first, then the row turns 已停用 and 恢复 brings it back", async () => {
  const { client, calls } = server();
  const table = await open(client);
  const drawer = await drawerFor(table, "李四");
  fireEvent.click(within(drawer).getByRole("button", { name: "停用" }));
  const confirm = await screen.findByRole("dialog", { name: "停用 李四？" });
  fireEvent.click(within(confirm).getByRole("button", { name: "停用" }));
  await waitFor(() =>
    expect(calls.setMemberActive).toHaveBeenCalledWith("M-2", false),
  );
  await waitFor(() =>
    expect(row(table, "李四").textContent).toContain("已停用"),
  );
  fireEvent.click(await within(drawer).findByRole("button", { name: "恢复" }));
  await waitFor(() =>
    expect(calls.setMemberActive).toHaveBeenLastCalledWith("M-2", true),
  );
  await waitFor(() => expect(row(table, "李四").textContent).toContain("在职"));
});

test("the administrator's own row has no role, grant or status controls", async () => {
  const { client } = server();
  const table = await open(client);
  const drawer = await drawerFor(table, "邵杰");
  expect(within(drawer).queryByRole("combobox")).toBeNull();
  expect(within(drawer).queryByRole("button", { name: "停用" })).toBeNull();
  expect(within(drawer).getByText("全部项目")).toBeTruthy();
});

test("an invitation sends the role, projects and lifetime and shows the link once to copy", async () => {
  const { client, calls } = server();
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });
  await open(client);
  fireEvent.click(screen.getByRole("button", { name: "邀请成员" }));
  const drawer = await screen.findByRole("dialog", { name: "邀请成员" });
  changeControl(within(drawer).getByRole("combobox", { name: "Web" }), {
    target: { value: "observer" },
  });
  const hours = within(drawer).getByLabelText("有效期（小时）");
  expect((hours as HTMLInputElement).value).toBe("72");
  fireEvent.change(hours, { target: { value: "200" } });
  expect(
    within(drawer)
      .getByRole("button", { name: "生成邀请链接" })
      .hasAttribute("disabled"),
  ).toBe(true);
  fireEvent.change(hours, { target: { value: "24" } });
  fireEvent.click(within(drawer).getByRole("button", { name: "生成邀请链接" }));
  await waitFor(() =>
    expect(calls.inviteMember).toHaveBeenCalledWith({
      role: "member",
      grants: [{ project_id: "p-2", role: "observer" }],
      hours: 24,
    }),
  );
  const link = await within(drawer).findByLabelText("邀请链接");
  expect((link as HTMLInputElement).value).toBe(
    `${window.location.origin}/invite#tok-123`,
  );
  expect(drawer.textContent).toContain("Web（观察者）");
  fireEvent.click(within(drawer).getByRole("button", { name: "复制链接" }));
  await waitFor(() =>
    expect(writeText).toHaveBeenCalledWith(
      `${window.location.origin}/invite#tok-123`,
    ),
  );
});

test("an observer invitation offers observer grants only", async () => {
  const { client, calls } = server();
  await open(client);
  fireEvent.click(screen.getByRole("button", { name: "邀请成员" }));
  const drawer = await screen.findByRole("dialog", { name: "邀请成员" });
  changeControl(within(drawer).getByRole("combobox", { name: "Cardigan" }), {
    target: { value: "member" },
  });
  fireEvent.click(within(drawer).getByRole("button", { name: "观察者" }));
  expect(
    within(drawer).getByRole("combobox", { name: "Cardigan" }).textContent,
  ).toContain("观察者");
  fireEvent.click(within(drawer).getByRole("button", { name: "生成邀请链接" }));
  await waitFor(() =>
    expect(calls.inviteMember).toHaveBeenCalledWith({
      role: "observer",
      grants: [{ project_id: "p-1", role: "observer" }],
      hours: 72,
    }),
  );
});

test("an invitation the server refuses keeps the form with the reason", async () => {
  const { client } = server({
    inviteMember: async () => {
      throw new ApiError(
        403,
        "members_disabled",
        "当前执行模式只允许管理员登录，不能邀请成员",
      );
    },
  });
  await open(client);
  fireEvent.click(screen.getByRole("button", { name: "邀请成员" }));
  const drawer = await screen.findByRole("dialog", { name: "邀请成员" });
  fireEvent.click(within(drawer).getByRole("button", { name: "生成邀请链接" }));
  expect(
    await within(drawer).findByText(
      "当前执行模式只允许管理员登录，不能邀请成员",
    ),
  ).toBeTruthy();
  expect(within(drawer).queryByLabelText("邀请链接")).toBeNull();
});

test("a member opening the members page directly is refused and nothing is read", async () => {
  window.location.hash = "#/p/p-1/settings?tab=members";
  const { client, calls } = server({
    me: async () => ({
      member: { id: "M-2", name: "李四", title: "成员", avatar: null },
      role: "member",
      projects: [{ id: "p-1", role: "member" }],
    }),
  });
  render(<App client={client} />);
  expect(await screen.findByText("仅管理员可以访问")).toBeTruthy();
  expect(screen.queryByRole("table", { name: "成员列表" })).toBeNull();
  expect(calls.members).not.toHaveBeenCalled();
});
