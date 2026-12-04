// @vitest-environment jsdom

import {
  memoryLoadItems,
  memoryWorkContext,
  selectMatchedMemory,
  selectPinnedMemory,
} from "@cardigan/domain";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  type FakeMemory,
  fakeMemory,
  seedAsset,
} from "../testing/memory-fixture.js";
import { MemoryPage } from "./MemoryPage.js";
import { memoryPreview } from "./MemoryPreview.js";

const agent = {
  kind: "agent",
  assignment_id: "A-7",
  role_id: "coder",
} as const;
const sources = [{ kind: "card_entry", ref: "C-21#12" }];

function seed(): FakeMemory {
  const memory = fakeMemory({ now: "2026-01-01T00:00:00.000Z" });
  memory.edit({
    key: "art/palette",
    kind: "rule",
    title: "色板",
    summary: "按色值验收",
    body: "主色 #4a7",
    load: "on_match",
    applies_to: { capabilities: ["art"], tags: ["ui"] },
    sources,
  });
  memory.edit({
    key: "art/cliff",
    kind: "reference",
    title: "崖壁",
    summary: "只取断面",
    body: "排除水面",
    load: "pinned",
    applies_to: { roles: ["design_director"] },
    sources,
    review_after: "2025-12-01",
  });
  memory.edit({
    key: "release/version",
    kind: "rule",
    owner_confirm: true,
    title: "版本号",
    summary: "0.4.x 最后发过的号 +1",
    body: "versionCode YYYYMMDDNN",
    load: "on_match",
    applies_to: { capabilities: ["release"] },
    sources: [{ kind: "decision", ref: "Q-154" }],
  });
  // C-882: used recently, so only tests that age an entry see 长期未用.
  for (const key of ["art/palette", "art/cliff", "release/version"])
    memory.use(key, {
      gets: 1,
      injections: 1,
      last_get_at: new Date().toISOString(),
      last_injected_at: null,
    });
  memory.calls.length = 0;
  return memory;
}

beforeEach(() => {
  window.location.hash = "#/p/p-1/memory";
  // Radix Checkbox measures itself; jsdom has no ResizeObserver.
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
  window.location.hash = "";
});

const rowOf = async (key: string) => {
  const row = (await screen.findByRole("button", { name: key })).closest("tr");
  if (!row) throw new Error(`row ${key}`);
  return row;
};

test("C-885 总览: entries grouped by key prefix with kind, load, applies, version and status", async () => {
  render(<MemoryPage projectId="p-1" client={seed()} />);
  const table = await screen.findByRole("region", { name: "记忆条目" });
  expect(within(table).getByRole("rowgroup", { name: "art/" })).toBeTruthy();
  expect(
    within(table).getByRole("rowgroup", { name: "release/" }),
  ).toBeTruthy();
  const palette = await rowOf("art/palette");
  expect(palette.textContent).toContain("色板");
  expect(palette.textContent).toContain("规则");
  expect(palette.textContent).toContain("派工命中");
  expect(palette.textContent).toContain("能力 art；标签 ui");
  expect(palette.textContent).toContain("r1");
  expect(palette.textContent).toContain("生效");
  expect((await rowOf("art/cliff")).textContent).toContain(
    "角色 design_director",
  );
  expect(screen.getByRole("heading", { name: "记忆" })).toBeTruthy();
});

test("C-885 总览: filters by kind, status, role and capability; search; empty states", async () => {
  const memory = seed();
  window.location.hash = "#/p/p-1/memory?kind=reference";
  const view = render(<MemoryPage projectId="p-1" client={memory} />);
  await rowOf("art/cliff");
  expect(screen.queryByRole("button", { name: "art/palette" })).toBeNull();

  // role: entries for every role (empty roles) and for that role.
  view.unmount();
  window.location.hash = "#/p/p-1/memory?role=coder";
  render(<MemoryPage projectId="p-1" client={memory} />);
  await rowOf("art/palette");
  expect(screen.queryByRole("button", { name: "art/cliff" })).toBeNull();
  cleanup();

  window.location.hash = "#/p/p-1/memory?capability=release";
  render(<MemoryPage projectId="p-1" client={memory} />);
  await rowOf("release/version");
  expect(screen.queryByRole("button", { name: "art/palette" })).toBeNull();
  cleanup();

  window.location.hash = "#/p/p-1/memory?q=versionCode";
  render(<MemoryPage projectId="p-1" client={memory} />);
  await rowOf("release/version");
  expect(screen.queryByRole("button", { name: "art/cliff" })).toBeNull();
  cleanup();

  window.location.hash = "#/p/p-1/memory?status=retired";
  render(<MemoryPage projectId="p-1" client={memory} />);
  expect(await screen.findByText("没有匹配的记忆")).toBeTruthy();
  cleanup();

  window.location.hash = "#/p/p-1/memory";
  render(<MemoryPage projectId="p-1" client={fakeMemory()} />);
  expect(await screen.findByText("没有记忆")).toBeTruthy();
});

