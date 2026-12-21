// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { Profiler } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { CardiganClient, NeedsDecision, NeedsPage } from "../api.js";
import { changeControl } from "../testing/controls.js";
import { decisionWords } from "../testing/decision-panel.js";
import { fakeClient } from "../testing/fixtures.js";
import { openNeedsView } from "../testing/needs-views.js";
import { NeedsYouPage } from "./NeedsYouPage.js";

// Radix checkboxes in a form measure themselves.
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
});

const decision = (o: Partial<NeedsDecision> = {}): NeedsDecision => ({
  id: "Q-1",
  question: "选择发布方式",
  context: "背景",
  why: "等待拍板",
  status: "open",
  blocking: true,
  decider: "human",
  card_id: "C-1",
  affected_cards: ["C-1"],
  options: [
    { key: "a", description: "灰度发布", impact: "先开放一半" },
    { key: "b", description: "直接发布", impact: "全部生效" },
  ],
  recommended: "a",
  waited_ms: 120_000,
  trigger: null,
  category: "general",
  assignment_id: null,
  related_cards: [{ id: "C-1", title: "发布卡" }],
  merge_confirmation: null,
  ...o,
});
const data: NeedsPage = {
  decisions: [
    decision(),
    decision({
      id: "Q-3",
      question: "确认合并",
      trigger: "merge_confirmation",
      card_id: "C-2",
      related_cards: [{ id: "C-2", title: "合并卡" }],
      plain_summary: { changed: "统一列表行", impact: "无", risk: "无" },
      merge_confirmation: {
        blockers: [],
        deliveries: [],
        reviews: [],
        known_gaps: [],
      },
    } as Partial<NeedsDecision>),
  ],
  human_actions: [
    {
      id: "H-1",
      card_id: "C-3",
      why: "创建测试账号",
      instructions: "登录后台创建账号。",
      expected_return: "账号已创建",
      due: null,
      waited_ms: 60_000,
      blocked_work_items: [],
    },
  ],
  incidents: [],
  later: [
    {
      kind: "human_action",
      id: "H-2",
      card_id: "C-3",
      title: "合并后核对页面",
      waiting_for: "等 C-3 合并",
    },
  ],
  notices: [
    {
      id: "N-1",
      kind: "merge",
      source: "auto_merge",
      card_id: "C-4",
      decision_id: "Q-7",
      question: "示例已自动合并",
      option: "merge",
      resolved_by: "system",
      body: "系统已合并。",
      proxy_authority: null,
      at: "2026-01-01T00:00:00.000Z",
      read: false,
    },
  ],
  notices_next_cursor: null,
};
const tabs = [
  ["待拍板", "拍板 Q-1"],
  ["合并确认", "合并确认 Q-3"],
  ["待你执行", "执行 H-1"],
  ["稍后", "稍后 H-2"],
  ["知会", "知会 Q-7"],
] as const;

const openTab = (label: (typeof tabs)[number][0]) => openNeedsView(label);

test("C-1038: a single click when counts first enable the tabs survives default selection", async () => {
  let clicked = false;
  render(
    <Profiler
      id="needs-tabs"
      onRender={() => {
        if (clicked) return;
        const notices = screen.getByRole<HTMLButtonElement>("tab", {
          name: /^知会/,
        });
        if (notices.disabled) return;
        // Click in the first enabled commit, before passive effects run.
        clicked = true;
        notices.click();
      }}
    >
      <NeedsYouPage
        projectId="p-1"
        client={fakeClient({ needsYou: async () => data })}
      />
    </Profiler>,
  );
  const panel = await screen.findByRole("tabpanel", { name: /^知会/ });
  await within(panel).findByRole("article", { name: "知会 Q-7" });
  expect(screen.getByRole("tab", { selected: true }).textContent).toMatch(
    /^知会/,
  );
});

