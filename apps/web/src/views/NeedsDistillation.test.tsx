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
import {
  ApiError,
  type CardiganClient,
  type NeedsDistillation,
  type NeedsPage,
} from "../api.js";
import { attachment, fakeClient } from "../testing/fixtures.js";
import { type FakeMemory, fakeMemory } from "../testing/memory-fixture.js";
import { openNeedsView } from "../testing/needs-views.js";
import { NeedsYouPage } from "./NeedsYouPage.js";

beforeEach(() => {
  HTMLElement.prototype.scrollIntoView ??= () => {};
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
});

const at = "2026-01-01T00:00:00.000Z";
const pm = { kind: "pm_office", assignment_id: "A-1", role_id: "pm" } as const;

function seed(): FakeMemory {
  const memory = fakeMemory({ now: at });
  memory.propose(pm, {
    key: "ui/submit",
    kind: "rule",
    owner_confirm: true,
    title: "提交样式",
    summary: "提交按钮固定在底部",
    body: "适用范围：提交类弹窗",
    load: "on_match",
    applies_to: { tags: ["ui"] },
    sources: [{ kind: "card_entry", ref: "C-21#12" }],
    reason: "所有者要求提炼",
  });
  return memory;
}

const item: NeedsDistillation = {
  card_id: "C-21",
  card_title: "组合单设计",
  number: 1,
  request: "提炼成全站的提交样式",
  draft: {
    kind: "ui",
    scope: "提交类弹窗",
    rule: "提交按钮固定在底部，内容区单独滚动",
    positive_examples: ["组合单"],
    negative_examples: ["按钮随内容滚动"],
    source_cards: ["C-21" as never],
    affected_pages: ["背包页", "任务页"],
    memory: [
      { key: "ui/submit", revision: 1, entry_id: "MEM-1", title: "提交样式" },
    ],
    doc: {
      path: "docs/design/submit.md",
      change: "加“提交样式”一节",
    },
    images: ["attachment-7" as never],
    entry_id: "C-21#14" as never,
    by: "assignment:A-1" as never,
    at,
    review_watermark: 0,
  },
  design_check: {
    review_id: "V-9" as never,
    card_id: "C-30" as never,
    entry_id: "C-30#4" as never,
    at,
  },
  updated_at: at,
  image_attachments: [
    attachment({ id: "attachment-7", mime: "image/png", inline: true }),
  ],
};

function page(
  overrides: Partial<CardiganClient> = {},
  memory: FakeMemory = seed(),
) {
  let data: NeedsPage = {
    decisions: [],
    human_actions: [],
    incidents: [],
    distillation_confirmations: [item],
  };
  const decideDistillation = vi.fn<CardiganClient["decideDistillation"]>(
    async () => {
      data = { ...data, distillation_confirmations: [] };
    },
  );
  const client = fakeClient({
    needsYou: async () => data,
    decideDistillation,
    ...overrides,
  });
  render(<NeedsYouPage projectId="p-1" client={client} memory={memory} />);
  return { decideDistillation, memory };
}

const open = async () => {
  const panel = await screen.findByRole("tabpanel", { name: /^要你处理/ });
  const group = await within(panel).findByRole("region", { name: "要你处理" });
  const row = within(group).getByRole("article", { name: "确认提炼 C-21 #1" });
  fireEvent.click(
    within(row).getByRole("button", { name: "处理 提炼 C-21 #1" }),
  );
  return row;
};

test("the 要你处理 tab counts and lists the draft with what takes effect; 确认 writes the confirmation", async () => {
  const { decideDistillation } = page();
  const tab = await screen.findByRole("tab", { name: /^要你处理/ });
  expect(tab.textContent).toContain("1");
  expect(
    screen.getByRole("heading", { level: 1 }).parentElement?.textContent,
  ).toContain("1 件事等你处理");
  const row = await open();
  expect(row.textContent).toContain("确认提炼 #1：界面样式");
  for (const text of [
    "提炼成全站的提交样式",
    "提交类弹窗",
    "提交按钮固定在底部，内容区单独滚动",
    "组合单",
    "按钮随内容滚动",
    "背包页；任务页",
    "MEM-1 ui/submit r1",
    "docs/design/submit.md",
    "（待落地）",
    "已通过",
  ])
    expect(row.textContent).toContain(text);
  expect(
    within(within(row).getByRole("list", { name: "效果图" })).getAllByRole(
      "listitem",
    ),
  ).toHaveLength(1);
  // 处理 lands on the first action.
  await waitFor(() =>
    expect(document.activeElement).toBe(
      within(row).getByRole("button", { name: "修改文字" }),
    ),
  );
  expect(decideDistillation).not.toHaveBeenCalled();
  fireEvent.click(within(row).getByRole("button", { name: "确认" }));
  await waitFor(() =>
    expect(
      screen.queryByRole("article", { name: "确认提炼 C-21 #1" }),
    ).toBeNull(),
  );
  expect(decideDistillation).toHaveBeenCalledWith(
    "p-1",
    "C-21",
    { number: 1, verdict: "confirm" },
    expect.any(String),
  );
});