test("C-885 预览: a role's launch, work item hits and index-only entries, as C-881 selects them", async () => {
  const memory = seed();
  // No role chosen: the first role (开发) is shown; nothing pinned for it.
  window.location.hash = "#/p/p-1/memory?view=preview";
  const view = render(<MemoryPage projectId="p-1" client={memory} />);
  const table = await screen.findByRole("region", { name: "角色预览" });
  expect(screen.getByRole("combobox", { name: "角色：开发" })).toBeTruthy();
  expect(
    within(table).queryByRole("rowgroup", { name: "启动常驻" }),
  ).toBeNull();
  expect(
    within(within(table).getByRole("rowgroup", { name: "仅索引" }))
      .getAllByRole("row")
      .map((row) => row.querySelector("button")?.textContent),
  ).toEqual(["art/cliff", "art/palette", "release/version"]);
  expect(screen.getByText("0 / 1500 字，0 / 10 条")).toBeTruthy();
  view.unmount();

  // design_director with capability art: art/cliff at launch, art/palette
  // pushed with the work item, release/version only in the index.
  window.location.hash =
    "#/p/p-1/memory?view=preview&role=design_director&capability=art";
  render(<MemoryPage projectId="p-1" client={memory} />);
  const preview = await screen.findByRole("region", { name: "角色预览" });
  const cliff = within(
    within(preview).getByRole("rowgroup", { name: "启动常驻" }),
  )
    .getByRole("button", { name: "art/cliff" })
    .closest("tr");
  expect(cliff?.textContent).toContain('- art/cliff r1："只取断面"');
  expect(cliff?.textContent).toContain("注入");
  expect(
    within(within(preview).getByRole("rowgroup", { name: "派工命中" }))
      .getByRole("button", { name: "art/palette" })
      .closest("tr")?.textContent,
  ).toContain("按色值验收");
  expect(
    within(within(preview).getByRole("rowgroup", { name: "仅索引" })).getByRole(
      "button",
      { name: "release/version" },
    ),
  ).toBeTruthy();
  const line = '- art/cliff r1："只取断面"';
  expect(
    screen.getByText(`${[...line].length} / 1500 字，1 / 10 条`),
  ).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(memory.calls).toEqual([]);
});

test("C-885 预览: over the launch budget is marked, and matches C-881's selection exactly", async () => {
  const memory = seed();
  const long = (n: number) => `${n}`.padEnd(290, "规");
  for (const n of [1, 2, 3, 4, 5, 6])
    memory.edit({
      key: `style/s${n}`,
      kind: "rule",
      title: `风格 ${n}`,
      summary: long(n),
      body: "正文",
      load: "pinned",
      applies_to: {},
      sources,
    });
  memory.edit({
    key: "style/tagged",
    kind: "reference",
    title: "界面标签",
    summary: "带 ui 标签的工作项",
    body: "正文",
    load: "on_match",
    applies_to: { tags: ["ui"] },
    sources,
  });
  window.location.hash = "#/p/p-1/memory?view=preview&role=coder&tag=ui";
  render(<MemoryPage projectId="p-1" client={memory} />);
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("超出启动预算");
  expect(alert.textContent).toContain("6 条，截掉 2 条");
  const preview = screen.getByRole("region", { name: "角色预览" });
  const launch = within(preview).getByRole("rowgroup", { name: "启动常驻" });
  const states = within(launch)
    .getAllByRole("row")
    .map((row) => [
      row.querySelector("button")?.textContent,
      row.querySelector("[data-record=aside]")?.textContent,
    ]);
  expect(states).toEqual([
    ["style/s1", "注入"],
    ["style/s2", "注入"],
    ["style/s3", "注入"],
    ["style/s4", "注入"],
    ["style/s5", "超出预算"],
    ["style/s6", "超出预算"],
  ]);
  expect(
    within(within(preview).getByRole("rowgroup", { name: "派工命中" }))
      .getAllByRole("row")
      .map((row) => row.querySelector("button")?.textContent),
  ).toEqual(["art/palette", "style/tagged"]);

  // Same lists, budgets and counts as the selection the host runs.
  const { entries } = await memory.list();
  const items = memoryLoadItems(entries);
  const pinned = selectPinnedMemory(items, "coder");
  const matched = selectMatchedMemory(
    items,
    memoryWorkContext("coder", undefined, {
      requirements: { capabilities: [], tags: ["ui"] },
    }),
  );
  const result = memoryPreview(entries, "coder", "", "ui");
  expect(result.pinned).toEqual(pinned);
  expect(result.matched).toEqual(matched);
  expect(
    result.rows
      .filter((r) => r.group === "pinned" && !r.cut)
      .map((r) => r.text),
  ).toEqual(pinned.selected.map((s) => s.line));
  expect(
    result.rows.filter((r) => r.group === "matched").map((r) => r.text),
  ).toEqual(matched.selected.map((s) => s.summary));
  expect(screen.getByText(`${pinned.chars} / 1500 字，4 / 10 条`)).toBeTruthy();
});

