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
import { App } from "../App.js";
import { HttpCardiganClient, type PreferencesView } from "../api.js";
import { changeControl } from "../testing/controls.js";
import { fakeClient, project } from "../testing/fixtures.js";
import { settingsTab } from "../testing/settings-nav.js";
import { SettingsPage } from "./SettingsPage.js";
import { resetSettingWrites } from "./useSettingWrite.js";

// C-1035: the authorization panel is one checklist of what PM or the system
// handles, sent by one “保存” through the existing per-line writes.
vi.stubGlobal(
  "ResizeObserver",
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
);
beforeEach(() => {
  window.location.hash = "#/p/p-1/settings";
});
afterEach(async () => {
  cleanup();
  resetSettingWrites();
  window.location.hash = "";
  await new Promise((r) => setTimeout(r, 50));
});

/** Every line, in list order, with the write the old switch made. */
const LINES = [
  ["流程", "general"],
  ["功能细节", "feature_detail"],
  ["需求范围变化", "scope_change"],
  ["权限", "permission"],
  ["合并由 PM 代确认", "pm_merge_confirmation"],
  ["花钱", "spending"],
  ["账号", "account"],
  ["删除数据", "data_deletion"],
  ["凭据", "credential"],
  ["对外发布", "publish"],
  ["人标记的敏感卡", "sensitive"],
] as const;

const base: PreferencesView = {
  auto_merge_after_minutes: null,
  merge_gate_enabled: true,
  decision_delegation: { publish: true },
};
const checked = (box: HTMLElement) => box.getAttribute("aria-checked");
const box = (label: string) =>
  screen.getByRole("checkbox", { name: new RegExp(`^${label} `) });
const save = () => screen.getByRole("button", { name: "保存" });

/** A synthetic server that merges partial preference writes, as the real one does. */
function server(initial: PreferencesView = base) {
  let state: PreferencesView = structuredClone(initial);
  const calls: [string, ...unknown[]][] = [];
  const client = fakeClient({
    preferences: async () => structuredClone(state),
    setDelegation: async (p, category, next, key) => {
      calls.push(["setDelegation", p, category, next, key]);
      state = {
        ...state,
        decision_delegation: {
          ...state.decision_delegation,
          [category]: next,
        },
      };
    },
    setPmMergeConfirmation: async (p, next, key) => {
      calls.push(["setPmMergeConfirmation", p, next, key]);
      state = { ...state, pm_merge_confirmation: next };
    },
  });
  return {
    client,
    calls,
    get state() {
      return state;
    },
  };
}

test("C-1035 all eleven lines sit in one checklist; ticks send nothing until 保存", async () => {
  const s = server();
  render(<SettingsPage client={s.client} projectId="p-1" />);
  await screen.findByRole("checkbox", { name: /^流程 / });
  const panel = screen.getByRole("region", { name: "授权" });
  const group = within(panel).getByRole("region", {
    name: "交给 PM 或系统处理的事",
  });
  expect(within(group).getAllByRole("checkbox")).toHaveLength(LINES.length);
  expect(within(panel).queryAllByRole("switch")).toEqual([]);
  // One heading, no description lines under it or under the rows.
  expect(group.querySelectorAll("p")).toHaveLength(0);
  expect(
    within(group)
      .getAllByRole("checkbox")
      .map(
        (b) =>
          b.closest("[data-settings-row]")?.querySelector("label")?.textContent,
      ),
  ).toEqual(LINES.map(([label]) => label));
  // Names state the current value; defaults follow the old switches.
  expect(
    within(group)
      .getAllByRole("checkbox")
      .map((b) => checked(b)),
  ).toEqual([
    "true",
    "true",
    "true",
    "true",
    "true",
    "false",
    "false",
    "false",
    "false",
    "true",
    "false",
  ]);
  expect(screen.getByRole("checkbox", { name: "花钱 由人拍板" })).toBeTruthy();
  expect(
    screen.getByRole("checkbox", { name: "合并由 PM 代确认 由 PM 代确认" }),
  ).toBeTruthy();
  expect(save().getAttribute("aria-disabled")).toBe("true");
  fireEvent.click(save());
  // A click on the name ticks the line; the state says what it will become.
  fireEvent.click(within(group).getByText("花钱"));
  expect(checked(box("花钱"))).toBe("true");
  expect(screen.getByRole("checkbox", { name: "花钱 改为由 PM 代拍" })).toBe(
    box("花钱"),
  );
  expect(save().getAttribute("aria-disabled")).toBeNull();
  // Unticking again leaves nothing to save.
  fireEvent.click(box("花钱"));
  expect(screen.getByRole("checkbox", { name: "花钱 由人拍板" })).toBeTruthy();
  expect(save().getAttribute("aria-disabled")).toBe("true");
  fireEvent.click(save());
  await act(async () => {});
  expect(s.calls).toEqual([]);
});

