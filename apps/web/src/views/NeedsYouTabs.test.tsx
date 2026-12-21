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
import { afterEach, expect, test, vi } from "vitest";
import { App } from "../App.js";
import {
  HttpCardiganClient,
  type NeedsCounts,
  type NeedsDecision,
  type NeedsPage,
  type NeedsTab,
  type NoticeView,
} from "../api.js";
import { mergeNeedsPages } from "../components/NeedsYouTabs.js";
import { changeControl } from "../testing/controls.js";
import { decisionWords } from "../testing/decision-panel.js";
import { fakeClient } from "../testing/fixtures.js";
import { NeedsYouPage } from "./NeedsYouPage.js";

afterEach(() => {
  cleanup();
  window.location.hash = "";
});
const empty: NeedsPage = { decisions: [], human_actions: [], incidents: [] };
const blankCounts: NeedsCounts = {
  total_pending: 0,
  tabs: {
    decisions: { count: 0, attention: 0 },
    merges: { count: 0, attention: 0 },
    actions: { count: 0, attention: 0 },
    later: { count: 0, attention: 0 },
    notices: { count: 0, attention: 0 },
  },
};
const counts: NeedsCounts = {
  ...blankCounts,
  total_pending: 1,
  tabs: {
    ...blankCounts.tabs,
    decisions: { count: 1, attention: 1 },
    actions: { count: 1, attention: 1 },
  },
};
const decision: NeedsDecision = {
  id: "Q-1",
  card_id: null,
  affected_cards: [],
  related_cards: [],
  question: "选择方案",
  context: "合成正文",
  why: "待决定",
  status: "open",
  decider: "human",
  blocking: true,
  category: "general",
  trigger: null,
  assignment_id: null,
  waited_ms: 0,
  merge_confirmation: null,
  options: [{ key: "go", description: "继续", impact: "继续执行" }],
  recommended: "go",
};
const decisionPage = { ...empty, decisions: [decision] };
const actionPage: NeedsPage = {
  ...empty,
  human_actions: [
    {
      id: "H-1",
      card_id: null,
      why: "需要操作",
      instructions: "连接设备",
      expected_return: "结果",
      due: null,
      waited_ms: 0,
      blocked_work_items: [],
    },
  ],
};
const tab = (name: string) =>
  screen.getByRole("tab", { name: new RegExp(`^${name}`) });

test("unknown counts stay as placeholders and do not load a tab early", async () => {
  let resolveCounts!: (value: NeedsCounts) => void;
  const needsYouSection = vi.fn().mockResolvedValue(empty);
  render(
    <NeedsYouPage
      client={fakeClient({
        needsYouCounts: () =>
          new Promise((resolve) => {
            resolveCounts = resolve;
          }),
        needsYouSection,
      })}
      projectId="p-1"
    />,
  );
  const placeholders = screen.getAllByRole("tab");
  expect(placeholders).toHaveLength(2);
  for (const placeholder of placeholders) {
    expect(placeholder.textContent).toContain("—");
    expect((placeholder as HTMLButtonElement).disabled).toBe(true);
  }
  expect(needsYouSection).not.toHaveBeenCalled();
  await act(async () =>
    resolveCounts({
      ...blankCounts,
      tabs: { ...blankCounts.tabs, notices: { count: 1, attention: 1 } },
    }),
  );
  await waitFor(() => expect(needsYouSection).toHaveBeenCalledTimes(1));
  expect(needsYouSection.mock.calls[0]?.slice(0, 2)).toEqual([
    "p-1",
    "notices",
  ]);
  expect(tab("知会").getAttribute("aria-selected")).toBe("true");
});