test("C-1038: with the same counts and no click 要你处理 is selected and lists all three sections", async () => {
  render(
    <NeedsYouPage
      projectId="p-1"
      client={fakeClient({ needsYou: async () => data })}
    />,
  );
  const panel = await screen.findByRole("tabpanel", { name: /^要你处理/ });
  await within(panel).findByRole("article", { name: "拍板 Q-1" });
  expect(
    within(panel).getByRole("article", { name: "合并确认 Q-3" }),
  ).toBeTruthy();
  expect(within(panel).getByRole("article", { name: "执行 H-1" })).toBeTruthy();
  expect(within(panel).queryByRole("article", { name: "稍后 H-2" })).toBeNull();
  expect(screen.getByRole("tab", { selected: true }).textContent).toMatch(
    /^要你处理/,
  );
  expect(screen.getAllByRole("tab").map((t) => t.textContent)).toEqual([
    "要你处理3，3 项待处理或未读",
    "知会1，1 项待处理或未读",
  ]);
});

test.each(tabs)(
  "C-459: the %s tab uses the shared row: ids and title left, primary action last on the right",
  async (label, row) => {
    render(
      <NeedsYouPage
        projectId="p-1"
        client={fakeClient({ needsYou: async () => data })}
      />,
    );
    const panel = await openTab(label);
    const article = await panel.findByRole("article", { name: row });
    expect(article.hasAttribute("data-needs-row")).toBe(true);
    // Same group frame for every tab: a section with a heading bar.
    const group = article.closest("section.needs-group");
    expect(group?.querySelector("header > h2")).toBeTruthy();
    // Left: the card reference first, then the typed item id.
    const ids = article.querySelector("[data-needs-row-ids]") as HTMLElement;
    const tags = [...ids.querySelectorAll(".id-tag")].map((e) =>
      e.textContent?.replace(/\s+/g, ""),
    );
    expect(tags[0]).toMatch(/^C-\d/);
    expect(tags[1]).toMatch(/^[QHN]-\d/);
    expect(article.querySelector("[data-needs-row-title]")).toBeTruthy();
    // Right: the primary action, a shared button, is the trailing control.
    const action = article.querySelector("[data-needs-row-action]");
    const button = action?.querySelector("button");
    expect(button?.getAttribute("data-ui")).toBe("button");
    expect(action?.nextElementSibling).toBeNull();
  },
);

test("C-459: details fold under one disclosure and 处理 opens them at the first control", async () => {
  const recordDecision = vi.fn<CardiganClient["recordDecision"]>(
    async () => undefined,
  );
  render(
    <NeedsYouPage
      projectId="p-1"
      client={fakeClient({ needsYou: async () => data, recordDecision })}
    />,
  );
  const panel = await openTab("待拍板");
  const article = within(
    await panel.findByRole("article", { name: "拍板 Q-1" }),
  );
  const toggle = article.getByRole("button", { name: "详情 拍板 Q-1" });
  const body = toggle
    .closest("article")
    ?.querySelector("[data-needs-row-body]") as HTMLElement;
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(toggle.getAttribute("aria-controls")).toBe(body.id);
  expect(body.hasAttribute("data-open")).toBe(false);
  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(body.hasAttribute("data-open")).toBe(true);
  fireEvent.click(toggle);
  expect(body.hasAttribute("data-open")).toBe(false);
  fireEvent.click(article.getByRole("button", { name: "处理 Q-1" }));
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  // Focus lands on the first option, not on the requester's identity button.
  await waitFor(() =>
    expect(document.activeElement).toBe(
      article.getByRole("radio", { name: /灰度发布/ }),
    ),
  );
  // The write itself is unchanged: same option, quote and decision id.
  fireEvent.click(article.getByRole("radio", { name: /灰度发布/ }));
  changeControl(await decisionWords("Q-1"), {
    target: { value: "先灰度" },
  });
  fireEvent.click(article.getByRole("button", { name: "提交" }));
  await waitFor(() => expect(recordDecision).toHaveBeenCalledTimes(1));
  expect(recordDecision.mock.calls[0]?.slice(0, 4)).toEqual([
    "p-1",
    "Q-1",
    "a",
    "先灰度",
  ]);
});