test("C-885 编辑: one save is one new version with base_revision, only changed fields and its sources", async () => {
  const memory = seed();
  const save = memory.save;
  const sent: unknown[] = [];
  memory.save = (key, input) => {
    sent.push(input);
    return save(key, input);
  };
  render(<MemoryPage projectId="p-1" client={memory} />);
  fireEvent.click(await screen.findByRole("button", { name: "art/palette" }));
  const drawer = await screen.findByRole("dialog", { name: /art\/palette/u });
  expect(window.location.hash).toContain("entry=art%2Fpalette");
  fireEvent.click(await within(drawer).findByRole("button", { name: "编辑" }));
  fireEvent.change(within(drawer).getByLabelText("摘要"), {
    target: { value: "按色值验收，偏差 ≤2" },
  });
  fireEvent.change(within(drawer).getByLabelText("修改原因"), {
    target: { value: "所有者补充" },
  });
  fireEvent.click(within(drawer).getByRole("button", { name: "保存为新版本" }));
  expect(await within(drawer).findByText("已保存为 r2")).toBeTruthy();
  expect(sent).toEqual([
    {
      summary: "按色值验收，偏差 ≤2",
      sources,
      reason: "所有者补充",
      base_revision: 1,
    },
  ]);
  // The detail reloads after the save message; wait for the new history.
  const history = await within(drawer).findByRole("region", {
    name: "版本历史",
  });
  expect(await within(history).findByText("r2（当前）")).toBeTruthy();
  expect(within(history).getByText("已取代")).toBeTruthy();
  // The list behind the drawer shows the new version once it reloads.
  await waitFor(() =>
    expect(
      screen
        .getByRole("button", { name: "art/palette", hidden: true })
        .closest("tr")?.textContent,
    ).toContain("r2"),
  );
});

test("C-885 冲突: someone else saved first; the draft stays, the change is shown and can be saved on the latest", async () => {
  const memory = seed();
  render(<MemoryPage projectId="p-1" client={memory} />);
  fireEvent.click(await screen.findByRole("button", { name: "art/palette" }));
  const drawer = await screen.findByRole("dialog", { name: /art\/palette/u });
  fireEvent.click(await within(drawer).findByRole("button", { name: "编辑" }));
  fireEvent.change(within(drawer).getByLabelText("标题"), {
    target: { value: "整体色板" },
  });
  // Another tab edits the body meanwhile.
  memory.edit({ key: "art/palette", body: "主色 #4a7\n辅色 #eee", sources });
  fireEvent.click(within(drawer).getByRole("button", { name: "保存为新版本" }));
  expect(await within(drawer).findByText(/已被别人改到 r2/u)).toBeTruthy();
  expect(
    await within(drawer).findByRole("heading", {
      name: "r1 之后已有新版本 r2",
    }),
  ).toBeTruthy();
  expect(within(drawer).getByText("+ 辅色 #eee")).toBeTruthy();
  expect(
    (within(drawer).getByLabelText("标题") as HTMLInputElement).value,
  ).toBe("整体色板");
  fireEvent.click(
    within(drawer).getByRole("button", { name: "在 r2 上保存我的修改" }),
  );
  expect(await within(drawer).findByText("已保存为 r3")).toBeTruthy();
  const detail = await memory.detail("art/palette");
  expect(detail.current).toMatchObject({
    number: 3,
    title: "整体色板",
    body: "主色 #4a7\n辅色 #eee",
  });
  expect(memory.calls).toEqual([
    "save art/palette base=1",
    "save art/palette base=2",
  ]);
});

test("C-885 离开: closing the drawer with unsaved edits asks first", async () => {
  render(<MemoryPage projectId="p-1" client={seed()} />);
  fireEvent.click(await screen.findByRole("button", { name: "art/palette" }));
  const drawer = await screen.findByRole("dialog", { name: /art\/palette/u });
  fireEvent.click(await within(drawer).findByRole("button", { name: "编辑" }));
  fireEvent.change(within(drawer).getByLabelText("标题"), {
    target: { value: "改过" },
  });
  fireEvent.keyDown(drawer, { key: "Escape" });
  const ask = await screen.findByRole("dialog", {
    name: "放弃未保存的修改？",
  });
  fireEvent.click(within(ask).getByRole("button", { name: "继续编辑" }));
  expect(
    (within(drawer).getByLabelText("标题") as HTMLInputElement).value,
  ).toBe("改过");
  fireEvent.click(within(drawer).getByRole("button", { name: "取消" }));
  fireEvent.click(
    within(
      await screen.findByRole("dialog", { name: "放弃未保存的修改？" }),
    ).getByRole("button", { name: "放弃修改" }),
  );
  expect(
    await within(drawer).findByRole("button", { name: "编辑" }),
  ).toBeTruthy();
});