test("the App loads only counts outside Needs You and then only the selected tab", async () => {
  const needsYou = vi
    .fn()
    .mockRejectedValue(new Error("Full page must not load"));
  const needsYouCounts = vi.fn().mockResolvedValue(counts);
  const needsYouSection = vi.fn(async (_p: string, section: NeedsTab) =>
    section === "decisions" ? decisionPage : empty,
  );
  window.location.hash = "#/p/p-1/cards";
  render(
    <App client={fakeClient({ needsYou, needsYouCounts, needsYouSection })} />,
  );
  await waitFor(() => expect(needsYouCounts).toHaveBeenCalledTimes(1));
  expect(needsYouSection).not.toHaveBeenCalled();
  act(() => {
    window.location.hash = "#/p/p-1/needs-you";
  });
  await screen.findByRole("article", { name: "拍板 Q-1" });
  // C-1038: 要你处理 reads its three working sections, nothing else.
  expect(needsYouSection).toHaveBeenCalledTimes(3);
  expect(needsYouSection.mock.calls.map((c) => [c[0], c[1]])).toEqual([
    ["p-1", "decisions"],
    ["p-1", "merges"],
    ["p-1", "actions"],
  ]);
  expect(needsYou).not.toHaveBeenCalled();
  expect(screen.getAllByRole("tab").map((t) => t.textContent)).toEqual([
    "要你处理2，2 项待处理或未读",
    "知会0",
  ]);
});

test("C-822: the sidebar badge, the header and the 要你处理 tab count only the owner's actions", async () => {
  const action = actionPage.human_actions[0];
  if (!action) throw new Error("missing action");
  const page: NeedsPage = {
    ...empty,
    human_actions: [
      { ...action, handler: "owner" },
      {
        ...action,
        id: "H-118",
        instructions: "张良：改锁定清单",
        why: "张良：改锁定清单",
        executor: "operator",
        handler: "operator",
      },
    ],
  };
  const summary: NeedsCounts = {
    ...blankCounts,
    total_pending: 1,
    tabs: { ...blankCounts.tabs, actions: { count: 2, attention: 1 } },
  };
  window.location.hash = "#/p/p-1/needs-you";
  render(
    <App
      client={fakeClient({
        needsYouCounts: async () => summary,
        needsYouSection: async (_p: string, section: NeedsTab) =>
          section === "actions" ? page : empty,
      })}
    />,
  );
  await screen.findByText("要你处理（1）");
  expect(screen.getByText("交给张良（1）")).toBeTruthy();
  expect(
    within(tab("要你处理")).getByText("1", { selector: ".needs-tab-count" }),
  ).toBeTruthy();
  expect(screen.getByText("1 件事等你处理")).toBeTruthy();
  const badges = [...document.querySelectorAll(".nav-count")].map(
    (n) => n.textContent,
  );
  expect(badges).toEqual(["1"]);
});

test("C-1038: the scope filter and the tabs load on selection, preserve drafts and refresh only the active panel", async () => {
  const later: NeedsPage = {
    ...empty,
    later: [
      {
        kind: "human_action",
        id: "H-9",
        card_id: null,
        title: "合并后核对页面",
        waiting_for: "等 C-3 合并",
      },
    ],
  };
  const needsYouSection = vi.fn(async (_p: string, section: NeedsTab) =>
    section === "actions"
      ? actionPage
      : section === "decisions"
        ? decisionPage
        : section === "later"
          ? later
          : empty,
  );
  const client = fakeClient({
    needsYouCounts: async () => ({
      ...counts,
      tabs: { ...counts.tabs, later: { count: 1, attention: 0 } },
    }),
    needsYouSection,
  });
  const sections = () => needsYouSection.mock.calls.map((c) => c[1]);
  const view = render(<NeedsYouPage client={client} projectId="p-1" />);
  const quote = await decisionWords("Q-1");
  fireEvent.change(quote, { target: { value: "保留这段草稿" } });
  expect(screen.getByText("连接设备")).toBeTruthy();
  expect(tab("要你处理").classList.contains("has-attention")).toBe(true);
  expect(sections()).toEqual(["decisions", "merges", "actions"]);
  const scope = screen.getByRole("combobox", { name: "范围：待处理" });
  changeControl(scope, { target: { value: "later" } });
  await screen.findByRole("article", { name: "稍后 H-9" });
  expect(screen.queryByRole("article", { name: "拍板 Q-1" })).toBeNull();
  expect(
    screen.getByRole("combobox", { name: "范围：稍后（1）" }),
  ).toBeTruthy();
  expect(sections()).toEqual(["decisions", "merges", "actions", "later"]);
  view.rerender(<NeedsYouPage client={client} projectId="p-1" revision={1} />);
  await waitFor(() => expect(needsYouSection).toHaveBeenCalledTimes(5));
  expect(sections().at(-1)).toBe("later");
  changeControl(screen.getByRole("combobox", { name: /^范围：/ }), {
    target: { value: "now" },
  });
  await waitFor(() => expect(needsYouSection).toHaveBeenCalledTimes(8));
  expect(sections().slice(5)).toEqual(["decisions", "merges", "actions"]);
  expect(
    (screen.getByLabelText("Q-1 原话或补充说明") as HTMLTextAreaElement).value,
  ).toBe("保留这段草稿");
  fireEvent.keyDown(tab("要你处理"), { key: "End" });
  expect(document.activeElement).toBe(tab("知会"));
  expect(tab("知会").getAttribute("aria-selected")).toBe("true");
  await waitFor(() => expect(sections().at(-1)).toBe("notices"));
  expect(screen.queryByRole("combobox", { name: /^范围：/ })).toBeNull();
  fireEvent.click(tab("要你处理"));
  // The draft and the 待处理 scope survive the trip to 知会.
  expect(
    (screen.getByLabelText("Q-1 原话或补充说明") as HTMLTextAreaElement).value,
  ).toBe("保留这段草稿");
  expect(screen.getByRole("combobox", { name: "范围：待处理" })).toBeTruthy();
});