test("C-459: merge, action, later and notice writes keep their calls behind the shared row", async () => {
  const recordDecision = vi.fn<CardiganClient["recordDecision"]>(
    async () => undefined,
  );
  const completeAction = vi.fn<CardiganClient["completeAction"]>(
    async () => undefined,
  );
  const cancelAction = vi.fn<CardiganClient["cancelAction"]>(
    async () => undefined,
  );
  const markNoticesRead = vi.fn<CardiganClient["markNoticesRead"]>(
    async () => undefined,
  );
  render(
    <NeedsYouPage
      projectId="p-1"
      client={fakeClient({
        needsYou: async () => data,
        recordDecision,
        completeAction,
        cancelAction,
        markNoticesRead,
      })}
    />,
  );
  let panel = await openTab("合并确认");
  let row = within(await panel.findByRole("article", { name: "合并确认 Q-3" }));
  expect(row.getByText("可合并")).toBeTruthy();
  fireEvent.click(row.getByRole("button", { name: "处理 Q-3" }));
  fireEvent.click(row.getByRole("button", { name: "确认合并", exact: true }));
  await waitFor(() => expect(recordDecision).toHaveBeenCalledTimes(1));
  expect(recordDecision.mock.calls[0]?.slice(0, 3)).toEqual([
    "p-1",
    "Q-3",
    "merge",
  ]);

  panel = await openTab("待你执行");
  row = within(await panel.findByRole("article", { name: "执行 H-1" }));
  fireEvent.click(row.getByRole("button", { name: "处理 H-1" }));
  changeControl(row.getByLabelText("H-1 执行结果"), {
    target: { value: "已创建" },
  });
  fireEvent.click(row.getByRole("button", { name: "确认已完成" }));
  await waitFor(() => expect(completeAction).toHaveBeenCalledTimes(1));
  expect(completeAction.mock.calls[0]?.slice(0, 3)).toEqual([
    "p-1",
    "H-1",
    "已创建",
  ]);

  panel = await openTab("稍后");
  row = within(await panel.findByRole("article", { name: "稍后 H-2" }));
  fireEvent.click(row.getByRole("button", { name: "关闭 H-2（不再需要）" }));
  const dialog = within(screen.getByRole("dialog"));
  changeControl(dialog.getByLabelText("关闭理由（必填）"), {
    target: { value: "不再需要" },
  });
  fireEvent.click(dialog.getByRole("button", { name: "确认关闭" }));
  await waitFor(() => expect(cancelAction).toHaveBeenCalledTimes(1));
  expect(cancelAction.mock.calls[0]?.slice(0, 3)).toEqual([
    "p-1",
    "H-2",
    "不再需要",
  ]);

  panel = await openTab("知会");
  row = within(await panel.findByRole("article", { name: "知会 Q-7" }));
  fireEvent.click(row.getByRole("button", { name: /^标为已读/ }));
  await waitFor(() =>
    expect(markNoticesRead).toHaveBeenCalledWith("p-1", ["N-1"]),
  );
});

test("C-459: an empty tab shows only the shortest fact", async () => {
  render(
    <NeedsYouPage
      projectId="p-1"
      client={fakeClient({
        needsYou: async () => ({
          decisions: [],
          human_actions: [],
          incidents: [],
        }),
      })}
    />,
  );
  const panel = await openTab("待拍板");
  expect(await panel.findByText("没有需要你处理的事")).toBeTruthy();
  expect(panel.queryByText(/会出现在这里/)).toBeNull();
});

test("C-459: 处理 lands on the result field and the first merge action", async () => {
  render(
    <NeedsYouPage
      projectId="p-1"
      client={fakeClient({
        needsYou: async () => ({
          ...data,
          human_actions: data.human_actions.map((a) => ({
            ...a,
            employee: {
              id: "E-1",
              name: "示例开发",
              title: "开发",
              avatar: null,
            },
          })),
        }),
      })}
    />,
  );
  let panel = await openTab("待你执行");
  let row = within(await panel.findByRole("article", { name: "执行 H-1" }));
  fireEvent.click(row.getByRole("button", { name: "处理 H-1" }));
  await waitFor(() =>
    expect(document.activeElement).toBe(row.getByLabelText("H-1 执行结果")),
  );
  panel = await openTab("合并确认");
  row = within(await panel.findByRole("article", { name: "合并确认 Q-3" }));
  fireEvent.click(row.getByRole("button", { name: "处理 Q-3" }));
  await waitFor(() =>
    expect(document.activeElement).toBe(
      row.getByRole("button", { name: "确认合并", exact: true }),
    ),
  );
});