test("C-885 离开: browser back or another entry in the address keeps the draft until discarded", async () => {
  render(<MemoryPage projectId="p-1" client={seed()} />);
  fireEvent.click(await screen.findByRole("button", { name: "art/palette" }));
  const drawer = await screen.findByRole("dialog", { name: /art\/palette/u });
  const opened = window.location.hash;
  expect(opened).toContain("entry=art");
  fireEvent.click(await within(drawer).findByRole("button", { name: "编辑" }));
  fireEvent.change(within(drawer).getByLabelText("标题"), {
    target: { value: "色板（未保存的草稿）" },
  });

  // Back: the address returns to the entry, the draft stays, we ask.
  window.history.back();
  const ask = await screen.findByRole("dialog", {
    name: "放弃未保存的修改？",
  });
  expect(window.location.hash).toBe(opened);
  fireEvent.click(within(ask).getByRole("button", { name: "继续编辑" }));
  expect(
    (within(drawer).getByLabelText("标题") as HTMLInputElement).value,
  ).toBe("色板（未保存的草稿）");

  // Another view of the same entry keeps the draft without asking.
  window.location.hash = `${opened}&view=preview`;
  await waitFor(() =>
    expect(
      screen.getByRole("region", { name: "角色预览", hidden: true }),
    ).toBeTruthy(),
  );
  expect(
    screen.queryByRole("dialog", { name: "放弃未保存的修改？" }),
  ).toBeNull();
  const kept = window.location.hash;

  // A typed hash naming another entry asks too; discarding opens it.
  window.location.hash = "#/p/p-1/memory?entry=art%2Fcliff";
  const again = await screen.findByRole("dialog", {
    name: "放弃未保存的修改？",
  });
  expect(window.location.hash).toBe(kept);
  expect(
    (within(drawer).getByLabelText("标题") as HTMLInputElement).value,
  ).toBe("色板（未保存的草稿）");
  fireEvent.click(within(again).getByRole("button", { name: "放弃修改" }));
  expect(
    await screen.findByRole("dialog", { name: /art\/cliff/u }),
  ).toBeTruthy();
  expect(window.location.hash).toContain("entry=art");
  expect(window.location.hash).toContain("cliff");

  // Without a draft, back simply leaves.
  window.history.back();
  await waitFor(() =>
    expect(screen.queryByRole("dialog", { name: /art\/cliff/u })).toBeNull(),
  );
  expect(
    screen.queryByRole("dialog", { name: "放弃未保存的修改？" }),
  ).toBeNull();
});

test("C-885 作废、恢复、回退、需所有者确认: each button writes at once and adds versions", async () => {
  const memory = seed();
  memory.edit({ key: "art/palette", summary: "第二版", sources });
  memory.calls.length = 0;
  render(<MemoryPage projectId="p-1" client={memory} />);
  fireEvent.click(await screen.findByRole("button", { name: "art/palette" }));
  const drawer = await screen.findByRole("dialog", { name: /art\/palette/u });
  fireEvent.click(
    await within(drawer).findByRole("button", { name: "回退到 r1" }),
  );
  expect(
    await within(drawer).findByText("已回退到 r1 的内容，生成了新版本"),
  ).toBeTruthy();
  expect((await memory.detail("art/palette")).current).toMatchObject({
    number: 3,
    summary: "按色值验收",
  });

  fireEvent.click(within(drawer).getByRole("switch", { name: "需所有者确认" }));
  await waitFor(() =>
    expect(memory.calls).toContain("owner-confirm art/palette true"),
  );

  fireEvent.click(within(drawer).getByRole("button", { name: "作废" }));
  const confirm = await screen.findByRole("dialog", {
    name: "作废 art/palette？",
  });
  fireEvent.change(within(confirm).getByLabelText("作废原因"), {
    target: { value: "并入 art/overall" },
  });
  fireEvent.click(within(confirm).getByRole("button", { name: "作废" }));
  expect(await within(drawer).findByText("已作废")).toBeTruthy();
  expect((await memory.detail("art/palette")).entry).toMatchObject({
    status: "retired",
    retired_reason: "并入 art/overall",
  });
  fireEvent.click(await within(drawer).findByRole("button", { name: "恢复" }));
  expect(await within(drawer).findByText("已恢复")).toBeTruthy();
  expect(memory.calls).toEqual([
    "rollback art/palette MR-1",
    "owner-confirm art/palette true",
    "retire art/palette",
    "restore art/palette",
  ]);
});

test("C-885 版本对比: any two versions compare field by field", async () => {
  const memory = seed();
  memory.edit({ key: "art/palette", title: "整体色板", sources });
  memory.edit({ key: "art/palette", body: "主色 #4a8", sources });
  render(<MemoryPage projectId="p-1" client={memory} />);
  fireEvent.click(await screen.findByRole("button", { name: "art/palette" }));
  const drawer = await screen.findByRole("dialog", { name: /art\/palette/u });
  const compare = await within(drawer).findByRole("region", {
    name: "版本对比",
  });
  // Defaults: the previous version against the current one.
  expect(within(compare).getByText("- 主色 #4a7")).toBeTruthy();
  expect(within(compare).getByText("+ 主色 #4a8")).toBeTruthy();
  expect(within(compare).queryByText("色板")).toBeNull();
});