test("C-1038: a deferred item is found under 稍后 and is back in 要你处理 once its time comes", async () => {
  const deferred: NeedsDecision = {
    ...decision,
    id: "Q-5",
    question: "稍后再定",
  };
  let due = false;
  const needsYouSection = vi.fn(
    async (_p: string, section: NeedsTab): Promise<NeedsPage> =>
      section === "later" && !due
        ? {
            ...empty,
            later: [
              {
                kind: "decision",
                id: "Q-5",
                card_id: null,
                title: "稍后再定",
                waiting_for: "等 C-3 合并",
              },
            ],
          }
        : section === "decisions" && due
          ? { ...empty, decisions: [deferred] }
          : empty,
  );
  const client = fakeClient({
    needsYouCounts: async () => ({
      ...blankCounts,
      total_pending: due ? 1 : 0,
      tabs: {
        ...blankCounts.tabs,
        decisions: { count: due ? 1 : 0, attention: due ? 1 : 0 },
        later: { count: due ? 0 : 1, attention: 0 },
      },
    }),
    needsYouSection,
  });
  const view = render(<NeedsYouPage client={client} projectId="p-1" />);
  await screen.findByText("没有需要你处理的事");
  expect(tab("要你处理").getAttribute("aria-selected")).toBe("true");
  changeControl(screen.getByRole("combobox", { name: /^范围：/ }), {
    target: { value: "later" },
  });
  await screen.findByRole("article", { name: "稍后 Q-5" });
  changeControl(screen.getByRole("combobox", { name: /^范围：/ }), {
    target: { value: "now" },
  });
  due = true;
  view.rerender(<NeedsYouPage client={client} projectId="p-1" revision={1} />);
  await screen.findByRole("article", { name: "拍板 Q-5" });
  expect(within(tab("要你处理")).getByText("1")).toBeTruthy();
  changeControl(screen.getByRole("combobox", { name: /^范围：/ }), {
    target: { value: "later" },
  });
  await waitFor(() =>
    expect(screen.queryByRole("article", { name: "稍后 Q-5" })).toBeNull(),
  );
  expect(
    screen.getByRole("combobox", { name: "范围：稍后（0）" }),
  ).toBeTruthy();
});