test("C-459: a PM-held merge keeps its controls hidden until taken over; its row action is secondary", async () => {
  const held = {
    ...(data.decisions[1] as NeedsDecision),
    id: "Q-5",
    decider: "role:pm",
  };
  render(
    <NeedsYouPage
      projectId="p-1"
      client={fakeClient({
        needsYou: async () => ({
          ...data,
          decisions: [],
          pm_held_merges: [held],
        }),
      })}
    />,
  );
  const panel = await openTab("合并确认");
  const article = await panel.findByRole("article", { name: "合并确认 Q-5" });
  const row = within(article);
  const open = row.getByRole("button", { name: "查看 Q-5" });
  expect(open.className).not.toContain("ui-button-primary");
  expect(row.queryByRole("button", { name: "处理 Q-5" })).toBeNull();
  const controls = article.querySelector(
    'form[aria-label="合并处理操作"]',
  ) as HTMLFormElement;
  expect(controls.hidden).toBe(true);
  fireEvent.click(open);
  // Before takeover the only actionable control is "接手处理".
  await waitFor(() =>
    expect(document.activeElement).toBe(
      row.getByRole("button", { name: "接手处理" }),
    ),
  );
  expect(controls.hidden).toBe(true);
  fireEvent.click(row.getByRole("button", { name: "接手处理" }));
  fireEvent.click(
    within(screen.getByRole("dialog")).getByRole("button", { name: "取消" }),
  );
  expect(controls.hidden).toBe(true);
  fireEvent.click(row.getByRole("button", { name: "接手处理" }));
  fireEvent.click(
    within(screen.getByRole("dialog")).getByRole("button", {
      name: "确认接手",
    }),
  );
  await waitFor(() => expect(controls.hidden).toBe(false));
});