test("C-885 新建: creates the entry with base_revision null and opens it", async () => {
  const memory = seed();
  render(<MemoryPage projectId="p-1" client={memory} />);
  fireEvent.click(await screen.findByRole("button", { name: "新建记忆" }));
  const drawer = await screen.findByRole("dialog", { name: "新建记忆" });
  fireEvent.change(within(drawer).getByLabelText("键"), {
    target: { value: "release/naming" },
  });
  fireEvent.change(within(drawer).getByLabelText("标题"), {
    target: { value: "产物命名" },
  });
  fireEvent.change(within(drawer).getByLabelText("摘要"), {
    target: { value: "<version>-<sha12>/app.apk" },
  });
  fireEvent.click(within(drawer).getByRole("button", { name: "创建" }));
  expect(
    await screen.findByRole("dialog", { name: /release\/naming/u }),
  ).toBeTruthy();
  expect(memory.calls).toEqual(["save release/naming base=null"]);
  expect(window.location.hash).toContain("entry=release%2Fnaming");
  expect((await memory.detail("release/naming")).current).toMatchObject({
    number: 1,
    status: "confirmed",
    author: { kind: "human" },
  });
});

test("C-885 换图: uploads join the draft and become part of the one saved version", async () => {
  const memory = seed();
  const old = await seedAsset(memory, "art/palette", "old.png");
  memory.edit({
    key: "art/palette",
    assets: [{ asset_id: old, caption: "旧色板", polarity: "negative" }],
    sources,
  });
  memory.calls.length = 0;
  render(<MemoryPage projectId="p-1" client={memory} />);
  fireEvent.click(await screen.findByRole("button", { name: "art/palette" }));
  const drawer = await screen.findByRole("dialog", { name: /art\/palette/u });
  fireEvent.click(await within(drawer).findByRole("button", { name: "编辑" }));
  const file = new File([new Uint8Array([137, 80, 78, 71])], "new.png", {
    type: "image/png",
  });
  const inputs = drawer.querySelectorAll<HTMLInputElement>("input[type=file]");
  // The first file input belongs to the existing image's 替换.
  fireEvent.change(inputs[0] as HTMLInputElement, {
    target: { files: [file] },
  });
  await waitFor(() =>
    expect(memory.calls).toEqual(["upload art/palette new.png"]),
  );
  // Nothing changed on the entry until 保存.
  expect((await memory.detail("art/palette")).current?.assets).toEqual([
    { asset_id: old, caption: "旧色板", polarity: "negative" },
  ]);
  fireEvent.click(within(drawer).getByRole("button", { name: "保存为新版本" }));
  expect(await within(drawer).findByText("已保存为 r3")).toBeTruthy();
  const detail = await memory.detail("art/palette");
  expect(detail.current?.assets).toEqual([
    { asset_id: "MA-2", caption: "旧色板", polarity: "negative" },
  ]);
  // The old version keeps the old image.
  expect(detail.revisions.find((r) => r.number === 2)?.assets).toEqual([
    { asset_id: old, caption: "旧色板", polarity: "negative" },
  ]);
});

test("C-885 待处理: proposals for PM and the owner, due reviews and stale proposals; confirm takes effect", async () => {
  const memory = seed();
  memory.propose(agent, {
    key: "art/palette",
    summary: "Agent：主色改 #4a8",
    sources,
    reason: "C-21 验收",
  });
  memory.propose(agent, {
    key: "art/cliff",
    summary: "将被别人覆盖",
    sources,
    reason: "r",
  });
  memory.edit({ key: "art/cliff", body: "排除水面和沙滩", sources });
  window.location.hash = "#/p/p-1/memory?view=pending";
  render(<MemoryPage projectId="p-1" client={memory} />);
  const pending = await screen.findByRole("region", { name: "待确认提议" });
  const row = within(pending).getByRole("article", {
    name: "提议 art/palette r2",
  });
  expect(row.textContent).toContain("A-7（coder）");
  expect(
    screen.getByRole("region", { name: "到期复核" }).textContent,
  ).toContain("art/cliff");
  expect(
    screen.getByRole("region", { name: "已过期提议" }).textContent,
  ).toContain("art/cliff r2");
  expect(
    screen.getByRole("link", { name: "待处理 2" }).getAttribute("href"),
  ).toBe("#/p/p-1/memory?view=pending");
  fireEvent.click(
    within(row).getByRole("button", { name: "处理 art/palette r2" }),
  );
  expect(within(row).getByText("Agent：主色改 #4a8")).toBeTruthy();
  fireEvent.click(within(row).getByRole("button", { name: "确认" }));
  await waitFor(() =>
    expect(screen.queryByRole("region", { name: "待确认提议" })).toBeNull(),
  );
  expect((await memory.detail("art/palette")).current).toMatchObject({
    number: 2,
    summary: "Agent：主色改 #4a8",
    decided_by: { kind: "human" },
  });
  expect(memory.calls).toEqual(["confirm MR-4"]);
});

