// @vitest-environment jsdom
/**
 * C-1105: the project switcher and the tab title show each project's emoji,
 * and the project owner changes it in a picker beside the switcher — saved at
 * once, disabled while saving, the old icon kept on failure. Others never see
 * the picker; the server decides every request (C-1104).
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
import { App } from "./App.js";
import {
  ApiError,
  type CardiganClient,
  type CurrentMemberView,
  type ProjectSummary,
} from "./api.js";
import { changeControl } from "./testing/controls.js";
import { fakeClient } from "./testing/fixtures.js";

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
  document.title = "Cardigan";
});

const NOW = "2026-01-01T00:00:00.000Z";
const projects: ProjectSummary[] = [
  {
    id: "p-1",
    name: "kestrel",
    code: "KES",
    created_at: NOW,
    icon: "🦊",
    icon_is_default: true,
  },
  {
    id: "p-2",
    name: "sparrow",
    code: null,
    created_at: NOW,
    icon: "🎮",
    icon_is_default: false,
  },
];
const owner: CurrentMemberView = {
  member: null,
  role: "owner",
  projects: null,
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

/** `me: null` is a session whose member read has not arrived. */
function setup(
  overrides: Partial<CardiganClient> = {},
  me: CurrentMemberView | null = owner,
) {
  window.location.hash = "#/p/p-1/cards";
  // The server's list after the saves so far (the picker rereads it).
  let stored = projects;
  const client = fakeClient({
    projects: async () => stored,
    ...(me === null ? {} : { me: async () => me }),
    ...overrides,
  });
  const write = overrides.setProjectIcon;
  if (write)
    client.setProjectIcon = async (...args) => {
      const updated = await write(...args);
      stored = stored.map((p) => (p.id === updated.id ? updated : p));
      return updated;
    };
  render(<App client={client} />);
  return client;
}

const switcher = () => screen.findByRole("combobox", { name: "项目" });
const openPicker = async () => {
  fireEvent.click(await screen.findByRole("button", { name: "更改项目图标" }));
  return screen.findByRole("dialog", { name: "更改项目图标" });
};

test("the switcher and its options show each project's emoji before the name", async () => {
  setup();
  const trigger = await switcher();
  await waitFor(() =>
    expect(trigger.textContent).toContain("🦊 kestrel（KES）"),
  );
  changeControl(trigger, { target: { value: "p-2" } });
  await waitFor(() => expect(window.location.hash).toBe("#/p/p-2/cards"));
  await waitFor(() => expect(trigger.textContent).toContain("🎮 sparrow"));
});

test("the tab title follows the open project", async () => {
  setup();
  await waitFor(() => expect(document.title).toBe("🦊 kestrel · Cardigan"));
  changeControl(await switcher(), { target: { value: "p-2" } });
  await waitFor(() => expect(document.title).toBe("🎮 sparrow · Cardigan"));
});

test("choosing a common emoji saves it at once, disabled meanwhile, and updates the switcher and title", async () => {
  const save = deferred<ProjectSummary>();
  const setProjectIcon = vi.fn(() => save.promise);
  setup({ setProjectIcon });
  const picker = await openPicker();
  const rocket = within(picker).getByRole("button", { name: "🚀" });
  rocket.focus();
  fireEvent.click(rocket);
  expect(setProjectIcon).toHaveBeenCalledWith("p-1", "🚀");
  // Disabled while saving, focus staying on the pressed choice.
  const field = within(picker).getByLabelText("项目图标") as HTMLInputElement;
  expect(field.readOnly).toBe(true);
  for (const control of [
    field,
    rocket,
    within(picker).getByRole("button", { name: "🎯" }),
    within(picker).getByRole("button", { name: "恢复默认" }),
  ])
    expect(control.getAttribute("aria-disabled")).toBe("true");
  expect(document.activeElement).toBe(rocket);
  expect(within(picker).getByRole("status").textContent).toBe("正在保存图标…");
  // Another choice, Enter in the field or 恢复默认 sends nothing meanwhile.
  fireEvent.click(within(picker).getByRole("button", { name: "🎯" }));
  fireEvent.keyDown(field, { key: "Enter" });
  expect(setProjectIcon).toHaveBeenCalledTimes(1);
  save.resolve({ ...projects[0]!, icon: "🚀", icon_is_default: false });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect((await switcher()).textContent).toContain("🚀 kestrel");
  expect(document.title).toBe("🚀 kestrel · Cardigan");
});

test("a failed save keeps the old icon and shows the reason in the picker", async () => {
  const setProjectIcon = vi.fn(async () => {
    throw new ApiError(403, "owner_required", "只有项目所有者可以修改项目图标");
  });
  setup({ setProjectIcon });
  const picker = await openPicker();
  fireEvent.click(within(picker).getByRole("button", { name: "🚀" }));
  await waitFor(() =>
    expect(within(picker).getByRole("alert").textContent).toContain(
      "未能更改项目图标",
    ),
  );
  expect(within(picker).getByRole("alert").textContent).toContain(
    "只有项目所有者可以修改项目图标",
  );
  expect((await switcher()).textContent).toContain("🦊 kestrel");
  expect(document.title).toBe("🦊 kestrel · Cardigan");
  expect(
    within(picker)
      .getByRole("button", { name: "🚀" })
      .getAttribute("aria-disabled"),
  ).toBeNull();
  await waitFor(() =>
    expect(document.activeElement).toBe(
      within(picker).getByLabelText("项目图标"),
    ),
  );
});