test("C-459: the layout never un-hides hidden details content", async () => {
  const { readFileSync } = await import("node:fs");
  const { URL: NodeURL } = await import("node:url");
  const css = readFileSync(
    new NodeURL(
      "../components/layout/NeedsRowLayout.module.css",
      import.meta.url,
    ),
    "utf8",
  );
  // Any display rule on forms must exclude [hidden]; hidden content stays none.
  const rules = css.replace(/\/\*[\s\S]*?\*\//g, "");
  for (const match of rules.matchAll(/([^{}]*\bform\b[^{}]*)\{([^}]*)\}/g))
    if (/display\s*:\s*(?!none)/.test(match[2] ?? ""))
      expect(match[1]).toContain(":not([hidden])");
  expect(css).toMatch(/\.body :where\(\[hidden\]\) \{\s*display: none;/);
});

test("C-459: system notices without a question are told apart by their first line", async () => {
  const notice = (id: string, body: string) => ({
    id,
    kind: "decision" as const,
    source: "system" as const,
    card_id: null,
    decision_id: null,
    question: "",
    option: "",
    resolved_by: "system",
    body,
    proxy_authority: null,
    at: "2026-01-01T00:00:00.000Z",
    read: false,
  });
  render(
    <NeedsYouPage
      projectId="p-1"
      client={fakeClient({
        needsYou: async () => ({
          decisions: [],
          human_actions: [],
          incidents: [],
          notices: [
            notice("ev-1", "**默认角色已自动升级**：reviewer v15 → v16"),
            notice("ev-2", "PM Office 等待超时，请查看卡片"),
          ],
        }),
      })}
    />,
  );
  const panel = await openTab("知会");
  const titles = (await panel.findAllByRole("heading", { level: 3 })).map(
    (h) => h.textContent,
  );
  expect([...titles].sort()).toEqual(
    [
      "默认角色已自动升级：reviewer v15 → v16",
      "PM Office 等待超时，请查看卡片",
    ].sort(),
  );
  const first = within(panel.getByRole("article", { name: "知会 ev-1" }));
  expect(first.getByText("项目级事项")).toBeTruthy();
  expect(first.getByRole("button", { name: "标为已读 ev-1" })).toBeTruthy();
});

test("C-817: a discovered device is enabled with one click for the preselected project; shared machines choose; failures retry", async () => {
  const requestMachineDevice = vi.fn<
    NonNullable<CardiganClient["requestMachineDevice"]>
  >(async () => ({ device: { status: "initializing" } }));
  const completeAction = vi.fn<CardiganClient["completeAction"]>(
    async () => undefined,
  );
  const prompt = {
    machine_id: "mac-mini",
    type: "android.device",
    device_id: "WGC6R21609003324",
    label: "安卓真机",
    model: "MRR-W39",
    steps: ["插电常亮", "关闭动画", "关闭锁屏"],
  };
  const action = (
    id: string,
    device_enablement: Record<string, unknown>,
  ): NeedsPage["human_actions"][number] => ({
    id,
    card_id: null,
    why: "设备给哪个项目用要由人确认",
    instructions:
      "mac-mini 发现安卓真机 MRR-W39（WGC6R21609003324），给 sensen 用？",
    expected_return: "点“启用”后系统自动初始化",
    due: null,
    waited_ms: 0,
    blocked_work_items: [],
    device_enablement: {
      ...prompt,
      ...device_enablement,
    } as NonNullable<NeedsPage["human_actions"][number]["device_enablement"]>,
  });
  render(
    <NeedsYouPage
      projectId="sensen"
      client={fakeClient({
        needsYou: async () => ({
          ...data,
          decisions: [],
          human_actions: [
            action("H-7", {
              projects: ["sensen"],
              preselected: "sensen",
              phase: "pending",
            }),
            action("H-8", { projects: ["a", "b"], phase: "failed" }),
            action("H-9", {
              projects: ["sensen"],
              phase: "initializing",
              preselected: "sensen",
            }),
          ],
        }),
        requestMachineDevice,
        completeAction,
      })}
    />,
  );
  const panel = await openTab("待你执行");
  let row = within(await panel.findByRole("article", { name: "执行 H-7" }));
  fireEvent.click(row.getByRole("button", { name: "处理 H-7" }));
  // Not a manual to-do: no result field or 确认已完成.
  expect(row.queryByLabelText("H-7 执行结果")).toBeNull();
  expect(row.queryByRole("button", { name: "确认已完成" })).toBeNull();
  fireEvent.click(row.getByRole("button", { name: "启用，给 sensen 用" }));
  await waitFor(() => expect(requestMachineDevice).toHaveBeenCalledTimes(1));
  expect(requestMachineDevice.mock.calls[0]).toEqual([
    "sensen",
    "mac-mini",
    "android.device",
    "WGC6R21609003324",
    { request: "enable", projects: ["sensen"] },
  ]);

  row = within(await panel.findByRole("article", { name: "执行 H-8" }));
  fireEvent.click(row.getByRole("button", { name: "处理 H-8" }));
  const retry = row.getByRole("button", { name: "重试" }) as HTMLButtonElement;
  expect(retry.disabled).toBe(true);
  // C-832: a shared machine ticks one or more projects in the one prompt.
  fireEvent.click(row.getByRole("checkbox", { name: "H-8 给 b 用" }));
  fireEvent.click(row.getByRole("button", { name: "重试" }));
  await waitFor(() => expect(requestMachineDevice).toHaveBeenCalledTimes(2));
  expect(requestMachineDevice.mock.calls[1]?.[4]).toEqual({
    request: "enable",
    projects: ["b"],
  });
  fireEvent.click(row.getByRole("button", { name: "不启用" }));
  await waitFor(() => expect(requestMachineDevice).toHaveBeenCalledTimes(3));
  expect(requestMachineDevice.mock.calls[2]?.[4]).toEqual({
    request: "disable",
  });

  row = within(await panel.findByRole("article", { name: "执行 H-9" }));
  fireEvent.click(row.getByRole("button", { name: "处理 H-9" }));
  expect(
    (row.getByRole("button", { name: "初始化中…" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
  // A stuck initialization can still be called off.
  fireEvent.click(row.getByRole("button", { name: "不启用" }));
  await waitFor(() => expect(requestMachineDevice).toHaveBeenCalledTimes(4));
  expect(completeAction).not.toHaveBeenCalled();
});

test("C-832: one prompt for a shared machine: tick several projects, previous choices stay ticked, a refusal shows in the prompt and can be retried", async () => {
  let refuse = true;
  const requestMachineDevice = vi.fn<
    NonNullable<CardiganClient["requestMachineDevice"]>
  >(async () => {
    if (refuse) throw new Error("设备正在初始化，稍后再试");
    return { device: { status: "initializing" } } as never;
  });
  let loads = 0;
  const prompt = {
    machine_id: "mac-mini",
    type: "android.device",
    label: "安卓真机",
    steps: ["插电常亮"],
    projects: ["cardigan", "sensen"],
  };
  const action = (
    id: string,
    device_enablement: Record<string, unknown>,
  ): NeedsPage["human_actions"][number] => ({
    id,
    card_id: null,
    why: "mac-mini 发现安卓真机，给哪些项目用？",
    instructions: "设备编号：X",
    expected_return: "点“启用”后系统自动初始化",
    due: null,
    waited_ms: 0,
    blocked_work_items: [],
    device_enablement: {
      ...prompt,
      ...device_enablement,
    } as NonNullable<NeedsPage["human_actions"][number]["device_enablement"]>,
  });
  render(
    <NeedsYouPage
      projectId="cardigan"
      client={fakeClient({
        needsYou: async () => {
          loads++;
          return {
            ...data,
            decisions: [],
            human_actions: [
              action("H-283", { device_id: "D1", phase: "pending" }),
              action("H-284", {
                device_id: "D2",
                phase: "failed",
                chosen: ["sensen", "cardigan"],
              }),
            ],
          };
        },
        requestMachineDevice,
      })}
    />,
  );
  const panel = await openTab("待你执行");
  let row = within(await panel.findByRole("article", { name: "执行 H-283" }));
  fireEvent.click(row.getByRole("button", { name: "处理 H-283" }));
  // The system's own prompt: no requester line.
  expect(row.queryByText(/未知角色/u)).toBeNull();
  const enable = row.getByRole("button", { name: "启用" }) as HTMLButtonElement;
  expect(enable.disabled).toBe(true);
  fireEvent.click(row.getByRole("checkbox", { name: "H-283 给 sensen 用" }));
  fireEvent.click(row.getByRole("checkbox", { name: "H-283 给 cardigan 用" }));
  fireEvent.click(enable);
  await waitFor(() => expect(requestMachineDevice).toHaveBeenCalledTimes(1));
  // Listed in the prompt's order, whatever order they were ticked in.
  expect(requestMachineDevice.mock.calls[0]).toEqual([
    "cardigan",
    "mac-mini",
    "android.device",
    "D1",
    { request: "enable", projects: ["cardigan", "sensen"] },
  ]);
  // The refusal stays in the prompt; nothing is assumed changed.
  const form = within(row.getByRole("form", { name: "H-283 启用设备" }));
  expect((await form.findByRole("alert")).textContent).toContain(
    "设备正在初始化，稍后再试",
  );
  const before = loads;
  refuse = false;
  fireEvent.click(row.getByRole("button", { name: "启用" }));
  await waitFor(() => expect(requestMachineDevice).toHaveBeenCalledTimes(2));
  // Success: the page reads the server's state again.
  await waitFor(() => expect(loads).toBeGreaterThan(before));

  row = within(await panel.findByRole("article", { name: "执行 H-284" }));
  fireEvent.click(row.getByRole("button", { name: "处理 H-284" }));
  for (const p of ["cardigan", "sensen"])
    expect(
      row
        .getByRole("checkbox", { name: `H-284 给 ${p} 用` })
        .getAttribute("aria-checked"),
    ).toBe("true");
  fireEvent.click(row.getByRole("button", { name: "重试" }));
  await waitFor(() => expect(requestMachineDevice).toHaveBeenCalledTimes(3));
  expect(requestMachineDevice.mock.calls[2]?.[4]).toEqual({
    request: "enable",
    projects: ["cardigan", "sensen"],
  });
});