test("C-882 使用: the overview shows reads and injections; the drawer adds the last use", async () => {
  const memory = seed();
  memory.use("art/palette", {
    gets: 3,
    injections: 12,
    last_get_at: "2026-01-02T00:00:00.000Z",
    last_injected_at: "2026-01-05T00:00:00.000Z",
  });
  render(<MemoryPage projectId="p-1" client={memory} />);
  expect((await rowOf("art/palette")).textContent).toContain(
    "读取 3 · 注入 12",
  );
  fireEvent.click(await screen.findByRole("button", { name: "art/palette" }));
  const drawer = await screen.findByRole("dialog", { name: /art\/palette/u });
  await within(drawer).findByText("读取 3 · 注入 12");
  const last = within(drawer).getByText("最近使用").closest("div");
  expect(last?.querySelector("time")?.getAttribute("datetime")).toBe(
    "2026-01-05T00:00:00.000Z",
  );
});

test("C-882 待处理: entries nobody used for long are listed once, apart from due reviews", async () => {
  const memory = seed();
  memory.use("art/palette", {
    gets: 2,
    injections: 0,
    last_get_at: "2025-01-01T00:00:00.000Z",
    last_injected_at: null,
  });
  // Due for review and unused: listed under 到期复核 only.
  memory.use("art/cliff", {
    gets: 0,
    injections: 0,
    last_get_at: null,
    last_injected_at: null,
  });
  window.location.hash = "#/p/p-1/memory?view=pending";
  render(<MemoryPage projectId="p-1" client={memory} />);
  const unused = await screen.findByRole("region", { name: "长期未用" });
  const row = within(unused).getByRole("article", {
    name: "长期未用 art/palette",
  });
  expect(row.textContent).toContain("读取 2 · 注入 0");
  expect(within(unused).queryByText("art/cliff")).toBeNull();
  expect(
    screen.getByRole("region", { name: "到期复核" }).textContent,
  ).toContain("art/cliff");
  expect(screen.getByRole("link", { name: "待处理 2" })).toBeTruthy();
  fireEvent.click(
    within(row).getByRole("button", { name: "查看 art/palette" }),
  );
  expect(
    await screen.findByRole("dialog", { name: /art\/palette/u }),
  ).toBeTruthy();
});

test("C-884 待处理: an entry whose cited repository file changed is listed under 来源有变", async () => {
  const memory = seed();
  memory.drift("art/palette", [
    {
      source_ref: "repo:docs/design/README.md@c2f8e07d",
      path: "docs/design/README.md",
      commit: "c2f8e07d",
      reason: "changed",
      latest_commit: "1".repeat(40),
      commits: 2,
      baseline_branch: "main",
      baseline_sha: "a".repeat(40),
      detected_at: "2026-01-02T00:00:00.000Z",
    },
  ]);
  window.location.hash = "#/p/p-1/memory?view=pending";
  render(<MemoryPage projectId="p-1" client={memory} />);
  const drifted = await screen.findByRole("region", { name: "来源有变" });
  const row = within(drifted).getByRole("article", {
    name: "来源有变 art/palette",
  });
  expect(row.textContent).toContain(
    "docs/design/README.md 在 main 上有 2 个新提交（最新 111111111111，引用 @c2f8e07d）",
  );
  expect(row.querySelector("time")?.getAttribute("datetime")).toBe(
    "2026-01-02T00:00:00.000Z",
  );
  // art/cliff is due for review; art/palette is counted once.
  expect(screen.getByRole("link", { name: "待处理 2" })).toBeTruthy();
  fireEvent.click(
    within(row).getByRole("button", { name: "查看 art/palette" }),
  );
  const drawer = await screen.findByRole("dialog", { name: /art\/palette/u });
  const fact = (await within(drawer).findByText("来源有变")).closest("div");
  expect(fact?.textContent).toContain(
    "docs/design/README.md 在 main 上有 2 个新提交",
  );
});