test("the field takes one emoji on Enter and refuses anything else without a request", async () => {
  const setProjectIcon = vi.fn(async (_p: string, icon: string | null) => ({
    ...projects[0]!,
    icon: icon ?? "🦊",
    icon_is_default: icon === null,
  }));
  setup({ setProjectIcon });
  const picker = await openPicker();
  const field = within(picker).getByLabelText("项目图标") as HTMLInputElement;
  expect(field.value).toBe("🦊");
  fireEvent.change(field, { target: { value: "ab" } });
  fireEvent.keyDown(field, { key: "Enter" });
  expect(within(picker).getByRole("alert").textContent).toContain(
    "项目图标须为单个 emoji",
  );
  expect(field.getAttribute("aria-invalid")).toBe("true");
  expect(setProjectIcon).not.toHaveBeenCalled();
  fireEvent.change(field, { target: { value: " 🐧 " } });
  fireEvent.keyDown(field, { key: "Enter" });
  expect(setProjectIcon).toHaveBeenCalledWith("p-1", "🐧");
  await waitFor(() => expect(document.title).toBe("🐧 kestrel · Cardigan"));
});

test("恢复默认 clears a set icon and is unavailable while the icon is the default", async () => {
  const setProjectIcon = vi.fn(async () => ({
    ...projects[1]!,
    icon: "🐳",
    icon_is_default: true,
  }));
  setup({ setProjectIcon });
  let picker = await openPicker();
  expect(
    (
      within(picker).getByRole("button", {
        name: "恢复默认",
      }) as HTMLButtonElement
    ).disabled,
  ).toBe(true);
  fireEvent.keyDown(within(picker).getByLabelText("项目图标"), {
    key: "Escape",
  });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  changeControl(await switcher(), { target: { value: "p-2" } });
  await waitFor(() => expect(document.title).toBe("🎮 sparrow · Cardigan"));
  picker = await openPicker();
  fireEvent.click(within(picker).getByRole("button", { name: "恢复默认" }));
  expect(setProjectIcon).toHaveBeenCalledWith("p-2", null);
  await waitFor(() => expect(document.title).toBe("🐳 sparrow · Cardigan"));
});

test("Escape closes the picker without saving what was typed", async () => {
  const setProjectIcon = vi.fn();
  setup({ setProjectIcon });
  const picker = await openPicker();
  const field = within(picker).getByLabelText("项目图标");
  fireEvent.change(field, { target: { value: "🐧" } });
  fireEvent.keyDown(field, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(setProjectIcon).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(
    screen.getByRole("button", { name: "更改项目图标" }),
  );
});

test("closing while saving keeps the save; a later failure shows once in the page feedback", async () => {
  const first = deferred<ProjectSummary>();
  const second = deferred<ProjectSummary>();
  const setProjectIcon = vi
    .fn()
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(second.promise);
  setup({ setProjectIcon });
  let picker = await openPicker();
  fireEvent.click(within(picker).getByRole("button", { name: "🚀" }));
  fireEvent.keyDown(within(picker).getByRole("button", { name: "🚀" }), {
    key: "Escape",
  });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  first.resolve({ ...projects[0]!, icon: "🚀", icon_is_default: false });
  await waitFor(() => expect(document.title).toBe("🚀 kestrel · Cardigan"));

  picker = await openPicker();
  fireEvent.click(within(picker).getByRole("button", { name: "🎯" }));
  fireEvent.keyDown(within(picker).getByRole("button", { name: "🎯" }), {
    key: "Escape",
  });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  second.reject(new ApiError(500, "internal", "服务暂时不可用"));
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("未能更改“kestrel”的项目图标");
  expect(document.title).toBe("🚀 kestrel · Cardigan");
  fireEvent.click(within(alert).getByRole("button", { name: "关闭" }));
  await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
});

test("members, observers and a session not yet known see no picker", async () => {
  setup(
    { setProjectIcon: vi.fn() },
    { member: null, role: "member", projects: [{ id: "p-1", role: "member" }] },
  );
  await waitFor(async () =>
    expect((await switcher()).textContent).toContain("🦊 kestrel"),
  );
  // Give /api/me time to arrive.
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(screen.queryByRole("button", { name: "更改项目图标" })).toBeNull();
  cleanup();
  setup({ setProjectIcon: vi.fn() }, null);
  await waitFor(async () =>
    expect((await switcher()).textContent).toContain("🦊 kestrel"),
  );
  expect(screen.queryByRole("button", { name: "更改项目图标" })).toBeNull();
});

test("an older server without icons keeps the plain names and no picker", async () => {
  setup({
    setProjectIcon: vi.fn(),
    projects: async () => [{ id: "p-1", name: "kestrel", created_at: NOW }],
  });
  const trigger = await switcher();
  await waitFor(() => expect(trigger.textContent).toContain("kestrel"));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(trigger.textContent).not.toContain("🦊");
  expect(document.title).toBe("kestrel · Cardigan");
  expect(screen.queryByRole("button", { name: "更改项目图标" })).toBeNull();
});