test("C-1035 saving every line gives the same writes and stored values as flipping each old switch", async () => {
  const s = server();
  const expected = server();
  render(<SettingsPage client={s.client} projectId="p-1" />);
  await screen.findByRole("checkbox", { name: /^流程 / });
  const before = LINES.map(([label]) => checked(box(label)) === "true");
  for (const [label] of LINES) fireEvent.click(box(label));
  expect(s.calls).toEqual([]);
  fireEvent.click(save());
  expect(await screen.findByText("授权已保存")).toBeTruthy();
  // The old page: one switch, one write per line, with the same arguments.
  for (const [i, [, key]] of LINES.entries()) {
    const next = !before[i];
    if (key === "pm_merge_confirmation")
      await expected.client.setPmMergeConfirmation("p-1", next, "k");
    else await expected.client.setDelegation("p-1", key, next, "k");
  }
  const strip = (calls: [string, ...unknown[]][]) =>
    calls.map((c) => c.slice(0, -1));
  expect(strip(s.calls)).toEqual(strip(expected.calls));
  expect(new Set(s.calls.map((c) => c.at(-1))).size).toBe(LINES.length);
  expect(s.state).toEqual(expected.state);
  // The page shows what the server now stores, with nothing left to save.
  await waitFor(() =>
    expect(LINES.map(([label]) => checked(box(label)) === "true")).toEqual(
      before.map((v) => !v),
    ),
  );
  expect(
    screen.getByRole("checkbox", { name: "花钱 由 PM 代拍" }),
  ).toBeTruthy();
  expect(
    screen.getByRole("checkbox", { name: "合并由 PM 代确认 由人确认" }),
  ).toBeTruthy();
  await waitFor(() =>
    expect(save().getAttribute("aria-disabled")).toBe("true"),
  );
});

test("C-1035 only the changed lines are sent, and over HTTP each body is the one the old switch sent", async () => {
  const sent: { url: string; body: unknown; key: string | undefined }[] = [];
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method && init.method !== "GET") {
      sent.push({
        url,
        body: JSON.parse(String(init.body)),
        key: (init.headers as Record<string, string>)["Idempotency-Key"],
      });
      return new Response("{}");
    }
    return new Response(
      JSON.stringify(url.endsWith("/preferences") ? base : {}),
    );
  });
  const http = new HttpCardiganClient(fetcher);
  render(<SettingsPage client={http} projectId="p-1" />);
  await screen.findByRole("checkbox", { name: /^花钱 / });
  fireEvent.click(box("合并由 PM 代确认"));
  fireEvent.click(box("花钱"));
  fireEvent.click(box("对外发布"));
  fireEvent.click(save());
  await screen.findByText("授权已保存");
  const old: typeof sent = [];
  const direct = new HttpCardiganClient(async (url, init) => {
    old.push({
      url: String(url),
      body: JSON.parse(String(init?.body)),
      key: undefined,
    });
    return new Response("{}");
  });
  await direct.setPmMergeConfirmation("p-1", false, "a");
  await direct.setDelegation("p-1", "spending", true, "b");
  await direct.setDelegation("p-1", "publish", false, "c");
  expect(sent.map(({ url, body }) => ({ url, body }))).toEqual(
    old.map(({ url, body }) => ({ url, body })),
  );
  expect(sent.map((r) => r.body)).toEqual([
    { pm_merge_confirmation: false },
    { decision_delegation: { spending: true } },
    { decision_delegation: { publish: false } },
  ]);
  expect(sent.every((r) => r.key)).toBe(true);
});