test("C-884 待处理: rules of one key group that may contradict are listed as a pair", async () => {
  const memory = seed();
  memory.edit({
    key: "art/edge",
    kind: "rule",
    title: "地块边缘",
    summary: "地块边缘必须描边",
    body: "",
    sources,
  });
  memory.edit({
    key: "art/border",
    kind: "rule",
    title: "描边",
    summary: "地块边缘不要描边",
    body: "",
    sources,
  });
  // Another group: not compared.
  memory.edit({
    key: "ui/edge",
    kind: "rule",
    title: "界面边缘",
    summary: "地块边缘不要描边",
    body: "",
    sources,
  });
  for (const key of ["art/edge", "art/border", "ui/edge"])
    memory.use(key, {
      gets: 1,
      injections: 0,
      last_get_at: new Date().toISOString(),
      last_injected_at: null,
    });
  window.location.hash = "#/p/p-1/memory?view=pending";
  render(<MemoryPage projectId="p-1" client={memory} />);
  const region = await screen.findByRole("region", { name: "规则可能矛盾" });
  const rows = within(region).getAllByRole("article");
  expect(rows).toHaveLength(1);
  expect(rows[0]?.textContent).toContain(
    "规则可能矛盾：art/border r1 与 art/edge r1（“地块边缘不要描边” / “地块边缘必须描边”），请核对",
  );
  expect(screen.getByRole("link", { name: "待处理 2" })).toBeTruthy();
  fireEvent.click(
    within(rows[0] as HTMLElement).getByRole("button", {
      name: "查看 art/border",
    }),
  );
  expect(
    await screen.findByRole("dialog", { name: /art\/border/u }),
  ).toBeTruthy();
});

test("C-882 授权 PM 确认: an owner_confirm entry's group can be delegated from its drawer", async () => {
  const memory = seed();
  render(<MemoryPage projectId="p-1" client={memory} />);
  fireEvent.click(await screen.findByRole("button", { name: "art/palette" }));
  let drawer = await screen.findByRole("dialog", { name: /art\/palette/u });
  await within(drawer).findByText("读取 1 · 注入 1");
  expect(
    within(drawer).queryByRole("switch", { name: /授权 PM 确认/u }),
  ).toBeNull();
  fireEvent.keyDown(drawer, { key: "Escape" });
  await waitFor(() =>
    expect(screen.queryByRole("dialog", { name: /art\/palette/u })).toBeNull(),
  );

  fireEvent.click(
    await screen.findByRole("button", { name: "release/version" }),
  );
  drawer = await screen.findByRole("dialog", { name: /release\/version/u });
  const toggle = await within(drawer).findByRole("switch", {
    name: "授权 PM 确认 release/ 组",
  });
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  fireEvent.click(toggle);
  expect(
    await within(drawer).findByText("已授权 PM 确认 release/ 组"),
  ).toBeTruthy();
  await waitFor(() =>
    expect(
      within(drawer)
        .getByRole("switch", { name: "授权 PM 确认 release/ 组" })
        .getAttribute("aria-checked"),
    ).toBe("true"),
  );
  expect(memory.calls).toEqual(["delegation release true"]);
  // PM Office's edit of the group now takes effect without the owner.
  memory.edit(
    { key: "release/version", summary: "0.4.13", sources, reason: "已发" },
    { kind: "pm_office", assignment_id: "A-1", role_id: "pm" },
  );
  expect((await memory.detail("release/version")).current).toMatchObject({
    summary: "0.4.13",
    owner_delegation: "release",
  });
});

// ------------------------------------------------------------- C-883 layers

const coderLayer = { scope: "role", scope_ref: "coder" } as const;
const globalLayer = { scope: "global", scope_ref: "" } as const;

function layered(): FakeMemory {
  const memory = fakeMemory({
    now: "2026-01-01T00:00:00.000Z",
    employees: [{ id: "E-1", name: "赵云", role_id: "coder" }],
  });
  const put = (
    key: string,
    summary: string,
    space?: typeof coderLayer | typeof globalLayer,
    kind = "rule",
  ) =>
    memory.edit(
      { key, kind, title: key, summary, body: "", load: "pinned" },
      { kind: "owner" },
      space,
    );
  put("release/version", "项目口径");
  put("release/version", "角色口径", coderLayer);
  put("review/lint", "先跑 lint", coderLayer);
  put("naming", "提交信息用英文", globalLayer);
  memory.note("E-1", {
    key: "release/version",
    title: "我的",
    summary: "我的口径",
    body: "",
    load: "pinned",
  });
  memory.note("E-1", {
    key: "my/build",
    title: "构建",
    summary: "先 tsc -b",
    body: "",
    load: "pinned",
  });
  memory.calls.length = 0;
  return memory;
}

test("C-883 层级: the overview switches to a role's layer, global and an employee's notes", async () => {
  const memory = layered();
  window.location.hash = "#/p/p-1/memory";
  const view = render(<MemoryPage projectId="p-1" client={memory} />);
  await rowOf("release/version");
  expect(screen.getByRole("combobox", { name: "层级：项目" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "review/lint" })).toBeNull();
  view.unmount();

  // The role layer of the first role by default (开发).
  window.location.hash = "#/p/p-1/memory?layer=role";
  const role = render(<MemoryPage projectId="p-1" client={memory} />);
  await rowOf("review/lint");
  expect(screen.getByRole("combobox", { name: "角色：开发" })).toBeTruthy();
  await rowOf("release/version");
  expect(screen.queryByRole("button", { name: "naming" })).toBeNull();
  role.unmount();

  window.location.hash = "#/p/p-1/memory?layer=global";
  const global = render(<MemoryPage projectId="p-1" client={memory} />);
  await rowOf("naming");
  expect(screen.queryByRole("button", { name: "review/lint" })).toBeNull();
  global.unmount();

  window.location.hash = "#/p/p-1/memory?layer=employee&ref=E-1";
  render(<MemoryPage projectId="p-1" client={memory} />);
  await rowOf("my/build");
  expect(screen.getByRole("combobox", { name: "员工：赵云" })).toBeTruthy();
  expect(memory.calls).toEqual([]);
});