test("counts pick 要你处理 unless only notices wait, and both tabs stay selectable after count changes", async () => {
  let summary: NeedsCounts = {
    ...blankCounts,
    tabs: { ...blankCounts.tabs, later: { count: 1, attention: 0 } },
  };
  const needsYouSection = vi.fn().mockResolvedValue(empty);
  const client = fakeClient({
    needsYouCounts: async () => summary,
    needsYouSection,
  });
  const view = render(<NeedsYouPage client={client} projectId="p-1" />);
  await screen.findByRole("tabpanel", { name: /^要你处理/ });
  // The panel requests its sections from an effect; wait for it under load.
  await waitFor(() =>
    expect(needsYouSection).toHaveBeenCalledWith("p-1", "decisions", undefined),
  );
  fireEvent.click(tab("知会"));
  await screen.findByText(/没有需要你处理的事/);
  summary = {
    ...counts,
    tabs: { ...counts.tabs, later: { count: 0, attention: 0 } },
  };
  view.rerender(<NeedsYouPage client={client} projectId="p-1" revision={1} />);
  await waitFor(() => expect(tab("要你处理").textContent).toContain("2"));
  expect(tab("知会").getAttribute("aria-selected")).toBe("true");
  cleanup();
  summary = {
    ...blankCounts,
    tabs: { ...blankCounts.tabs, notices: { count: 2, attention: 0 } },
  };
  render(<NeedsYouPage client={client} projectId="p-1" />);
  await waitFor(() =>
    expect(tab("知会").getAttribute("aria-selected")).toBe("true"),
  );
  expect(tab("知会").textContent).toBe("知会2");
});

test("late section responses cannot replace another tab or another project", async () => {
  let finish: (page: NeedsPage) => void = () => {};
  const client = fakeClient({
    needsYouCounts: async () => counts,
    needsYouSection: async (project, section) =>
      project === "p-1" && section === "decisions"
        ? new Promise<NeedsPage>((resolve) => {
            finish = resolve;
          })
        : section === "notices"
          ? {
              ...empty,
              notices: [
                {
                  id: "n-1",
                  kind: "decision",
                  source: "pm",
                  resolved_by: "pm",
                  card_id: null,
                  decision_id: null,
                  question: "新项目",
                  body: "知会正文",
                  option: "go",
                  proxy_authority: null,
                  at: "2026-01-01T00:00:00Z",
                  read: false,
                },
              ],
            }
          : section === "decisions"
            ? {
                ...decisionPage,
                decisions: [{ ...decision, question: "新项目" }],
              }
            : empty,
  });
  const view = render(<NeedsYouPage client={client} projectId="p-1" />);
  await screen.findByRole("tabpanel", { name: /^要你处理/ });
  fireEvent.click(tab("知会"));
  await screen.findByText("新项目");
  await act(async () => finish(decisionPage));
  expect(screen.queryByRole("heading", { name: "选择方案" })).toBeNull();
  fireEvent.click(tab("要你处理"));
  view.rerender(<NeedsYouPage client={client} projectId="p-2" />);
  await screen.findByText("新项目");
  await act(async () => finish(decisionPage));
  expect(screen.queryByRole("heading", { name: "选择方案" })).toBeNull();
});

test("count failures do not fetch details and panel failures can be retried without a full read", async () => {
  const needsYouCounts = vi
    .fn()
    .mockRejectedValueOnce(new Error("计数离线"))
    .mockResolvedValue(blankCounts);
  const needsYouSection = vi
    .fn()
    .mockRejectedValueOnce(new Error("内容离线"))
    .mockResolvedValue(empty);
  const needsYou = vi.fn().mockRejectedValue(new Error("no full read"));
  render(
    <NeedsYouPage
      client={fakeClient({ needsYou, needsYouCounts, needsYouSection })}
      projectId="p-1"
    />,
  );
  await screen.findByText("计数离线");
  expect(needsYouSection).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  await screen.findByText("内容离线");
  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  await screen.findByText(/没有需要你处理的事/);
  // Three section reads per attempt; one failed section fails the panel.
  expect(needsYouSection).toHaveBeenCalledTimes(6);
  expect(needsYou).not.toHaveBeenCalled();
});

test("the HTTP client uses separate count and section URLs", async () => {
  const fetcher = vi.fn(
    async (url: RequestInfo | URL) =>
      new Response(
        JSON.stringify(String(url).endsWith("/counts") ? blankCounts : empty),
      ),
  );
  render(
    <NeedsYouPage
      client={new HttpCardiganClient(fetcher as typeof fetch)}
      projectId="p/a"
    />,
  );
  await screen.findByText(/没有需要你处理的事/);
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
    "/api/projects/p%2Fa/needs-you/counts",
    "/api/projects/p%2Fa/needs-you?section=decisions",
    "/api/projects/p%2Fa/needs-you?section=merges",
    "/api/projects/p%2Fa/needs-you?section=actions",
  ]);
});