test("退回重写 needs a reason and sends it to PM Office", async () => {
  const { decideDistillation } = page();
  const row = await open();
  fireEvent.click(within(row).getByRole("button", { name: "退回重写" }));
  const send = within(row).getByRole("button", { name: "退回 PM 重写" });
  expect((send as HTMLButtonElement).disabled).toBe(true);
  expect(within(row).queryByRole("button", { name: "确认" })).toBeNull();
  fireEvent.change(within(row).getByLabelText("退回原因"), {
    target: { value: " 正例不够具体 " },
  });
  fireEvent.click(send);
  await waitFor(() =>
    expect(decideDistillation).toHaveBeenCalledWith(
      "p-1",
      "C-21",
      { number: 1, verdict: "return", note: "正例不够具体" },
      expect.any(String),
    ),
  );
});

test("修改文字 saves the owner's version of the proposal, then confirms; a failed confirmation retries without saving again", async () => {
  const decideDistillation = vi
    .fn<CardiganClient["decideDistillation"]>()
    .mockRejectedValueOnce(new ApiError(409, "stale_target", "草稿已变化"))
    .mockResolvedValue(undefined);
  const { memory } = page({ decideDistillation });
  const row = await open();
  fireEvent.click(within(row).getByRole("button", { name: "修改文字" }));
  const section = await within(row).findByRole("region", {
    name: "MEM-1 ui/submit r1",
  });
  const title = within(section).getByLabelText("标题") as HTMLInputElement;
  expect(title.value).toBe("提交样式");
  expect(
    (within(section).getByLabelText("正文") as HTMLTextAreaElement).value,
  ).toBe("适用范围：提交类弹窗");
  fireEvent.change(title, { target: { value: "提交按钮样式" } });
  fireEvent.click(within(row).getByRole("button", { name: "保存修改并确认" }));
  expect(
    await within(row).findByText(/修改已保存，确认未完成：.*草稿已变化/),
  ).toBeTruthy();
  expect(memory.calls).toEqual(["save ui/submit base=null"]);
  const saved = await memory.detail("ui/submit");
  expect(saved.current).toMatchObject({
    number: 2,
    title: "提交按钮样式",
    summary: "提交按钮固定在底部",
    body: "适用范围：提交类弹窗",
    load: "on_match",
  });
  // The proposal it replaced is no longer waiting.
  expect(saved.revisions.find((r) => r.number === 1)?.status).not.toBe(
    "proposed",
  );
  fireEvent.click(within(row).getByRole("button", { name: "保存修改并确认" }));
  await waitFor(() => expect(decideDistillation).toHaveBeenCalledTimes(2));
  expect(memory.calls).toEqual(["save ui/submit base=null"]);
  const [first, second] = decideDistillation.mock.calls;
  expect(second?.[3]).toBe(first?.[3]);
});

test("the 稍后 filter and 知会 do not list drafts; 放弃修改 drops the edit", async () => {
  page();
  const row = await open();
  fireEvent.click(within(row).getByRole("button", { name: "修改文字" }));
  const section = await within(row).findByRole("region", {
    name: "MEM-1 ui/submit r1",
  });
  fireEvent.change(within(section).getByLabelText("标题"), {
    target: { value: "不保存" },
  });
  fireEvent.click(within(row).getByRole("button", { name: "放弃修改" }));
  expect(
    within(row).queryByRole("region", { name: "MEM-1 ui/submit r1" }),
  ).toBeNull();
  expect(within(row).getByRole("button", { name: "确认" })).toBeTruthy();
  for (const view of ["稍后", "知会"] as const) {
    const panel = await openNeedsView(view);
    await panel.findByText("没有需要你处理的事");
    expect(
      panel.queryByRole("article", { name: "确认提炼 C-21 #1" }),
    ).toBeNull();
  }
});