test("C-883 层级: a new entry in the role layer is written to that layer only", async () => {
  const memory = layered();
  window.location.hash = "#/p/p-1/memory?layer=role&ref=coder";
  render(<MemoryPage projectId="p-1" client={memory} />);
  await rowOf("review/lint");
  fireEvent.click(screen.getByRole("button", { name: "新建记忆" }));
  const drawer = await screen.findByRole("dialog", { name: "新建记忆" });
  fireEvent.change(within(drawer).getByLabelText("键"), {
    target: { value: "review/tests" },
  });
  fireEvent.change(within(drawer).getByLabelText("标题"), {
    target: { value: "测试" },
  });
  fireEvent.change(within(drawer).getByLabelText("摘要"), {
    target: { value: "交付前跑相关测试" },
  });
  fireEvent.click(within(drawer).getByRole("button", { name: "创建" }));
  expect(
    await screen.findByRole("dialog", { name: /review\/tests/u }),
  ).toBeTruthy();
  expect(memory.calls).toEqual(["save review/tests base=null"]);
  expect(
    (await memory.layer(coderLayer).detail("review/tests")).entry,
  ).toMatchObject({ scope: "role", scope_ref: "coder" });
  await expect(memory.detail("review/tests")).rejects.toThrow();
});

test("C-882 授权 PM 确认: a role-layer entry never offers the project delegation", async () => {
  const memory = layered();
  memory.edit(
    {
      key: "release/notes",
      kind: "rule",
      title: "发版说明",
      summary: "写清改动",
      body: "",
      load: "pinned",
      owner_confirm: true,
    },
    { kind: "owner" },
    coderLayer,
  );
  window.location.hash = "#/p/p-1/memory?layer=role&ref=coder";
  render(<MemoryPage projectId="p-1" client={memory} />);
  fireEvent.click(await screen.findByRole("button", { name: "release/notes" }));
  const drawer = await screen.findByRole("dialog", { name: /release\/notes/u });
  expect(
    within(drawer)
      .getByRole("switch", { name: "需所有者确认" })
      .getAttribute("aria-checked"),
  ).toBe("true");
  expect(
    within(drawer).queryByRole("switch", { name: /授权 PM 确认/u }),
  ).toBeNull();
});

test("C-883 预览: four layers merged for a role (and an employee), overridden and conflicts shown", async () => {
  const memory = layered();
  window.location.hash = "#/p/p-1/memory?view=preview&role=coder&employee=E-1";
  render(<MemoryPage projectId="p-1" client={memory} />);
  const preview = await screen.findByRole("region", { name: "角色预览" });
  const launch = within(preview).getByRole("rowgroup", { name: "启动常驻" });
  expect(
    within(launch)
      .getAllByRole("row")
      .map((row) => [
        row.querySelector("button")?.textContent,
        row.querySelector("[data-label=层级]")?.textContent,
      ]),
  ).toEqual([
    ["release/version", "项目层"],
    ["review/lint", "角色层"],
    ["naming", "全局层"],
    ["my/build", "员工笔记"],
  ]);
  expect(launch.textContent).toContain(
    '- review/lint r1（角色层）："先跑 lint"',
  );
  expect(
    within(within(preview).getByRole("rowgroup", { name: "被覆盖" }))
      .getAllByRole("row")
      .map((row) => row.querySelector("[data-label=层级]")?.textContent),
  ).toEqual(["角色层", "员工笔记"]);
  expect(
    screen.getByText(
      "层级冲突：E-1 的员工笔记 release/version 与项目层已确认的规则同键，笔记不加载，请核对后撤下或改键",
    ),
  ).toBeTruthy();

  // Same selection as the launch: the domain merge over the same layers.
  const layers = await memory.layers();
  expect(
    memoryPreview(layers, "coder", "", "", "E-1").pinned.selected.map(
      (s) => s.line,
    ),
  ).toEqual([
    '- release/version r1："项目口径"',
    '- review/lint r1（角色层）："先跑 lint"',
    '- naming r1（全局层）："提交信息用英文"',
    '- my/build r1（员工笔记）："先 tsc -b"',
  ]);

  // A role-layer row opens the entry in its layer.
  fireEvent.click(within(launch).getByRole("button", { name: "review/lint" }));
  expect(
    await screen.findByRole("dialog", { name: /review\/lint/u }),
  ).toBeTruthy();
  expect(window.location.hash).toContain("layer=role");
  expect(window.location.hash).toContain("ref=coder");
});