test("C-1038: the merged sections keep every list and banner once", () => {
  const merged = mergeNeedsPages([
    {
      ...decisionPage,
      auto_merge_pause: { paused: true, waiting_count: 2 },
      viewer_role: "member",
    },
    {
      ...empty,
      auto_merge_pause: { paused: true, waiting_count: 2 },
      waiting_merge_checks_count: 1,
      pm_held_merges: [{ ...decision, id: "Q-2" }],
    },
    { ...actionPage, waiting_merge_checks_count: 0 },
  ]);
  expect(merged.decisions.map((q) => q.id)).toEqual(["Q-1"]);
  expect(merged.pm_held_merges?.map((q) => q.id)).toEqual(["Q-2"]);
  expect(merged.human_actions.map((a) => a.id)).toEqual(["H-1"]);
  expect(merged.auto_merge_pause).toEqual({ paused: true, waiting_count: 2 });
  expect(merged.viewer_role).toBe("member");
  expect(merged.waiting_merge_checks_count).toBe(1);
  // Every section repeats the page-wide memory confirmations; keep one copy.
  const memory = [{ key: "ui/submit", revision: 1 }];
  expect(
    (
      mergeNeedsPages(
        [decisionPage, empty, actionPage].map((p) => ({
          ...p,
          memory_confirmations: memory,
        })),
      ) as NeedsPage & { memory_confirmations?: unknown }
    ).memory_confirmations,
  ).toEqual(memory);
});

test.each([
  ["auto_merge", "merge", "自动合并（auto_merge）"],
  ["timed_merge", "merge", "超时自动合并"],
  ["system", "decision", "系统"],
  ["system_merge", "merge", "系统自动合并"],
  ["pm", "decision", "PM 代拍"],
] as const)(
  "notice source %s uses the correct label",
  async (source, kind, label) => {
    const notice: NoticeView = {
      id: "n-1",
      kind,
      source,
      resolved_by: source === "pm" ? "pm" : "system",
      card_id: null,
      decision_id: null,
      question: "",
      body: "合成知会",
      option: "merge",
      proxy_authority: null,
      at: "2026-01-01T00:00:00Z",
      read: false,
    };
    render(
      <NeedsYouPage
        client={fakeClient({
          needsYou: async () => ({ ...empty, notices: [notice] }),
        })}
        projectId="p-1"
      />,
    );
    const panel = await screen.findByRole("tabpanel", { name: /^知会/ });
    expect(await within(panel).findByText(label)).toBeTruthy();
    expect(within(panel).getByText("未读")).toBeTruthy();
    if (source !== "timed_merge")
      expect(within(panel).queryByText("超时自动合并")).toBeNull();
    if (source !== "pm")
      expect(within(panel).queryByText("PM 代拍")).toBeNull();
  },
);

test("C-499: provider notices never create work and disappear after a successful probe", async () => {
  let page: NeedsPage = {
    ...empty,
    provider_incidents: [{ profile: "relay", paused: false }],
  };
  const client = fakeClient({ needsYou: async () => page });
  const view = render(<NeedsYouPage client={client} projectId="p-1" />);
  const panel = await screen.findByRole("tabpanel", { name: /^要你处理/ });
  await within(panel).findByText("模型服务不可用：relay（等待重试）");
  const noWork = () => {
    expect(tab("要你处理").textContent).toBe("要你处理0");
    expect(screen.queryByText(/件事等你处理/)).toBeNull();
    expect(within(panel).getByText("没有需要你处理的事")).toBeTruthy();
  };
  noWork();
  page = { ...empty, provider_incidents: [{ profile: "relay", paused: true }] };
  view.rerender(<NeedsYouPage client={client} projectId="p-1" revision={1} />);
  await within(panel).findByText("模型服务不可用：relay（已暂停派发）");
  noWork();
  page = empty;
  view.rerender(<NeedsYouPage client={client} projectId="p-1" revision={2} />);
  await waitFor(() =>
    expect(within(panel).queryByText(/模型服务不可用/)).toBeNull(),
  );
  noWork();
});