test("C-1035 a refused line keeps its tick and names why; the others are saved", async () => {
  const s = server();
  const client = {
    ...s.client,
    setDelegation: vi.fn(
      async (p: string, category: string, next: boolean, key: string) => {
        if (category === "publish") throw new Error("服务暂时不可用");
        await s.client.setDelegation(p, category, next, key);
      },
    ),
  };
  render(<SettingsPage client={client} projectId="p-1" />);
  await screen.findByRole("checkbox", { name: /^花钱 / });
  fireEvent.click(box("花钱"));
  fireEvent.click(box("对外发布"));
  fireEvent.click(save());
  expect((await screen.findByRole("alert")).textContent).toContain(
    "未能撤销“对外发布”授权：服务暂时不可用",
  );
  expect(screen.queryByText("授权已保存")).toBeNull();
  await waitFor(() =>
    expect(
      screen.getByRole("checkbox", { name: "花钱 由 PM 代拍" }),
    ).toBeTruthy(),
  );
  expect(
    screen.getByRole("checkbox", { name: "对外发布 改为由人拍板" }),
  ).toBeTruthy();
  expect(s.state.decision_delegation).toEqual({
    publish: true,
    spending: true,
  });
  // Saving again sends only the line still unsaved.
  await waitFor(() => expect(save().getAttribute("aria-disabled")).toBeNull());
  client.setDelegation.mockClear();
  fireEvent.click(save());
  await waitFor(() => expect(client.setDelegation).toHaveBeenCalledOnce());
  expect(client.setDelegation.mock.calls[0]?.slice(0, 3)).toEqual([
    "p-1",
    "publish",
    false,
  ]);
});

/** App on p-1 authorization with 花钱 ticked and not saved. */
async function unsaved() {
  const s = server();
  const client = {
    ...s.client,
    projects: async () => [project, { ...project, id: "p-2", name: "其它" }],
  };
  render(<App client={client} />);
  fireEvent.click(await screen.findByRole("checkbox", { name: /^花钱 / }));
  expect(checked(box("花钱"))).toBe("true");
  return s;
}
const dialog = () =>
  screen.findByRole("dialog", { name: "放弃未保存的授权修改？" });

test("C-1035 leaving with unsaved ticks asks: another panel, keep editing", async () => {
  await unsaved();
  fireEvent.click(settingsTab("机器"));
  const ask = await dialog();
  expect(window.location.hash).toBe("#/p/p-1/settings");
  fireEvent.click(within(ask).getByRole("button", { name: "继续编辑" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(settingsTab("授权").getAttribute("aria-current")).toBe("page");
  expect(checked(box("花钱"))).toBe("true");
  // Closing or reloading the tab asks through the browser.
  const unload = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(unload);
  expect(unload.defaultPrevented).toBe(true);
});

test("C-1035 leaving with unsaved ticks asks: a link, then discarding leaves and forgets them", async () => {
  const s = await unsaved();
  fireEvent.click(screen.getByRole("link", { name: "帮助", exact: true }));
  const ask = await dialog();
  fireEvent.click(within(ask).getByRole("button", { name: "放弃修改" }));
  await waitFor(() => expect(window.location.hash).toBe("#/p/p-1/help"));
  const unload = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(unload);
  expect(unload.defaultPrevented).toBe(false);
  fireEvent.click(screen.getByRole("link", { name: "设置", exact: true }));
  expect(
    await screen.findByRole("checkbox", { name: "花钱 由人拍板" }),
  ).toBeTruthy();
  expect(s.calls).toEqual([]);
});

test("C-1035 leaving with unsaved ticks asks: browser back and the project switcher", async () => {
  history.replaceState(null, "", "#/p/p-1/cards");
  history.pushState(null, "", "#/p/p-1/settings");
  await unsaved();
  history.back();
  fireEvent.click(
    within(await dialog()).getByRole("button", { name: "继续编辑" }),
  );
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(window.location.hash).toBe("#/p/p-1/settings");
  expect(checked(box("花钱"))).toBe("true");
  changeControl(screen.getByRole("combobox", { name: "项目" }), {
    target: { value: "p-2" },
  });
  const ask = await dialog();
  expect(window.location.hash).toBe("#/p/p-1/settings");
  fireEvent.click(within(ask).getByRole("button", { name: "放弃修改" }));
  await waitFor(() => expect(window.location.hash).toMatch(/^#\/p\/p-2\//u));
});

test("C-1035 nothing unsaved, or a save in flight: leaving does not ask", async () => {
  const s = server();
  const held = Promise.withResolvers<void>();
  const client = {
    ...s.client,
    setDelegation: vi.fn(() => held.promise),
  };
  render(<App client={client} />);
  await screen.findByRole("checkbox", { name: /^花钱 / });
  fireEvent.click(settingsTab("机器"));
  await waitFor(() =>
    expect(window.location.hash).toBe("#/p/p-1/settings?tab=machines"),
  );
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(settingsTab("授权"));
  fireEvent.click(await screen.findByRole("checkbox", { name: /^花钱 / }));
  fireEvent.click(save());
  expect(client.setDelegation).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole("link", { name: "帮助", exact: true }));
  await waitFor(() => expect(window.location.hash).toBe("#/p/p-1/help"));
  expect(screen.queryByRole("dialog")).toBeNull();
  await act(async () => held.resolve());
});
