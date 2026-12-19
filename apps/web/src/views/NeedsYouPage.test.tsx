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
import { installLayoutStyles } from "../../test-support/layout.js";
import { App } from "../App.js";
import {
  ApiError,
  type CardiganClient,
  type NeedsDecision,
  type NeedsPage,
  type NoticesPage,
  type NoticeView,
  type UploadAttachmentInput,
} from "../api.js";
import { changeControl } from "../testing/controls.js";
import { chooseFiles, dropFiles, pasteFiles } from "../testing/files.js";
import { attachment, fakeClient } from "../testing/fixtures.js";
import { menuItems, selectMenu } from "../testing/menu.js";
import { writeFailures } from "../testing/write-errors.js";
import { clearMergeQuoteDrafts } from "./merge-quote-draft.js";
import { NeedsYouPanel as NeedsYouPage } from "./NeedsYouPage.js";

const q = (overrides: Partial<NeedsDecision> = {}): NeedsDecision => ({
  id: "Q-1",
  question: "要发布吗？",
  context: "发布前的背景",
  why: "等待合并确认",
  status: "open",
  blocking: true,
  decider: "human",
  card_id: "C-1",
  affected_cards: ["C-1"],
  options: [
    { key: "merge", description: "合并", impact: "更新基线" },
    { key: "hold", description: "暂缓", impact: "保留工作树" },
  ],
  recommended: "merge",
  waited_ms: 120000,
  trigger: "merge_confirmation",
  category: "general",
  assignment_id: null,
  related_cards: [{ id: "C-1", title: "发布卡" }],
  merge_confirmation: null,
  ...overrides,
});
const merge = (overrides: Partial<NeedsDecision> = {}): NeedsDecision =>
  q({
    id: "Q-3",
    question: "Merge C-2 into main?",
    trigger: "merge_confirmation",
    why: "确认合并",
    merge_confirmation: {
      blockers: [],
      completion: {
        id: "D-9",
        work_item_id: "W-1",
        summary: "全部验收通过",
        subject: { kind: "git_head", value: "abcdef123456" },
      },
      deliveries: [
        {
          id: "D-8",
          work_item_id: "W-1",
          work_item_title: "实现",
          subject: { kind: "git_head", value: "abcdef123456" },
          summary: "增加 --json 输出",
        },
      ],
      reviews: [
        {
          id: "V-1",
          delivery_id: "D-8",
          work_item_id: "W-2",
          work_item_title: "代码审核",
          role_id: "reviewer",
          kind: "code",
          verdict: "pass",
          target_sha: "abcdef123456",
          issues: [],
        },
      ],
      known_gaps: [{ description: "Windows 未覆盖" }],
    },
    ...overrides,
  });
const page = (decisions = [q()]): NeedsPage => ({
  decisions,
  human_actions: [
    {
      id: "H-1",
      card_id: "C-1",
      why: "需要连接设备",
      instructions: "连接后运行 **检查**。",
      expected_return: "连接结果",
      due: null,
      waited_ms: 300000,
      blocked_work_items: [],
    },
  ],
  incidents: [],
});

test("pending merge checks show a count without adding a human task, then refresh after passing", async () => {
  let data: NeedsPage = {
    ...page([]),
    human_actions: [],
    waiting_merge_checks_count: 2,
    waiting_merge_check_items: [
      { decision_id: "Q-5", card_id: "C-4", check_status: "running" },
      { decision_id: "Q-6", card_id: null, check_status: null },
    ],
  };
  const client = fakeClient({ needsYou: async () => data });
  const view = render(
    <NeedsYouPage client={client} projectId="p-1" revision={0} />,
  );
  expect(
    await screen.findByText(
      "还有 2 条合并确认的检查在排队或运行中，检查结束后会出现在这里；也可以先到卡片详情处理：",
    ),
  ).toBeTruthy();
  // C-171: each counted confirmation links to its decision on the card.
  const list = within(screen.getByRole("list", { name: "等检查的合并确认" }));
  expect(
    list.getByRole("link", { name: "C-4 · Q-5" }).getAttribute("href"),
  ).toBe("#/p/p-1/cards/C-4?at=decision-Q-5");
  expect(list.getByText("（运行中）")).toBeTruthy();
  expect(list.getByText("Q-6")).toBeTruthy();
  expect(list.getAllByRole("link")).toHaveLength(1);
  expect(screen.queryByRole("region", { name: "要你处理" })).toBeNull();
  expect(screen.getByText(/没有需要你处理的事/)).toBeTruthy();
  data = {
    ...page([merge()]),
    waiting_merge_checks_count: 0,
    waiting_merge_check_items: [],
  };
  view.rerender(<NeedsYouPage client={client} projectId="p-1" revision={1} />);
  expect(await screen.findByRole("region", { name: "要你处理" })).toBeTruthy();
  expect(screen.queryByText(/排队或运行中/)).toBeNull();
});

test("C-171: a failed human merge check is listed with return, hold and recheck", async () => {
  const failed = merge({
    affected_cards: ["C-1", "C-2"],
    affected_card_views: [{ id: "C-2", title: "受影响卡", status: "review" }],
  });
  if (!failed.merge_confirmation) throw new Error("Missing fixture");
  render(
    <NeedsYouPage
      projectId="p-1"
      client={fakeClient({
        needsYou: async () => ({
          ...page([
            {
              ...failed,
              merge_confirmation: {
                ...failed.merge_confirmation,
                merge_gate_enabled: true,
                blockers: ["合并检查：未通过"],
                merge_check: {
                  status: "failed",
                  attempt_id: "a-1",
                  completion_id: "D-9",
                  checks: [],
                  updated_at: new Date().toISOString(),
                },
              },
            },
          ]),
          human_actions: [],
          waiting_merge_checks_count: 0,
          waiting_merge_check_items: [],
        }),
      })}
    />,
  );
  const group = within(await screen.findByRole("region", { name: "要你处理" }));
  const article = within(group.getByRole("article", { name: "合并确认 Q-3" }));
  expect(
    within(article.getByRole("region", { name: "Q-3 状态" })).getByText(
      "未通过",
    ),
  ).toBeTruthy();
  expect(article.getAllByText(/合并检查：未通过/).length).toBeGreaterThan(0);
  // C-1037: one main button; the rest of the actions are in ⋯.
  const main = article.getByRole("button", { name: "确认合并", exact: true });
  expect(main.hasAttribute("disabled")).toBe(true);
  expect(
    article.getByRole("status", { name: "合并前置条件" }).textContent,
  ).toBe("还不能合并：合并检查：未通过");
  expect(main.getAttribute("aria-describedby")).toBe(
    article.getByRole("status", { name: "合并前置条件" }).id,
  );
  expect(await menuItems(/^更多合并操作$/, group.getByRole("article"))).toEqual(
    ["重新检查", "暂不合并…", "退回修改…", "其他（自己填写）…", "仍要合并…"],
  );
  expect(
    within(article.getByRole("list", { name: "影响的卡片" }))
      .getByRole("link", { name: /C-2 受影响卡 审核中/ })
      .getAttribute("href"),
  ).toBe("#/p/p-1/cards/C-2");
  expect(screen.queryByText(/排队或运行中/)).toBeNull();
});
test.each([null, "merge_confirmation"])(
  "C-133: %s separates the owning card from affected cards and refreshes their status",
  async (trigger) => {
    const affected = [
      { id: "C-1", title: "所属卡", status: "in_progress" },
      { id: "C-2", title: "标题很长的受影响卡片", status: "review" },
      { id: "C-3", title: "另一张卡", status: "done" },
    ];
    let data = page([
      q({
        trigger,
        affected_cards: affected.map((c) => c.id),
        affected_card_views: affected,
        related_cards: affected,
      }),
    ]);
    const client = fakeClient({ needsYou: async () => data });
    const view = render(
      <NeedsYouPage client={client} projectId="p-1" revision={0} />,
    );
    const row = within(await screen.findByRole("list", { name: "影响的卡片" }));
    expect(row.getAllByRole("link")).toHaveLength(2);
    expect(row.queryByText("C-1")).toBeNull();
    expect(
      row
        .getByRole("link", { name: /C-2 标题很长的受影响卡片 审核中/ })
        .getAttribute("href"),
    ).toBe("#/p/p-1/cards/C-2");
    expect(row.getByText("已完成")).toBeTruthy();
    // C-459: the owning card leads the row; affected cards stay in details.
    const ids = document.querySelector("[data-needs-row-ids]");
    expect(ids?.textContent).toContain("C-1");
    expect(ids?.textContent).not.toContain("C-2");
    data = page([
      q({
        trigger,
        affected_cards: ["C-2"],
        affected_card_views: [{ id: "C-2", title: "新标题", status: "done" }],
      }),
    ]);
    view.rerender(
      <NeedsYouPage client={client} projectId="p-1" revision={1} />,
    );
    expect(
      await screen.findByRole("link", { name: /C-2 新标题 已完成/ }),
    ).toBeTruthy();
  },
);

test.each([[], ["C-1"]].map((ids) => ({ ids })))(
  "C-133: no impact row for $ids",
  async ({ ids }) => {
    render(
      <NeedsYouPage
        projectId="p-1"
        client={fakeClient({
          needsYou: async () =>
            page([
              q({
                affected_cards: ids,
                affected_card_views: ids.map((id) => ({
                  id,
                  title: "所属卡",
                  status: "in_progress",
                })),
              }),
            ]),
        })}
      />,
    );
    await screen.findByRole("article", { name: "合并确认 Q-1" });
    expect(screen.queryByRole("list", { name: "影响的卡片" })).toBeNull();
    expect(screen.getByRole("link", { name: "C-1 发布卡" })).toBeTruthy();
  },
);
afterEach(() => {
  cleanup();
  clearMergeQuoteDrafts();
  vi.useRealTimers();
  window.location.hash = "";
});

test.each(
  writeFailures.flatMap((failure) =>
    ["decision", "comment", "action"].map((operation) => ({
      ...failure,
      operation,
    })),
  ),
)(
  "$operation shows the right write failure for $label",
  async ({ operation, error, uncertain, reason }) => {
    const fail = async () => {
      throw error;
    };
    render(
      <NeedsYouPage
        client={fakeClient({
          needsYou: async () => page([q({ trigger: null })]),
          recordDecision: fail,
          decisionComment: fail,
          completeAction: fail,
        })}
        projectId="p-1"
      />,
    );
    await screen.findByRole("article", { name: "执行 H-1" });
    if (operation === "action") {
      changeControl(screen.getByLabelText("H-1 执行结果"), {
        target: { value: "已完成" },
      });
      fireEvent.click(screen.getByRole("button", { name: "确认已完成" }));
    } else if (operation === "comment") {
      fireEvent.click(screen.getByRole("button", { name: "要求补充信息" }));
    } else {
      fireEvent.click(screen.getByRole("radio", { name: /合并/u }));
      fireEvent.click(screen.getByRole("button", { name: "按所选拍板" }));
    }
    const alert = await screen.findByRole("alert");
    expect(alert.textContent?.includes("可能已经成功")).toBe(uncertain);
    // C-917: a decision answered meanwhile asks for a refresh by name.
    expect(alert.textContent).toContain(
      operation !== "action" &&
        error instanceof ApiError &&
        error.code === "illegal_transition"
        ? "这条拍板已经处理过了，请刷新后查看。"
        : reason,
    );
  },
);

test("C-1038: 要你处理 lists all three sections in one list, most urgent first", async () => {
  const data = page([
    q({ id: "Q-4", trigger: null, blocking: false, why: "普通拍板" }),
    merge({ id: "Q-3", blocking: true, waited_ms: 60_000 }),
    q({ id: "Q-1", trigger: null, blocking: true, why: "阻塞拍板" }),
    q({
      id: "Q-2",
      trigger: null,
      blocking: false,
      category: "permission",
      why: "权限确认",
      waited_ms: 600_000,
    }),
    q({
      id: "Q-6",
      trigger: null,
      blocking: false,
      why: "已拍板，待落实",
      waited_ms: 900_000,
      followup_notice: true,
    } as Partial<NeedsDecision>),
  ]);
  const action = data.human_actions[0];
  if (!action) throw new Error("Missing fixture");
  data.human_actions = [
    action,
    {
      ...action,
      id: "H-2",
      why: "解锁设备",
      waited_ms: 1_000,
      blocked_work_items: ["W-1"],
    },
  ];
  data.incidents = [
    {
      id: "A-3",
      role_id: "coder",
      runtime_state: "lost",
      waited_ms: 1_000,
      card_id: "C-1",
      disconnected_at: "2026-01-01T00:00:00.000Z",
      lost_at: "2026-01-01T00:05:00.000Z",
      last_run: null,
    },
  ];
  render(
    <NeedsYouPage
      client={fakeClient({ needsYou: async () => data })}
      projectId="p-1"
    />,
  );
  await screen.findByRole("article", { name: "拍板 Q-1" });
  const list = screen.getByRole("region", { name: "要你处理" });
  expect(list.querySelector("header > h2")?.textContent).toBe("要你处理（8）");
  // Anomalies; then what blocks work, longest wait first (Q-1 2 min, Q-3
  // 1 min, H-2 1 s); then the rest by wait (Q-2 10 min, H-1 5 min, Q-4
  // 2 min); follow-ups last.
  expect(
    within(list)
      .getAllByRole("article")
      .map((row) => row.getAttribute("aria-label")),
  ).toEqual([
    "运行异常 A-3",
    "拍板 Q-1",
    "合并确认 Q-3",
    "执行 H-2",
    "拍板 Q-2",
    "执行 H-1",
    "拍板 Q-4",
    "拍板落实 Q-6",
  ]);
  for (const name of [
    "运行异常",
    "阻塞拍板",
    "合并确认",
    "其他拍板",
    "待你执行",
  ])
    expect(screen.queryByRole("region", { name })).toBeNull();
});

test("decision cards collapse the background, do not preselect an option and expose the impact", async () => {
  const data = page([
    q({
      id: "Q-1",
      trigger: null,
      context: "这是需要折叠的完整背景。",
      options: [
        { key: "a", description: "方案 A", impact: "影响 A" },
        { key: "b", description: "方案 B", impact: "影响 B" },
      ],
      recommended: "a",
    }),
  ]);
  render(
    <NeedsYouPage
      client={fakeClient({ needsYou: async () => data })}
      projectId="p-1"
    />,
  );
  const card = await screen.findByRole("article", { name: "拍板 Q-1" });
  expect(within(card).getAllByText("要发布吗？")).toHaveLength(1);
  expect(within(card).queryByText("待拍板")).toBeNull();
  expect(within(card).queryByText("等待合并确认")).toBeNull();
  expect(screen.getByText("这是需要折叠的完整背景。")).toBeTruthy();
  const background = within(card).getByText("详细信息").closest("details");
  expect(background?.open).toBe(false);
  const radios = within(card).getAllByRole("radio");
  expect(radios).toHaveLength(3);
  expect((radios[2] as HTMLInputElement).value).toBe("_other");
  for (const radio of radios)
    expect((radio as HTMLInputElement).checked).toBe(false);
  expect(within(card).getByText("推荐")).toBeTruthy();
  expect(within(card).getByText("影响 A")).toBeTruthy();
  // C-810: options read by their names; the stored keys are not shown.
  expect(within(card).queryByText("a")).toBeNull();
  const submit = within(card).getByRole("button", { name: "按所选拍板" });
  expect((submit as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(radios[1] as HTMLInputElement);
  expect((submit as HTMLButtonElement).disabled).toBe(false);
});

test("C-95: referenced images show as thumbnails that open the lightbox; other files are download links", async () => {
  const file = (id: string, mime: string, name: string) =>
    attachment({
      id,
      original_filename: name,
      mime,
      inline: mime.startsWith("image/"),
      download_path: `/api/projects/p-1/attachments/${id}`,
      thumbnail_path: mime.startsWith("image/")
        ? `/api/projects/p-1/attachments/${id}/thumbnail`
        : null,
    });
  const data = page([
    q({
      id: "Q-1",
      trigger: null,
      attachments: [
        file("F-2", "application/pdf", "spec.pdf"),
        file("F-1", "image/png", "before.png"),
      ],
    }),
    q({ id: "Q-2", trigger: null, question: "不带附件" }),
  ]);
  render(
    <NeedsYouPage
      client={fakeClient({ needsYou: async () => data })}
      projectId="p-1"
    />,
  );
  const card = await screen.findByRole("article", { name: "拍板 Q-1" });
  const list = within(card).getByRole("list", { name: "拍板附件" });
  // C-820: images first, then other files, each one shared attachment tile.
  const items = within(list).getAllByRole("listitem");
  expect(items.map((li) => li.dataset.attachmentId)).toEqual(["F-1", "F-2"]);
  expect(items[1]?.textContent).toContain("PDF");
  const link = within(list).getByRole("link", { name: "下载 spec.pdf" });
  expect(link.getAttribute("href")).toBe("/api/projects/p-1/attachments/F-2");
  expect(link.hasAttribute("download")).toBe(true);
  const thumb = within(list).getByRole("button", { name: "预览 before.png" });
  // C-540: the thumbnail is the small rendition; the lightbox opens the original.
  expect(within(thumb).getByRole("img").getAttribute("src")).toBe(
    "/api/projects/p-1/attachments/F-1/thumbnail",
  );
  const plain = screen.getByRole("article", { name: "拍板 Q-2" });
  expect(within(plain).queryByRole("list", { name: "拍板附件" })).toBeNull();
  fireEvent.click(thumb);
  const dialog = await screen.findByRole("dialog");
  const original = within(dialog).getByRole("img", { name: "附件 before.png" });
  // C-830: the preview image sits in the zoomable viewport.
  expect(original.closest("[data-lightbox-blank]")).not.toBeNull();
  expect(original.getAttribute("src")).toBe(
    "/api/projects/p-1/attachments/F-1",
  );
});

test("C-95: merge confirmations show the completion request's attachments", async () => {
  const data = page([
    merge({
      attachments: [attachment({ id: "F-7", original_filename: "after.png" })],
    }),
  ]);
  render(
    <NeedsYouPage
      client={fakeClient({ needsYou: async () => data })}
      projectId="p-1"
    />,
  );
  const card = await screen.findByRole("article", { name: "合并确认 Q-3" });
  expect(
    within(within(card).getByRole("list", { name: "拍板附件" })).getByRole(
      "button",
      { name: "预览 after.png" },
    ),
  ).toBeTruthy();
});

test.each(["approve", "reject", "merge", "keep", "force_clean"])(
  "submits %s with the exact quote and reloads Needs You",
  async (option) => {
    const data = page([
      q({
        recommended: option,
        options: [{ key: option, description: option, impact: "结果" }],
        trigger:
          option.includes("clean") || option === "keep"
            ? "worktree_cleanup"
            : null,
        assignment_id: "A-1",
      }),
    ]);
    const recordDecision = vi.fn().mockResolvedValue(undefined),
      needsYou = vi
        .fn()
        .mockResolvedValueOnce(data)
        .mockResolvedValue({ decisions: [], human_actions: [], incidents: [] });
    render(
      <NeedsYouPage
        client={fakeClient({ needsYou, recordDecision })}
        projectId="p-1"
      />,
    );
    await screen.findByRole("article", { name: "拍板 Q-1" });
    fireEvent.click(screen.getAllByRole("radio")[0] as HTMLElement);
    changeControl(screen.getByLabelText("Q-1 原话或补充说明"), {
      target: { value: "  我选这个  " },
    });
    fireEvent.click(screen.getByRole("button", { name: "按所选拍板" }));
    await screen.findByText("没有需要你处理的事");
    expect(recordDecision).toHaveBeenCalledWith(
      "p-1",
      "Q-1",
      option,
      "  我选这个  ",
      expect.any(String),
    );
    expect(needsYou).toHaveBeenCalledTimes(2);
  },
);

test.each([
  null,
  "review_limit",
  "worktree_cleanup",
  "accepted_delivery_rework",
  "completion_review",
] as const)(
  "C-682: %s decisions end with 其他, which needs the owner's words and records them as-is",
  async (trigger) => {
    const recordDecision = vi.fn().mockResolvedValue(undefined);
    render(
      <NeedsYouPage
        client={fakeClient({
          needsYou: vi.fn().mockResolvedValue(
            page([
              q({
                trigger,
                options: [{ key: "go", description: "继续", impact: "结果" }],
                recommended: "go",
              }),
            ]),
          ),
          recordDecision,
        })}
        projectId="p-1"
      />,
    );
    const card = await screen.findByRole("article", { name: "拍板 Q-1" });
    const radios = within(card).getAllByRole("radio");
    expect(radios.map((r) => (r as HTMLInputElement).value)).toEqual([
      "go",
      "_other",
    ]);
    fireEvent.click(radios[1] as HTMLElement);
    expect(within(card).getByText("其他（自己填写）")).toBeTruthy();
    fireEvent.click(within(card).getByRole("button", { name: "按所选拍板" }));
    expect(recordDecision).not.toHaveBeenCalled();
    changeControl(within(card).getByLabelText("Q-1 原话或补充说明"), {
      target: { value: "把仓库转为公开" },
    });
    fireEvent.click(within(card).getByRole("button", { name: "按所选拍板" }));
    await waitFor(() =>
      expect(recordDecision).toHaveBeenCalledWith(
        "p-1",
        "Q-1",
        "_other",
        "把仓库转为公开",
        expect.any(String),
      ),
    );
  },
);

test("C-682: merge confirmations offer 其他 with required words and never merge", async () => {
  const recordDecision = vi.fn().mockResolvedValue(undefined);
  render(
    <NeedsYouPage
      client={fakeClient({
        needsYou: vi.fn().mockResolvedValue(page([merge()])),
        recordDecision,
      })}
      projectId="p-1"
    />,
  );
  await screen.findByRole("article", { name: "合并确认 Q-3" });
  await selectMenu(/^更多合并操作$/, "其他（自己填写）…");
  const form = await screen.findByRole("form", {
    name: "Q-3 其他（自己填写）",
  });
  const submit = within(form).getByRole("button", { name: "提交" });
  expect((submit as HTMLButtonElement).disabled).toBe(true);
  changeControl(within(form).getByLabelText("Q-3 其他决定"), {
    target: { value: "先别合并，等我和客户确认" },
  });
  fireEvent.click(submit);
  await waitFor(() =>
    expect(recordDecision).toHaveBeenCalledWith(
      "p-1",
      "Q-3",
      "_other",
      "先别合并，等我和客户确认",
      expect.any(String),
    ),
  );
  expect(recordDecision).not.toHaveBeenCalledWith(
    "p-1",
    "Q-3",
    "merge",
    expect.anything(),
    expect.anything(),
  );
});

test.each([
  {
    state: "ready",
    decision: () => merge(),
    main: "确认合并",
    disabled: false,
    items: ["暂不合并…", "退回修改…", "其他（自己填写）…"],
  },
  {
    state: "failed check",
    decision: () => {
      const failed = merge();
      if (!failed.merge_confirmation) throw new Error("Missing fixture");
      return {
        ...failed,
        merge_confirmation: {
          ...failed.merge_confirmation,
          merge_gate_enabled: true,
          blockers: ["合并检查：未通过"],
          merge_check: {
            status: "failed" as const,
            attempt_id: "a-1",
            completion_id: "D-9",
            checks: [],
            updated_at: "2026-01-01T00:00:00.000Z",
          },
        },
      };
    },
    main: "确认合并",
    disabled: true,
    items: [
      "重新检查",
      "暂不合并…",
      "退回修改…",
      "其他（自己填写）…",
      "仍要合并…",
    ],
  },
  {
    state: "fresh suggestion",
    decision: () =>
      merge({
        suggestion: {
          option: "merge",
          rationale: "检查通过",
          stale: false,
          version: 1,
          by: "assignment:A-2",
          at: "2026-01-01T00:00:00.000Z",
        },
      }),
    main: "按建议：确认合并",
    disabled: false,
    items: ["确认合并", "暂不合并…", "退回修改…", "其他（自己填写）…"],
  },
  {
    state: "confirmed",
    decision: () => merge({ status: "resolved" }),
    main: "退回修改",
    disabled: false,
    items: null,
  },
])(
  "C-1037: a $state merge confirmation shows one main button and keeps every other action in ⋯",
  async ({ decision, main, disabled, items }) => {
    render(
      <NeedsYouPage
        client={fakeClient({ needsYou: async () => page([decision()]) })}
        projectId="p-1"
      />,
    );
    const article = await screen.findByRole("article", {
      name: "合并确认 Q-3",
    });
    const form = within(article).getByRole("form", { name: "合并处理操作" });
    expect(
      within(form)
        .getAllByRole("button")
        .map(
          (button) => button.getAttribute("aria-label") ?? button.textContent,
        ),
    ).toEqual(items ? [main, "更多合并操作"] : [main]);
    const button = within(form).getByRole("button", { name: main });
    expect(button.className).toContain("ui-button-emphasis");
    expect(button.hasAttribute("disabled")).toBe(disabled);
    if (items)
      expect(await menuItems(/^更多合并操作$/, article)).toEqual(items);
  },
);

test("C-1037: an unsent 补充说明 survives leaving Needs You and is dropped once merged", async () => {
  const recordDecision = vi.fn().mockResolvedValue(undefined);
  const client = fakeClient({
    needsYou: async () => page([merge()]),
    recordDecision,
  });
  const first = render(<NeedsYouPage client={client} projectId="p-1" />);
  changeControl(await screen.findByLabelText("Q-3 原话或补充说明"), {
    target: { value: "合并后通知设计" },
  });
  first.unmount();
  const second = render(<NeedsYouPage client={client} projectId="p-1" />);
  const quote = (await screen.findByLabelText(
    "Q-3 原话或补充说明",
  )) as HTMLTextAreaElement;
  expect(quote.value).toBe("合并后通知设计");
  expect(quote.closest("details")?.open).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "确认合并" }));
  await waitFor(() =>
    expect(recordDecision).toHaveBeenCalledWith(
      "p-1",
      "Q-3",
      "merge",
      "合并后通知设计",
      expect.any(String),
    ),
  );
  second.unmount();
  render(<NeedsYouPage client={client} projectId="p-1" />);
  expect(
    (
      (await screen.findByLabelText(
        "Q-3 原话或补充说明",
      )) as HTMLTextAreaElement
    ).value,
  ).toBe("");
});

test("merge confirmation lists the deliveries, reviews and known gaps and records merge", async () => {
  const recordDecision = vi.fn().mockResolvedValue(undefined);
  render(
    <NeedsYouPage
      client={fakeClient({
        needsYou: async () => page([merge({ id: "Q-3" })]),
        recordDecision,
      })}
      projectId="p-1"
    />,
  );
  const card = await screen.findByRole("article", { name: "合并确认 Q-3" });
  expect(within(card).getByRole("heading", { level: 3 }).textContent).toBe(
    "确认把 C-2 合并到 main？",
  );
  const deliveries = within(card).getByRole("group", { name: "要合并的交付" });
  expect(deliveries.textContent).toContain("实现");
  expect(deliveries.textContent).toContain("增加 --json 输出");
  expect(deliveries.textContent).toContain("abcdef123456");
  expect(
    within(deliveries)
      .getByRole("link", { name: "查看改动" })
      .getAttribute("href"),
  ).toBe("#/p/p-1/cards/C-1?at=delivery-D-8");
  const reviews = within(card).getByRole("group", { name: "审核与验收" });
  expect(reviews.textContent).toContain("代码审核");
  expect(reviews.textContent).toContain("已通过");
  expect(
    within(card).getByRole("group", { name: "已知遗留" }).textContent,
  ).toContain("Windows 未覆盖");
  changeControl(within(card).getByLabelText("Q-3 原话或补充说明"), {
    target: { value: " 可以合并 " },
  });
  fireEvent.click(within(card).getByRole("button", { name: "确认合并" }));
  await waitFor(() =>
    expect(recordDecision).toHaveBeenCalledWith(
      "p-1",
      "Q-3",
      "merge",
      " 可以合并 ",
      expect.any(String),
    ),
  );
});

test.each([
  ["要求补充信息", "request_information"],
  ["请 PM 解释", "explain"],
] as const)("%s calls the decision-comment action", async (label, action) => {
  const decisionComment = vi.fn().mockResolvedValue(undefined);
  render(
    <NeedsYouPage
      client={fakeClient({
        needsYou: async () => page([q({ trigger: null })]),
        decisionComment,
      })}
      projectId="p-1"
    />,
  );
  await screen.findByLabelText("Q-1 原话或补充说明");
  changeControl(screen.getByLabelText("Q-1 原话或补充说明"), {
    target: { value: "请说明影响" },
  });
  fireEvent.click(screen.getByRole("button", { name: label }));
  await waitFor(() =>
    expect(decisionComment).toHaveBeenCalledWith(
      "p-1",
      "Q-1",
      action,
      "请说明影响",
      expect.any(String),
    ),
  );
});

test.each(["open", "resolved"])(
  "returning a %s merge requires a nonblank reason and submits the exact explanation",
  async (status) => {
    const recordDecision = vi.fn().mockResolvedValue(undefined);
    render(
      <NeedsYouPage
        client={fakeClient({
          needsYou: async () =>
            page([merge({ status, why: "合并检查失败或超时，可以退回修改" })]),
          recordDecision,
        })}
        projectId="p-1"
      />,
    );
    await screen.findByRole("article", { name: "合并确认 Q-3" });
    if (status === "resolved") {
      // C-1037: once confirmed, returning is the only action left.
      expect(screen.queryByRole("button", { name: "确认合并" })).toBeNull();
      expect(screen.queryByRole("button", { name: "更多合并操作" })).toBeNull();
      expect(screen.getByText("合并检查失败或超时，可以退回修改")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "退回修改" }));
    } else await selectMenu(/^更多合并操作$/, "退回修改…");
    const reason = await screen.findByLabelText("Q-3 退回原因");
    const submit = screen.getByRole("button", {
      name: "确认退回修改",
    }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    changeControl(reason, { target: { value: " \n " } });
    expect(submit.disabled).toBe(true);
    fireEvent.submit(submit.closest("form") as HTMLFormElement);
    expect(recordDecision).not.toHaveBeenCalled();
    changeControl(reason, { target: { value: " 请补齐空输入校验 " } });
    expect(submit.disabled).toBe(false);
    fireEvent.click(submit);
    await waitFor(() =>
      expect(recordDecision).toHaveBeenCalledWith(
        "p-1",
        "Q-3",
        "request_changes",
        " 请补齐空输入校验 ",
        expect.any(String),
      ),
    );
  },
);

test("hold requires a separate reason after cancelling the return form", async () => {
  const recordDecision = vi.fn().mockResolvedValue(undefined);
  render(
    <NeedsYouPage
      client={fakeClient({
        needsYou: async () => page([merge()]),
        recordDecision,
      })}
      projectId="p-1"
    />,
  );
  await screen.findByRole("article", { name: "合并确认 Q-3" });
  await selectMenu(/^更多合并操作$/, "退回修改…");
  fireEvent.click(await screen.findByRole("button", { name: "取消" }));
  await waitFor(() =>
    expect(screen.queryByLabelText("Q-3 退回原因")).toBeNull(),
  );
  expect(recordDecision).not.toHaveBeenCalled();
  await selectMenu(/^更多合并操作$/, "暂不合并…");
  await screen.findByLabelText("暂缓原因（必填）");
  expect(
    (screen.getByRole("button", { name: "登记暂缓" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
  changeControl(screen.getByLabelText("暂缓原因（必填）"), {
    target: { value: "等待核对" },
  });
  fireEvent.click(screen.getByRole("button", { name: "登记暂缓" }));
  await waitFor(() =>
    expect(recordDecision).toHaveBeenCalledWith(
      "p-1",
      "Q-3",
      "hold",
      "等待核对",
      expect.any(String),
      false,
      undefined,
    ),
  );
});

test("C-196: a hold over the cap names the settings label, not the preference key", async () => {
  const recordDecision = vi
    .fn()
    .mockRejectedValue(
      new ApiError(
        400,
        "validation_failed",
        "暂缓到期时间距现在不能超过 4320 分钟（merge-confirm-snooze-max）",
      ),
    );
  render(
    <NeedsYouPage
      client={fakeClient({
        needsYou: async () => page([merge()]),
        recordDecision,
      })}
      projectId="p-1"
    />,
  );
  await screen.findByRole("article", { name: "合并确认 Q-3" });
  await selectMenu(/^更多合并操作$/, "暂不合并…");
  changeControl(await screen.findByLabelText("暂缓原因（必填）"), {
    target: { value: "等待核对" },
  });
  fireEvent.click(screen.getByRole("button", { name: "登记暂缓" }));
  const alert = (await screen.findByRole("alert")).textContent ?? "";
  expect(alert).toContain(
    "暂缓到期时间距现在不能超过 4320 分钟（可请 PM 调整项目的合并确认最长暂缓时长）",
  );
  expect(alert).not.toContain("merge-confirm-snooze-max");
  expect(
    (screen.getByLabelText("暂缓原因（必填）") as HTMLTextAreaElement).value,
  ).toBe("等待核对");
});

test("execution results require text; errors preserve the draft for retry", async () => {
  const completeAction = vi
    .fn()
    .mockRejectedValueOnce(new Error("暂时失败"))
    .mockResolvedValue(undefined);
  render(
    <NeedsYouPage
      client={fakeClient({ needsYou: async () => page(), completeAction })}
      projectId="p-1"
    />,
  );
  const submit = await screen.findByRole("button", { name: "确认已完成" });
  expect((submit as HTMLButtonElement).disabled).toBe(true);
  changeControl(screen.getByLabelText("H-1 执行结果"), {
    target: { value: "设备已连接" },
  });
  fireEvent.click(submit);
  await screen.findByText("暂时失败");
  expect(
    (screen.getByLabelText("H-1 执行结果") as HTMLTextAreaElement).value,
  ).toBe("设备已连接");
  fireEvent.click(submit);
  await waitFor(() => expect(completeAction).toHaveBeenCalledTimes(2));
  expect(completeAction).toHaveBeenLastCalledWith(
    "p-1",
    "H-1",
    "设备已连接",
    expect.any(String),
  );
});

test("C-891: a quick result completes in one click; a refusal stays in the row for a retry", async () => {
  const data = page([]);
  const quick = [
    { key: "done", label: "已执行 /clear", text: "已在会话执行 /clear" },
    { key: "skip", label: "不需要", text: "会话已结束，不需要" },
  ];
  let completed = false;
  let release: (() => void) | undefined;
  const completeActionOption = vi
    .fn()
    .mockRejectedValueOnce(new Error("待办已被关闭"))
    .mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          release = () => {
            completed = true;
            resolve();
          };
        }),
    );
  const completeAction = vi.fn();
  const needsYou = vi.fn(async () => ({
    ...data,
    human_actions: completed
      ? []
      : data.human_actions.map((a) => ({ ...a, quick_results: quick })),
  }));
  render(
    <NeedsYouPage
      client={fakeClient({ needsYou, completeAction, completeActionOption })}
      projectId="p-1"
    />,
  );
  const row = await screen.findByRole("article", { name: "执行 H-1" });
  const option = within(row).getByRole("button", { name: "已执行 /clear H-1" });
  expect(option.textContent).toBe("已执行 /clear");
  expect(
    within(row).getByRole("button", { name: "不需要 H-1" }).textContent,
  ).toBe("不需要");
  // Above the result field; free text and “确认已完成” stay.
  const field = within(row).getByLabelText("H-1 执行结果");
  expect(
    option.compareDocumentPosition(field) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  expect(within(row).getByRole("button", { name: "确认已完成" })).toBeTruthy();
  // “处理” lands on the first option.
  fireEvent.click(within(row).getByRole("button", { name: "处理 H-1" }));
  await waitFor(() => expect(document.activeElement).toBe(option));

  fireEvent.click(option);
  expect(await within(row).findByText("待办已被关闭")).toBeTruthy();
  expect(completeActionOption).toHaveBeenCalledWith(
    "p-1",
    "H-1",
    "done",
    expect.any(String),
  );
  expect(screen.getByRole("article", { name: "执行 H-1" })).toBe(row);

  fireEvent.click(option);
  await waitFor(() => expect(completeActionOption).toHaveBeenCalledTimes(2));
  // One request at a time: every result control waits.
  for (const name of ["已执行 /clear H-1", "不需要 H-1"])
    expect(
      (within(row).getByRole("button", { name }) as HTMLButtonElement).disabled,
    ).toBe(true);
  fireEvent.click(option);
  expect(completeActionOption).toHaveBeenCalledTimes(2);
  // The retry reuses the request's idempotency key.
  expect(completeActionOption.mock.calls[1]?.[3]).toBe(
    completeActionOption.mock.calls[0]?.[3],
  );
  const reads = needsYou.mock.calls.length;
  // Still listed until the server answers; then the list is read again.
  expect(screen.getByRole("article", { name: "执行 H-1" })).toBeTruthy();
  await act(async () => release?.());
  await waitFor(() =>
    expect(screen.queryByRole("article", { name: "执行 H-1" })).toBeNull(),
  );
  expect(needsYou.mock.calls.length).toBeGreaterThan(reads);
  expect(completeAction).not.toHaveBeenCalled();
});

test("C-891: an action without quick results keeps only the result field", async () => {
  render(
    <NeedsYouPage
      client={fakeClient({ needsYou: async () => page([]) })}
      projectId="p-1"
    />,
  );
  const row = await screen.findByRole("article", { name: "执行 H-1" });
  const form = within(row).getByLabelText("H-1 执行结果").closest("form");
  expect(
    [...(form?.querySelectorAll("button") ?? [])].map((b) => b.textContent),
  ).toEqual(["上传附件", "确认已完成"]);
});

test("C-900: a quick result takes the written result and files along", async () => {
  const data = page([]);
  const uploads: UploadAttachmentInput[] = [];
  let finish: (() => void) | undefined;
  const completeActionOption = vi.fn().mockResolvedValue(undefined);
  render(
    <NeedsYouPage
      client={fakeClient({
        needsYou: async () => ({
          ...data,
          human_actions: data.human_actions.map((a) => ({
            ...a,
            quick_results: [{ key: "done", label: "已执行", text: "已执行" }],
          })),
        }),
        uploadAttachment: (_p, _c, input) =>
          new Promise((resolve) => {
            uploads.push(input);
            finish = () => resolve({ id: "F-5" });
          }),
        completeActionOption,
      })}
      projectId="p-1"
    />,
  );
  const row = await screen.findByRole("article", { name: "执行 H-1" });
  fireEvent.change(within(row).getByLabelText("H-1 执行结果"), {
    target: { value: "顺便清了缓存" },
  });
  chooseFiles(row, "H-1", new File(["x"], "after.png", { type: "image/png" }));
  const option = within(row).getByRole("button", {
    name: "已执行 H-1",
  }) as HTMLButtonElement;
  const submit = within(row).getByRole("button", {
    name: "确认已完成",
  }) as HTMLButtonElement;
  // Uploading: neither the option nor the form can be sent.
  await waitFor(() => expect(uploads).toHaveLength(1));
  expect(uploads[0]?.attach_to).toEqual({ kind: "human_action", id: "H-1" });
  expect(option.disabled).toBe(true);
  expect(submit.disabled).toBe(true);
  await act(async () => finish?.());
  await waitFor(() => expect(option.disabled).toBe(false));
  fireEvent.click(option);
  await waitFor(() =>
    expect(completeActionOption).toHaveBeenCalledWith(
      "p-1",
      "H-1",
      "done",
      expect.any(String),
      { supplement: "顺便清了缓存", attachments: ["F-5"] },
    ),
  );
});

test("C-900: the result form sends its files; a failed upload is retried on submit", async () => {
  let fail = true;
  const uploadAttachment = vi.fn(async () => {
    if (fail) {
      fail = false;
      throw new Error("网络中断");
    }
    return { id: "F-6" };
  });
  const completeAction = vi
    .fn()
    .mockRejectedValueOnce(new Error("待办已被关闭"))
    .mockResolvedValue(undefined);
  render(
    <NeedsYouPage
      client={fakeClient({
        needsYou: async () => page([]),
        uploadAttachment,
        completeAction,
      })}
      projectId="p-1"
    />,
  );
  const row = await screen.findByRole("article", { name: "执行 H-1" });
  fireEvent.change(within(row).getByLabelText("H-1 执行结果"), {
    target: { value: "已完成" },
  });
  chooseFiles(row, "H-1", new File(["x"], "proof.txt", { type: "text/plain" }));
  expect(await within(row).findByText(/proof\.txt：.*网络中断/u)).toBeTruthy();
  fireEvent.click(within(row).getByRole("button", { name: "确认已完成" }));
  // The refusal is shown in this row; the result and the file stay.
  expect(await within(row).findByText("待办已被关闭")).toBeTruthy();
  expect(
    (within(row).getByLabelText("H-1 执行结果") as HTMLTextAreaElement).value,
  ).toBe("已完成");
  expect(within(row).getByRole("list", { name: "H-1 的附件" })).toBeTruthy();
  fireEvent.click(within(row).getByRole("button", { name: "确认已完成" }));
  await waitFor(() => expect(completeAction).toHaveBeenCalledTimes(2));
  expect(completeAction).toHaveBeenLastCalledWith(
    "p-1",
    "H-1",
    "已完成",
    completeAction.mock.calls[0]?.[3],
    undefined,
    ["F-6"],
  );
  expect(uploadAttachment).toHaveBeenCalledTimes(2);
});

test.each(["false_alarm", "unconfirmed", "exited"])(
  "remote loss records %s separately from the note",
  async (verdict) => {
    const completeAction = vi.fn().mockResolvedValue(undefined);
    const data = page([]);
    render(
      <NeedsYouPage
        client={fakeClient({
          needsYou: async () => ({
            ...data,
            human_actions: data.human_actions.map((a) => ({
              ...a,
              requires_loss_conclusion: true,
            })),
          }),
          completeAction,
        })}
        projectId="p-1"
      />,
    );
    const choice = await screen.findByRole("combobox", {
      name: "H-1 失联结论",
    });
    changeControl(screen.getByLabelText("H-1 执行结果"), {
      target: { value: "已核对" },
    });
    fireEvent.click(screen.getByRole("button", { name: "确认已完成" }));
    expect(completeAction).not.toHaveBeenCalled();
    changeControl(choice, { target: { value: verdict } });
    fireEvent.click(
      screen.getByRole("button", {
        name: verdict === "unconfirmed" ? "记录核对结果" : "确认已完成",
      }),
    );
    await waitFor(() =>
      expect(completeAction).toHaveBeenCalledWith(
        "p-1",
        "H-1",
        "已核对",
        expect.any(String),
        verdict,
      ),
    );
  },
);

test("a reopened loss request shows the saved observation and still accepts a definite conclusion", async () => {
  const at = "2026-01-02T12:00:00.000Z";
  const data = page([]);
  let recorded = false;
  const completeAction = vi.fn(async () => {
    recorded = true;
  });
  const client = fakeClient({
    needsYou: async () => ({
      ...data,
      human_actions: data.human_actions.map((a) => ({
        ...a,
        requires_loss_conclusion: true,
        ...(recorded
          ? {
              last_loss_observation: { conclusion: "unconfirmed" as const, at },
            }
          : {}),
      })),
    }),
    completeAction,
  });
  const renderPage = () =>
    render(<NeedsYouPage client={client} projectId="p-1" />);
  const view = renderPage();
  const choice = await screen.findByRole("combobox", { name: "H-1 失联结论" });
  expect(screen.queryByText("已记录：无法确认")).toBeNull();
  changeControl(choice, { target: { value: "unconfirmed" } });
  changeControl(screen.getByLabelText("H-1 执行结果"), {
    target: { value: "仍无法连接" },
  });
  fireEvent.click(screen.getByRole("button", { name: "记录核对结果" }));
  await screen.findByText("已记录：无法确认");
  expect(
    (screen.getByRole("button", { name: "记录核对结果" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
  view.unmount();
  renderPage();
  await screen.findByText("已记录：无法确认");
  expect(
    screen
      .getByRole("article", { name: "执行 H-1" })
      .querySelector(`time[datetime="${at}"]`),
  ).not.toBeNull();
  changeControl(screen.getByRole("combobox", { name: "H-1 失联结论" }), {
    target: { value: "exited" },
  });
  changeControl(screen.getByLabelText("H-1 执行结果"), {
    target: { value: "已核实退出" },
  });
  fireEvent.click(screen.getByRole("button", { name: "确认已完成" }));
  await waitFor(() =>
    expect(completeAction).toHaveBeenLastCalledWith(
      "p-1",
      "H-1",
      "已核实退出",
      expect.any(String),
      "exited",
    ),
  );
});

test("handles loading, failed reads with retry, and empty data", async () => {
  let settle: (p: NeedsPage) => void = () => {};
  const needsYou = vi
    .fn<() => Promise<NeedsPage>>()
    .mockRejectedValueOnce(new Error("读取失败"))
    .mockImplementation(
      () =>
        new Promise((resolve) => {
          settle = resolve;
        }),
    );
  render(<NeedsYouPage client={fakeClient({ needsYou })} projectId="p-1" />);
  await screen.findByText("读取失败");
  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  expect(screen.getByText("正在加载…")).toBeTruthy();
  settle({ decisions: [], human_actions: [], incidents: [] });
  await screen.findByText("没有需要你处理的事");
});

test("project decisions explain unavailable comments; cleanup and lost runtimes show real commands", async () => {
  const data = page([
    q({ card_id: null, trigger: "worktree_cleanup", assignment_id: "A-2" }),
  ]);
  render(
    <NeedsYouPage
      client={fakeClient({
        needsYou: async () => ({
          ...data,
          incidents: [
            {
              id: "A-3",
              role_id: "coder",
              runtime_state: "lost",
              waited_ms: 60000,
              card_id: "C-1",
              disconnected_at: "2026-01-01T00:00:00.000Z",
              lost_at: "2026-01-01T00:05:00.000Z",
              last_run: {
                id: "R-9",
                assignment_id: "A-3",
                status: "unknown",
                kind: "followup",
                model: "fixture",
                role_version: 1,
                agent_cli_version: "1",
                summary: "等待恢复",
              },
            },
          ],
        }),
      })}
      projectId="p-1"
    />,
  );
  await screen.findByText("失联");
  expect(
    document
      .querySelector('time[datetime="2026-01-01T00:00:00.000Z"]')
      ?.getAttribute("title"),
  ).toContain("GMT");
  expect(screen.getByText("R-9").closest("p")?.textContent).toContain(
    "最近 Run：R-9",
  );
  expect(screen.queryByRole("button", { name: /^(接管|替换)/ })).toBeNull();
  expect(
    (screen.getByRole("button", { name: "要求补充信息" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
  expect(
    screen.getByText("cardigan worktree diff 'A-2' --project 'p-1'"),
  ).toBeTruthy();
  expect(
    screen.getByText("cardigan assignment attach 'A-3' --project 'p-1'"),
  ).toBeTruthy();
  const article = screen.getByRole("article", { name: "运行异常 A-3" });
  const incident = within(article);
  // No host_ops and no PM Office: the human must contact the platform owner.
  expect(article.textContent).toContain(
    "这个项目没有配置主机运维，不会自动恢复。",
  );
  expect(
    incident.getByText("需要你操作：请按下面的步骤联系平台负责人。"),
  ).toBeTruthy();
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });
  const operator = incident
    .getByText("主机操作员用")
    .closest("details") as HTMLDetailsElement;
  expect(operator.open).toBe(false);
  expect(
    within(operator).getByText(/需要在主机上、加载了运行环境的 shell 里执行/),
  ).toBeTruthy();
  for (const name of ["复制查看终端（只看不动）", "复制检查异常"])
    expect(incident.getByRole("button", { name }).closest("details")).toBe(
      operator,
    );
  fireEvent.click(
    incident.getByRole("button", { name: "复制查看终端（只看不动）" }),
  );
  await waitFor(() =>
    expect(writeText).toHaveBeenCalledWith(
      "cardigan assignment attach 'A-3' --project 'p-1'",
    ),
  );
  const summary = incident.getByText("需要接管输入？");
  const details = summary.closest("details") as HTMLDetailsElement;
  expect(details.open).toBe(false);
  expect(details).not.toBe(operator);
  expect(
    incident.getByRole("button", { name: "复制接管输入" }).closest("details"),
  ).toBe(details);
  fireEvent.click(summary);
  expect(details.open).toBe(true);
  // The warning comes before the command.
  expect(details.querySelector("summary + p")?.textContent).toBe(
    "接管会直接向 Agent 终端输入，可能打断它。只在 PM Office 或主机运维请你接管时使用。",
  );
  fireEvent.click(incident.getByRole("button", { name: "复制接管输入" }));
  await waitFor(() =>
    expect(writeText).toHaveBeenLastCalledWith(
      "cardigan assignment attach 'A-3' --project 'p-1' --interactive",
    ),
  );
});

const lostIncident = (waited_ms: number) => ({
  id: "A-3",
  role_id: "coder",
  runtime_state: "lost",
  waited_ms,
  card_id: "C-1",
  disconnected_at: "2026-01-01T00:00:00.000Z",
  lost_at: null,
  last_run: null,
});
const handling = {
  host_ops: {
    assignment_id: "A-90",
    name: "张良",
    mention: "张良",
    patrol_interval_ms: 30 * 60000,
  },
  pm_office: { assignment_id: "A-91", name: "王熙凤", mention: "A-91" },
  hc_session: "prod-hc",
};

test("C-153: with host_ops patrolling, a fresh incident tells the human to wait", async () => {
  render(
    <NeedsYouPage
      client={fakeClient({
        needsYou: async () => ({
          ...page([]),
          incident_handling: handling,
          incidents: [lostIncident(12 * 60000)],
        }),
      })}
      projectId="p-1"
    />,
  );
  const article = await screen.findByRole("article", {
    name: "运行异常 A-3",
  });
  const text = article.textContent ?? "";
  expect(text).toContain("这个 Agent 的运行环境失联了");
  expect(text).toContain(
    "主机运维 张良 每 30 分钟巡检一次，会自动取消、重排或重启卡住、失联的 Run。",
  );
  expect(within(article).getByText("你现在不需要操作。")).toBeTruthy();
  expect(text).toContain("已等待 12 分钟。超过 30 分钟仍未恢复时，请这样做：");
  const steps = [...article.querySelectorAll("ol.incident-steps > li")].map(
    (li) => li.textContent,
  );
  expect(steps).toEqual([
    "打开卡片 C-1。",
    "在卡片页底部的“评论正文”框里填写：@A-91 A-3 运行异常超过 30 分钟仍未恢复，请处理。",
    "点“发表评论”。",
    "等 PM Office（王熙凤）回复。只有 PM Office 或主机运维明确请你接管时，才展开下面的“需要接管输入？”。",
  ]);
  // C-153#3: commands carry the session registered in runtime.json.
  expect(
    within(article).getByText(
      "cardigan assignment attach 'A-3' --project 'p-1' --hc-session 'prod-hc'",
    ),
  ).toBeTruthy();
  expect(
    within(article).getByText(
      "cardigan assignment attach 'A-3' --project 'p-1' --hc-session 'prod-hc' --interactive",
    ),
  ).toBeTruthy();
  expect(text).toContain(
    "hc 会话 prod-hc 取自 server 登记的运行时（runtime.json）。",
  );
});

test("C-153: past the patrol interval the incident asks the human to act", async () => {
  render(
    <NeedsYouPage
      client={fakeClient({
        needsYou: async () => ({
          ...page([]),
          incident_handling: handling,
          incidents: [lostIncident(31 * 60000)],
        }),
      })}
      projectId="p-1"
    />,
  );
  const article = await screen.findByRole("article", {
    name: "运行异常 A-3",
  });
  expect(
    within(article).getByText(
      "需要你操作：请按下面的步骤联系 PM Office（王熙凤）。",
    ),
  ).toBeTruthy();
  expect(within(article).queryByText("你现在不需要操作。")).toBeNull();
  expect(article.textContent).toContain("已超过 30 分钟仍未恢复：");
});

test("C-153: without host_ops the incident points straight to PM Office", async () => {
  render(
    <NeedsYouPage
      client={fakeClient({
        needsYou: async () => ({
          ...page([]),
          incident_handling: {
            host_ops: null,
            pm_office: handling.pm_office,
            hc_session: null,
          },
          incidents: [lostIncident(60000)],
        }),
      })}
      projectId="p-1"
    />,
  );
  const article = await screen.findByRole("article", {
    name: "运行异常 A-3",
  });
  expect(article.textContent).toContain(
    "这个项目没有配置主机运维，不会自动恢复。",
  );
  expect(
    within(article).getByText(
      "需要你操作：请按下面的步骤联系 PM Office（王熙凤）。",
    ),
  ).toBeTruthy();
  expect(article.textContent).toContain("@A-91 A-3 运行异常仍未恢复，请处理。");
});

test("empty groups are not rendered", async () => {
  render(
    <NeedsYouPage
      client={fakeClient({ needsYou: async () => page([]) })}
      projectId="p-1"
    />,
  );
  await screen.findByRole("article", { name: "执行 H-1" });
  for (const name of ["交给张良", "待主机操作", "PM 代确认中的合并", "稍后"])
    expect(screen.queryByRole("region", { name })).toBeNull();
  expect(screen.getByRole("region", { name: "要你处理" })).toBeTruthy();
});

test("Needs You is reachable through the hash navigation and preserves project switching", async () => {
  window.location.hash = "#/p/p-1/needs-you";
  const needsYou = vi.fn(async (projectId: string) => ({
    ...page([
      q({
        id: projectId === "p-1" ? "Q-1" : "Q-2",
        question:
          projectId === "p-1"
            ? "First project decision"
            : "Second project decision",
      }),
    ]),
    human_actions: [],
  }));
  render(
    <App
      client={fakeClient({
        needsYou,
        projects: async () => [
          { id: "p-1", name: "First", created_at: "now" },
          { id: "p-2", name: "Second", created_at: "now" },
        ],
      })}
    />,
  );
  await screen.findByText("First project decision");
  expect(
    screen
      .getByRole("link", { name: "Needs You 1" })
      .getAttribute("aria-current"),
  ).toBe("page");
  changeControl(screen.getByLabelText("项目"), { target: { value: "p-2" } });
  // Automatic reads also carry the invalidation key used for shared reads.
  await waitFor(() =>
    expect(needsYou).toHaveBeenLastCalledWith("p-2", expect.any(String)),
  );
  expect(window.location.hash).toBe("#/p/p-2/needs-you");
  await screen.findByText("Second project decision");
  expect(screen.queryByText("First project decision")).toBeNull();

  changeControl(screen.getByLabelText("项目"), { target: { value: "p-1" } });
  await screen.findByText("First project decision");
  expect(needsYou).toHaveBeenLastCalledWith("p-1", expect.any(String));
  expect(window.location.hash).toBe("#/p/p-1/needs-you");
  expect(screen.queryByText("Second project decision")).toBeNull();
});

test("C-674: Needs You shows full numbers with the project code", async () => {
  window.location.hash = "#/p/sensen-godot/needs-you";
  render(
    <App
      client={fakeClient({
        needsYou: async () => ({
          ...page([q({ id: "Q-7", card_id: "C-34", trigger: null })]),
          human_actions: [],
        }),
        projects: async () => [
          {
            id: "sensen-godot",
            name: "Sensen",
            created_at: "now",
            code: "SEN",
          },
        ],
      })}
    />,
  );
  const card = await screen.findByRole("article", { name: "拍板 Q-7" });
  expect(within(card).getByText("SEN-Q-7")).toBeTruthy();
  expect(within(card).getAllByText("SEN-C-34").length).toBeGreaterThan(0);
  expect(within(card).queryByText("Q-7")).toBeNull();
  expect(screen.getByLabelText("项目").textContent).toContain("Sensen（SEN）");
});

test("waiting durations advance without changing the decision draft", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  render(
    <NeedsYouPage
      client={fakeClient({
        needsYou: async () => page([q({ trigger: null })]),
      })}
      projectId="p-1"
    />,
  );
  await screen.findByLabelText("Q-1 原话或补充说明");
  changeControl(screen.getByLabelText("Q-1 原话或补充说明"), {
    target: { value: "未提交" },
  });
  act(() => vi.advanceTimersByTime(60000));
  expect(
    screen.getByRole("article", { name: "拍板 Q-1" }).textContent,
  ).toContain("已等待 3 分钟");
  expect(
    (screen.getByLabelText("Q-1 原话或补充说明") as HTMLTextAreaElement).value,
  ).toBe("未提交");
});

test.each(["decision", "clarification", "completion"] as const)(
  "%s retries keep their key and a later successful operation gets a new one",
  async (kind) => {
    const operation = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("offline"))
      .mockResolvedValue(undefined);
    render(
      <NeedsYouPage
        client={fakeClient({
          needsYou: async () => page([q({ trigger: null })]),
          recordDecision: operation,
          decisionComment: operation,
          completeAction: operation,
        })}
        projectId="p-1"
      />,
    );
    await screen.findByText("需要连接设备");
    if (kind === "decision")
      fireEvent.click(screen.getByRole("radio", { name: /^合并/u }));
    const input = kind === "completion" ? "H-1 执行结果" : "Q-1 原话或补充说明";
    const button =
      kind === "completion"
        ? "确认已完成"
        : kind === "clarification"
          ? "要求补充信息"
          : "按所选拍板";
    changeControl(screen.getByLabelText(input), {
      target: { value: "同一次操作" },
    });
    fireEvent.click(screen.getByRole("button", { name: button }));
    await screen.findByRole("alert");
    fireEvent.click(screen.getByRole("button", { name: button }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    const firstKey = operation.mock.calls[0]?.at(-1);
    expect(firstKey).toMatch(/^[0-9a-f-]{36}$/u);
    expect(operation.mock.calls[1]?.at(-1)).toBe(firstKey);
    await screen.findByText("已提交");
    fireEvent.click(screen.getByRole("button", { name: button }));
    await waitFor(() => expect(operation).toHaveBeenCalledTimes(3));
    expect(operation.mock.calls[2]?.at(-1)).not.toBe(firstKey);
  },
);

test.each(["pause", "raise_limit"])(
  "review-limit options show Chinese labels and the server recommendation (%s)",
  async (recommended) => {
    const decision = q({
      trigger: "review_limit",
      question: "审核轮数已用完：W-1",
      context: "已达到审核上限，上一轮结论已记录。",
      options: [
        {
          key: "pause",
          description: "暂停：保持停止，不安排返工",
          impact: "保留阻塞",
        },
        { key: "raise_limit", description: "增加轮数", impact: "继续审核" },
      ],
      recommended,
    });
    render(
      <NeedsYouPage
        projectId="p-1"
        client={fakeClient({ needsYou: async () => page([decision]) })}
      />,
    );
    const article = within(
      await screen.findByRole("article", { name: "拍板 Q-1" }),
    );
    const pause = article.getByRole("radio", { name: /暂停：保持停止/u });
    const raise = article.getByRole("radio", { name: /增加一轮审核额度/u });
    expect(
      (recommended === "pause" ? pause : raise).getAttribute("value"),
    ).toBe(recommended);
    expect(article.getByText("推荐").closest("label")?.textContent).toContain(
      recommended === "pause" ? "暂停" : "增加轮数",
    );
    expect(article.queryByText(/raise_limit|pause/u)).toBeNull();
  },
);

test.each([
  ["open", "授权已关闭"],
  ["open", "累计代批已达上限"],
  ["open", "没有新交付"],
  ["provisional", "卡片被标记为敏感"],
])(
  "independent review %s/%s points to its dedicated setting without granting a category",
  async (status, context) => {
    const recordDecision = vi.fn().mockResolvedValue(undefined);
    const decision = q({
      trigger: "review_limit",
      status,
      context,
      independent_review_limit: { max_delegated_raises: 3 },
      options: [
        { key: "raise_limit", description: "增加轮数", impact: "增加一轮" },
      ],
      recommended: "raise_limit",
    });
    render(
      <NeedsYouPage
        projectId="p-1"
        client={fakeClient({
          recordDecision,
          needsYou: async () => page([decision]),
        })}
      />,
    );
    const article = within(
      await screen.findByRole("article", { name: "拍板 Q-1" }),
    );
    expect(
      article.queryByRole("checkbox", { name: "此类问题以后由 PM 代拍" }),
    ).toBeNull();
    expect(
      article
        .getByRole("link", { name: "管理独立复核加轮授权" })
        .getAttribute("href"),
    ).toBe("#/p/p-1/settings?tab=authorization");
    expect(article.getByText(/每项累计最多代批 3 次/)).toBeTruthy();
    expect(article.getByText(/重新开启也不接回已交人的事项/)).toBeTruthy();
    if (status !== "provisional")
      fireEvent.click(article.getAllByRole("radio")[0] as HTMLElement);
    fireEvent.click(
      article.getByRole("button", {
        name: status === "provisional" ? "增加一轮审核额度" : "按所选拍板",
      }),
    );
    await waitFor(() =>
      expect(recordDecision).toHaveBeenCalledWith(
        "p-1",
        "Q-1",
        "raise_limit",
        "",
        expect.any(String),
      ),
    );
  },
);

test("a category checkbox selected before refresh cannot grant an independent review category", async () => {
  const recordDecision = vi.fn().mockResolvedValue(undefined);
  const client = fakeClient({ recordDecision });
  const decision = q({
    trigger: "review_limit",
    options: [
      { key: "raise_limit", description: "增加轮数", impact: "增加一轮" },
    ],
  });
  const view = (current: NeedsDecision) => (
    <NeedsYouPage
      projectId="p-1"
      client={client}
      resource={{
        data: page([current]),
        pending: false,
        error: undefined,
        reload: () => {},
      }}
    />
  );
  const rendered = render(view(decision));
  fireEvent.click(
    await screen.findByRole("checkbox", { name: "此类问题以后由 PM 代拍" }),
  );
  fireEvent.click(screen.getAllByRole("radio")[0] as HTMLElement);
  rendered.rerender(
    view({
      ...decision,
      independent_review_limit: { max_delegated_raises: 3 },
    }),
  );
  fireEvent.click(screen.getByRole("button", { name: "按所选拍板" }));
  await waitFor(() =>
    expect(recordDecision).toHaveBeenCalledWith(
      "p-1",
      "Q-1",
      "raise_limit",
      "",
      expect.any(String),
    ),
  );
});

test("a paused review-limit decision keeps only raise_limit and explains its automatic effect", async () => {
  const decision = q({
    trigger: "review_limit",
    status: "provisional",
    options: [
      { key: "pause", description: "暂停", impact: "保留阻塞" },
      { key: "raise_limit", description: "旧版说明", impact: "旧版后果" },
    ],
    recommended: "pause",
  });
  const recordDecision = vi.fn(async () => undefined);
  render(
    <NeedsYouPage
      projectId="p-1"
      client={fakeClient({
        needsYou: async () => page([decision]),
        recordDecision,
      })}
    />,
  );
  const article = within(
    await screen.findByRole("article", { name: "拍板 Q-1" }),
  );
  expect(article.getByText("已暂停（临时决定）")).toBeTruthy();
  expect(
    article.getAllByRole("radio").map((r) => (r as HTMLInputElement).value),
  ).toEqual(["raise_limit", "_other"]);
  // C-459: besides the row disclosure and "处理", the details hold the
  // answer button (and, C-900, the upload button).
  const body = within(
    (await screen.findByRole("article", { name: "拍板 Q-1" })).querySelector(
      "[data-needs-row-body]",
    ) as HTMLElement,
  );
  expect(body.getAllByRole("button").map((b) => b.textContent)).toEqual([
    "上传附件",
    "增加一轮审核额度",
  ]);
  expect(article.getByText(/审核上限加 1；没有其他阻塞/u)).toBeTruthy();
  expect(article.queryByText(/raise_limit|pause/u)).toBeNull();
  fireEvent.click(article.getByRole("button", { name: "增加一轮审核额度" }));
  await waitFor(() =>
    expect(recordDecision).toHaveBeenCalledWith(
      "p-1",
      "Q-1",
      "raise_limit",
      "",
      expect.any(String),
    ),
  );
});

test("C-900: a decision answer takes the supplement and files uploaded to it", async () => {
  const decision = q({ trigger: null, recommended: "hold" });
  const uploads: UploadAttachmentInput[] = [];
  const recordDecision = vi
    .fn()
    .mockRejectedValueOnce(new Error("拍板已结束"))
    .mockResolvedValue(undefined);
  render(
    <NeedsYouPage
      projectId="p-1"
      client={fakeClient({
        needsYou: async () => page([decision]),
        recordDecision,
        uploadAttachment: async (_p, _c, input) => {
          uploads.push(input);
          return { id: `F-${uploads.length}` };
        },
      })}
    />,
  );
  const article = within(
    await screen.findByRole("article", { name: "拍板 Q-1" }),
  );
  fireEvent.click(article.getByRole("radio", { name: /暂缓/u }));
  fireEvent.change(article.getByLabelText("Q-1 原话或补充说明"), {
    target: { value: "等下周" },
  });
  chooseFiles(
    screen.getByRole("article", { name: "拍板 Q-1" }),
    "Q-1",
    new File(["a"], "a.png", { type: "image/png" }),
    new File(["b"], "b.pdf", { type: "application/pdf" }),
  );
  const submit = article.getByRole("button", {
    name: "按所选拍板",
  }) as HTMLButtonElement;
  const remove = article.getByRole("button", {
    name: "移除 b.pdf",
  }) as HTMLButtonElement;
  // Uploading: the answer waits and the file cannot be removed meanwhile.
  expect(submit.disabled).toBe(true);
  expect(remove.disabled).toBe(true);
  await waitFor(() => expect(submit.disabled).toBe(false));
  // Removed after its upload: the answer does not name it.
  fireEvent.click(remove);
  fireEvent.click(article.getByRole("button", { name: "按所选拍板" }));
  // The refusal is shown in this row; the words and file stay.
  expect(await article.findByText("拍板已结束")).toBeTruthy();
  expect(
    article.getByRole("list", { name: "Q-1 的附件" }).textContent,
  ).toContain("a.png");
  fireEvent.click(article.getByRole("button", { name: "按所选拍板" }));
  await waitFor(() => expect(recordDecision).toHaveBeenCalledTimes(2));
  await waitFor(() =>
    expect(recordDecision).toHaveBeenLastCalledWith(
      "p-1",
      "Q-1",
      "hold",
      "等下周",
      expect.any(String),
      false,
      undefined,
      undefined,
      undefined,
      ["F-1"],
    ),
  );
  expect(uploads.map((u) => [u.original_filename, u.attach_to])).toEqual([
    ["a.png", { kind: "decision", id: "Q-1" }],
    ["b.pdf", { kind: "decision", id: "Q-1" }],
  ]);
});

test("C-941: a screenshot pasted or a file dropped into the supplement joins the decision's files", async () => {
  const decision = q({ trigger: null, recommended: "hold" });
  const uploads: UploadAttachmentInput[] = [];
  const recordDecision = vi.fn().mockResolvedValue(undefined);
  const MiB = 1048576;
  render(
    <NeedsYouPage
      projectId="p-1"
      client={fakeClient({
        needsYou: async () => page([decision]),
        recordDecision,
        attachmentMaxBytes: () => 20 * MiB,
        uploadAttachment: async (_p, _c, input) => {
          uploads.push(input);
          return { id: `F-${uploads.length}` };
        },
      })}
    />,
  );
  const row = await screen.findByRole("article", { name: "拍板 Q-1" });
  const article = within(row);
  fireEvent.click(article.getByRole("radio", { name: /暂缓/u }));
  const words = article.getByLabelText(
    "Q-1 原话或补充说明",
  ) as HTMLTextAreaElement;
  expect(words.placeholder).toBe(
    "可以粘贴图片或拖入文件；单个文件不超过 20 MiB",
  );
  fireEvent.change(words, { target: { value: "看截图" } });
  // Pasted text is the box's: no file.
  pasteFiles(words);
  pasteFiles(words, new File(["a"], "shot.png", { type: "image/png" }));
  expect(
    (await article.findByRole("list", { name: "Q-1 的附件" })).textContent,
  ).toContain("shot.png");
  // Over a limit: the same refusals as the upload button, nothing dropped
  // silently.
  const many = Array.from(
    { length: 10 },
    (_, n) => new File(["x"], `n${n}.txt`, { type: "text/plain" }),
  );
  dropFiles(
    words,
    new File([new Uint8Array(20 * MiB + 1)], "big.png", { type: "image/png" }),
    ...many,
  );
  expect(await article.findByText(/big\.png：超过 20 MiB/u)).toBeTruthy();
  expect(article.getByText(/n9\.txt：一次最多带 10 个附件/u)).toBeTruthy();
  const submit = article.getByRole("button", {
    name: "按所选拍板",
  }) as HTMLButtonElement;
  await waitFor(() => expect(submit.disabled).toBe(false));
  expect(uploads.map((u) => [u.original_filename, u.attach_to])).toEqual([
    ["shot.png", { kind: "decision", id: "Q-1" }],
    ...many.slice(0, 9).map((f) => [f.name, { kind: "decision", id: "Q-1" }]),
  ]);
  fireEvent.click(submit);
  await waitFor(() =>
    expect(recordDecision).toHaveBeenCalledWith(
      "p-1",
      "Q-1",
      "hold",
      "看截图",
      expect.any(String),
      false,
      undefined,
      undefined,
      undefined,
      uploads.map((_, n) => `F-${n + 1}`),
    ),
  );
});

test("C-941: the result box takes dropped files and pasted screenshots", async () => {
  const uploads: UploadAttachmentInput[] = [];
  const completeAction = vi.fn().mockResolvedValue(undefined);
  render(
    <NeedsYouPage
      client={fakeClient({
        needsYou: async () => page([]),
        uploadAttachment: async (_p, _c, input) => {
          uploads.push(input);
          return { id: `F-${uploads.length}` };
        },
        completeAction,
      })}
      projectId="p-1"
    />,
  );
  const row = within(await screen.findByRole("article", { name: "执行 H-1" }));
  const result = row.getByLabelText("H-1 执行结果") as HTMLTextAreaElement;
  expect(result.placeholder).toBe("可以粘贴图片或拖入文件");
  fireEvent.change(result, { target: { value: "已完成" } });
  dropFiles(result, new File(["log"], "run.log", { type: "text/plain" }));
  pasteFiles(result, new File(["png"], "after.png", { type: "image/png" }));
  await waitFor(() => expect(uploads).toHaveLength(2));
  expect(uploads.map((u) => [u.original_filename, u.attach_to])).toEqual([
    ["run.log", { kind: "human_action", id: "H-1" }],
    ["after.png", { kind: "human_action", id: "H-1" }],
  ]);
  const submit = row.getByRole("button", {
    name: "确认已完成",
  }) as HTMLButtonElement;
  await waitFor(() => expect(submit.disabled).toBe(false));
  fireEvent.click(submit);
  await waitFor(() =>
    expect(completeAction).toHaveBeenCalledWith(
      "p-1",
      "H-1",
      "已完成",
      expect.any(String),
      undefined,
      ["F-1", "F-2"],
    ),
  );
});

test("C-900: a project-level decision has no upload", async () => {
  render(
    <NeedsYouPage
      projectId="p-1"
      client={fakeClient({
        needsYou: async () =>
          page([q({ trigger: null, card_id: null, affected_cards: [] })]),
      })}
    />,
  );
  const article = await screen.findByRole("article", { name: "拍板 Q-1" });
  expect(
    within(article).queryByRole("button", { name: /上传附件/u }),
  ).toBeNull();
  // Nor does its supplement offer to take files.
  const words = within(article).getByLabelText("Q-1 原话或补充说明");
  expect((words as HTMLTextAreaElement).placeholder).toBe("");
  expect(words.classList.contains("ui-drop-target")).toBe(false);
});

test("merge confirmation shows due time and a decreasing countdown", async () => {
  vi.useFakeTimers();
  const data = page([
    merge({
      auto_merge: { minutes: 10, due_at: "2026-01-01T00:10:00.000Z" },
      waited_ms: 120000,
    }),
  ]);
  render(
    <NeedsYouPage
      client={fakeClient()}
      projectId="p-1"
      resource={{ data, pending: false, error: undefined, reload: () => {} }}
    />,
  );
  expect(screen.getByText(/偏好设置：10 分钟/)).toBeTruthy();
  expect(screen.getByText(/剩余 8 分钟/)).toBeTruthy();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(60000);
  });
  expect(screen.getByText(/剩余 7 分钟/)).toBeTruthy();
});

test("answering a human scope decision can grant future PM authority in the same request", async () => {
  const recordDecision = vi.fn().mockResolvedValue(undefined);
  render(
    <NeedsYouPage
      projectId="p-1"
      client={fakeClient({
        recordDecision,
        needsYou: async () => ({
          decisions: [q({ trigger: null, category: "scope_change" })],
          human_actions: [],
          incidents: [],
        }),
      })}
    />,
  );
  fireEvent.click(
    await screen.findByRole("checkbox", { name: "此类问题以后由 PM 代拍" }),
  );
  fireEvent.click(screen.getByRole("radio", { name: /^合并/ }));
  fireEvent.click(screen.getByRole("button", { name: "按所选拍板" }));
  await waitFor(() =>
    expect(recordDecision).toHaveBeenCalledWith(
      "p-1",
      "Q-1",
      "merge",
      "",
      expect.any(String),
      true,
    ),
  );
});
test.each(["spending", "account", "permission", "data_deletion"])(
  "%s never offers the delegation checkbox",
  async (category) => {
    render(
      <NeedsYouPage
        projectId="p-1"
        client={fakeClient({
          needsYou: async () => ({
            decisions: [q({ trigger: null, category })],
            human_actions: [],
            incidents: [],
          }),
        })}
      />,
    );
    await screen.findByRole("article", { name: "拍板 Q-1" });
    expect(
      screen.queryByRole("checkbox", { name: "此类问题以后由 PM 代拍" }),
    ).toBeNull();
  },
);

test("unclaimed decision follow-up displays its outcome without offering a second decision", async () => {
  const recordDecision = vi.fn();
  render(
    <NeedsYouPage
      projectId="p-1"
      client={fakeClient({
        recordDecision,
        needsYou: async () => ({
          decisions: [
            q({
              trigger: null,
              status: "resolved",
              followup_notice: "无 PM Ops 接手，请跟进落实",
              resolution: {
                option: "merge",
                rationale: "已确认",
                raw_quote: "同意",
                at: "2026-11-10T00:00:00Z",
              },
            }),
          ],
          human_actions: [],
          incidents: [],
        }),
      })}
    />,
  );
  const notice = await screen.findByRole("article", { name: "拍板落实 Q-1" });
  expect(within(notice).getByText("已选方案：合并")).toBeTruthy();
  expect(within(notice).getByText("影响：更新基线")).toBeTruthy();
  expect(within(notice).queryByRole("radio")).toBeNull();
  expect(screen.queryByRole("button", { name: "按所选拍板" })).toBeNull();
  expect(recordDecision).not.toHaveBeenCalled();
});

test("failed confirmed merges remain returnable beside read-only decision follow-up notices", async () => {
  const recordDecision = vi.fn().mockResolvedValue(undefined);
  const followup = q({
    trigger: null,
    status: "resolved",
    followup_notice: "当前无 PM Ops 接手，请安排落实",
    resolution: {
      option: "merge",
      rationale: "已决定",
      raw_quote: "同意",
      at: "2026-11-10T00:00:00Z",
    },
  });
  const failed = merge({
    status: "resolved",
    why: "合并检查失败或超时，可以退回修改",
    options: [
      { key: "request_changes", description: "退回修改", impact: "重新交付" },
    ],
    recommended: "request_changes",
  });
  render(
    <NeedsYouPage
      projectId="p-1"
      client={fakeClient({
        recordDecision,
        needsYou: async () => page([followup, failed]),
      })}
    />,
  );
  const notice = await screen.findByRole("article", { name: "拍板落实 Q-1" });
  expect(within(notice).queryByRole("radio")).toBeNull();
  expect(within(notice).queryByRole("button", { name: "退回修改" })).toBeNull();
  const confirmation = screen.getByRole("article", { name: "合并确认 Q-3" });
  expect(
    within(confirmation).queryByRole("button", { name: "确认合并" }),
  ).toBeNull();
  fireEvent.click(
    within(confirmation).getByRole("button", { name: "退回修改" }),
  );
  const dialog = within(await screen.findByRole("dialog"));
  changeControl(dialog.getByLabelText("Q-3 退回原因"), {
    target: { value: "修复检查失败" },
  });
  fireEvent.click(dialog.getByRole("button", { name: "确认退回修改" }));
  await waitFor(() =>
    expect(recordDecision).toHaveBeenCalledWith(
      "p-1",
      "Q-3",
      "request_changes",
      "修复检查失败",
      expect.any(String),
    ),
  );
  expect(recordDecision).toHaveBeenCalledTimes(1);
});

test.each(["host", "human"] as const)(
  "a PM %s handoff shows only what to do by default and folds the explanations (C-212)",
  async (triage) => {
    const item = {
      id: "H-3",
      card_id: "C-1",
      instructions: "1. 在主机终端执行 git fetch\n2. 回传最新版本号",
      expected_return: "最新版本号",
      why: "需要主机权限",
      triage,
      ...(triage === "host" ? { host_operator: "external" as const } : {}),
      waited_ms: 0,
      due: null,
      blocked_work_items: [],
      handoff: {
        title: "请同步主机上的最新项目代码",
        todo: "在主机上同步最新代码并回传版本号",
        summary: "开发者缺少继续修改所需的最新代码。",
        why_human: "仓库凭据只在你的主机上，项目经理无法读取。",
        instructions: "1. 在主机终端执行 git fetch\n2. 回传最新版本号",
        expected_outcome: "同步完成后开发者就能继续工作。",
        expected_return: "最新版本号",
        rewritten_by: "assignment:A-4",
        rewritten_at: "2026-11-10T09:00:00Z",
      },
      original_request: {
        instructions: "submit_delivery(kind=card_completion) blocked",
        why_human: "repository unavailable",
        expected_return: "SHA",
      },
    };
    render(
      <NeedsYouPage
        projectId="p-1"
        client={fakeClient({
          needsYou: async () => ({
            decisions: [],
            human_actions: [item],
            incidents: [],
          }),
        })}
      />,
    );
    const article = await screen.findByRole("article", { name: "执行 H-3" });
    expect(
      within(article).getByRole("heading", {
        name: `${triage === "host" ? "主机操作：" : ""}请同步主机上的最新项目代码`,
      }),
    ).toBeTruthy();
    expect(
      within(article)
        .getByText(triage === "host" ? "待外接操作员" : "待你执行")
        .querySelector("svg.status-shape-pending"),
    ).toBeTruthy();
    // Shown by default: todo, numbered steps and the confirm button.
    const todo = within(article).getByLabelText("H-3 你要做什么");
    expect(todo.textContent).toBe(item.handoff.todo);
    // Not inside the article's folds (a host group folds as a whole).
    const inFold = (el: Element) => !!el.closest("article details");
    expect(inFold(todo)).toBe(false);
    const steps = within(article).getByLabelText("H-3 步骤");
    expect(inFold(steps)).toBe(false);
    expect(within(steps).getAllByRole("listitem")).toHaveLength(2);
    expect(
      inFold(within(article).getByRole("button", { name: "确认已完成" })),
    ).toBe(false);
    // Folded: what it is, why you, what happens, what to return, prior text.
    const folded = within(article)
      .getByText("说明与回传要求")
      .closest("details");
    expect(folded?.open).toBe(false);
    for (const title of ["这是什么", "为什么需要你", "做完会怎样", "回传要求"])
      expect(
        within(folded as HTMLElement).getByRole("heading", { name: title }),
      ).toBeTruthy();
    for (const text of [
      item.handoff.summary,
      item.handoff.why_human,
      item.handoff.expected_outcome,
      "最新版本号",
    ])
      expect(within(folded as HTMLElement).getByText(text)).toBeTruthy();
    expect(
      within(folded as HTMLElement)
        .getByText("项目经理已改写")
        .querySelector("svg.status-shape-success")
        ?.getAttribute("aria-hidden"),
    ).toBe("true");
    const prior = within(article)
      .getByText(item.original_request.instructions)
      .closest("details");
    expect(prior?.open).toBe(false);
    expect(within(article).getByText("查看改写前的内容")).toBeTruthy();
    // Host actions sit in their own group, outside "要你处理"; rows start folded.
    const group = article.closest("section");
    expect(group?.getAttribute("aria-label")).toBe(
      triage === "host" ? "待主机操作" : "要你处理",
    );
    expect(
      within(article)
        .getByRole("button", { name: `详情 执行 ${item.id}` })
        .getAttribute("aria-expanded"),
    ).toBe("false");
    if (triage === "host") {
      expect(screen.queryByRole("region", { name: "要你处理" })).toBeNull();
      expect(screen.queryByText(/件事等你处理/)).toBeNull();
    }
  },
);

test("deferred items show only as a folded later count with their reason (C-212)", async () => {
  render(
    <NeedsYouPage
      projectId="p-1"
      client={fakeClient({
        needsYou: async () => ({
          decisions: [],
          human_actions: [],
          incidents: [],
          later: [
            {
              kind: "human_action",
              id: "H-34",
              card_id: "C-201",
              title: "自动部署首次上线",
              triage: "host",
              waiting_for: "等 C-200 合并",
            },
            {
              kind: "decision",
              id: "Q-9",
              card_id: null,
              title: "是否保留旧入口？",
              waiting_for: "等 C-201 出现新交付",
            },
          ],
        }),
      })}
    />,
  );
  const later = await screen.findByText("稍后（2）", { exact: false });
  const details = later.closest("section");
  expect(details?.getAttribute("aria-label")).toBe("稍后");
  // C-459: one-line rows without details or a disclosure.
  expect(
    within(details as HTMLElement).queryByRole("button", { name: /^详情/ }),
  ).toBeNull();
  expect(
    within(details as HTMLElement)
      .getByRole("link", { name: /^H-34 操作/ })
      .getAttribute("href"),
  ).toBe("#/p/p-1/cards/C-201?at=human-action-H-34");
  expect(
    within(details as HTMLElement).getByRole("link", { name: /^C-201/ }),
  ).toBeTruthy();
  expect(
    within(details as HTMLElement).getByText("等 C-200 合并"),
  ).toBeTruthy();
  expect(within(details as HTMLElement).getByText("项目级事项")).toBeTruthy();
  // Deferred items are not counted as waiting on the human.
  expect(screen.queryByText(/件事等你处理/)).toBeNull();
});

const checkStates = [
  ["queued", "排队中", "pending"],
  ["running", "运行中", "progress"],
  ["passed", "已通过", "success"],
  ["failed", "未通过", "error"],
  ["timed_out", "超时", "error"],
  ["interrupted", "已中断", "paused"],
  ["executor_unreachable", "执行机不可达", "error"],
] as const;
const attempt = "e42de008-2c67-49e2-a59d-077a0f7936de";
function checkedMerge(status: (typeof checkStates)[number][0]) {
  const decision = merge();
  if (!decision.merge_confirmation) throw new Error("Missing fixture");
  return {
    ...decision,
    merge_confirmation: {
      ...decision.merge_confirmation,
      merge_gate_enabled: true,
      blockers:
        status === "passed"
          ? []
          : [`合并检查：${checkStates.find(([key]) => key === status)?.[1]}`],
      merge_check: {
        status,
        attempt_id: attempt,
        completion_id: "D-9",
        checks: [
          { name: "Web", status: "passed" as const, duration_ms: 65000 },
        ],
        updated_at: new Date().toISOString(),
        summary: "Error: test failed\n<script>unsafe</script>",
        log_ref: `${attempt}.log`,
      },
    },
  };
}

test.each(checkStates)(
  "merge gate %s shows a badge and only retryable failures offer recheck",
  async (status, label, shape) => {
    const recordDecision = vi.fn(async () => undefined);
    const { container } = render(
      <NeedsYouPage
        projectId="p/a"
        client={fakeClient({
          needsYou: async () => page([checkedMerge(status)]),
          recordDecision,
        })}
      />,
    );
    const article = await screen.findByRole("article", {
      name: "合并确认 Q-3",
    });
    const content = within(article);
    const checkGroup = content.getByRole("region", { name: "Q-3 状态" });
    const disclosure = content.getByText("合并检查详情").closest("details");
    expect(disclosure?.open).toBe(false);
    fireEvent.click(content.getByText("合并检查详情"));
    const badge = within(checkGroup).getByText(label, {
      selector: ".decision-check > .status",
    });
    expect(badge.className).toContain(`status-${status}`);
    const icon = badge.querySelector(`svg.status-shape-${shape}`);
    expect(icon?.getAttribute("aria-hidden")).toBe("true");
    expect(icon?.getAttribute("aria-label")).toBeNull();
    const items = within(content.getByRole("list", { name: "单项检查" }));
    expect(items.getByText("Web")).toBeTruthy();
    expect(
      items
        .getByText("已通过")
        .querySelector("svg.status-shape-success")
        ?.getAttribute("aria-hidden"),
    ).toBe("true");
    // C-1037: the actions besides 确认合并 are in ⋯.
    const actions = await menuItems(/^更多合并操作$/, article);
    expect(actions.includes("重新检查")).toBe(
      ["failed", "timed_out"].includes(status),
    );
    expect(actions).toEqual(expect.arrayContaining(["暂不合并…", "退回修改…"]));
    expect(
      content.getByRole("status", { name: "合并前置条件" }).textContent,
    ).toBe(
      status === "passed" ? "检查都已通过" : `还不能合并：合并检查：${label}`,
    );
    // C-171: an ended, unpassed check says it will not pass by itself.
    expect(
      content.queryByText(
        "合并检查：未通过。检查不会自己变成通过，请退回修改；确认是偶发失败的，可以重新检查。",
      ) !== null,
    ).toBe(["failed", "timed_out"].includes(status));
    expect(
      content.queryByText(
        "合并检查：已中断。主机恢复后会自动重新排队；也可以先退回修改或暂不合并。",
      ) !== null,
    ).toBe(["interrupted", "executor_unreachable"].includes(status));
    expect(
      content.getByRole("link", { name: "查看日志" }).getAttribute("href"),
    ).toBe(`/api/projects/p%2Fa/merge-checks/${attempt}`);
    if (!["queued", "running"].includes(status))
      expect(content.getByText("用时：1 分 5 秒")).toBeTruthy();
    if (["failed", "timed_out", "interrupted"].includes(status))
      expect(content.getByText(/Error: test failed/)).toBeTruthy();
    expect(container.querySelector("script")).toBeNull();
    const confirm = content.getByRole("button", {
      name: "确认合并",
      exact: true,
    });
    expect(confirm.hasAttribute("disabled")).toBe(status !== "passed");
    fireEvent.click(confirm);
    if (status === "passed")
      await waitFor(() =>
        expect(recordDecision).toHaveBeenCalledWith(
          "p/a",
          "Q-3",
          "merge",
          "",
          expect.any(String),
        ),
      );
    else expect(recordDecision).not.toHaveBeenCalled();
  },
);

test("recheck preserves its idempotency key on uncertain failure and refreshes on success", async () => {
  let current = checkedMerge("failed");
  const retry = vi
    .fn()
    .mockRejectedValueOnce(new TypeError("offline"))
    .mockImplementationOnce(async () => {
      current = checkedMerge("queued");
    });
  render(
    <NeedsYouPage
      projectId="p-1"
      client={fakeClient({
        needsYou: async () => page([current]),
        recheckMerge: retry,
      })}
    />,
  );
  await screen.findByRole("article", { name: "合并确认 Q-3" });
  await selectMenu(/^更多合并操作$/, "重新检查");
  expect(await screen.findByText(/操作可能已经成功/)).toBeTruthy();
  await selectMenu(/^更多合并操作$/, "重新检查");
  await waitFor(() => expect(retry).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(screen.getByText("排队中")).toBeTruthy());
  expect(await menuItems(/^更多合并操作$/)).not.toContain("重新检查");
  expect(retry.mock.calls[0]).toEqual([
    "p-1",
    "C-1",
    "D-9",
    expect.any(String),
  ]);
  expect(retry.mock.calls[1]).toEqual(retry.mock.calls[0]);
  expect(screen.getByText("排队中")).toBeTruthy();
});

test.each(["failed", "timed_out"] as const)(
  "a confirmed %s merge keeps its check and recheck action without another confirmation",
  async (status) => {
    const recheckMerge = vi.fn(async () => undefined);
    render(
      <NeedsYouPage
        projectId="p-1"
        client={fakeClient({
          needsYou: async () =>
            page([{ ...checkedMerge(status), status: "resolved" }]),
          recheckMerge,
        })}
      />,
    );
    const article = within(
      await screen.findByRole("article", { name: "合并确认 Q-3" }),
    );
    expect(
      article.getByText(status === "failed" ? "未通过" : "超时"),
    ).toBeTruthy();
    expect(article.getByRole("link", { name: "查看日志" })).toBeTruthy();
    expect(article.queryByRole("button", { name: "确认合并" })).toBeNull();
    expect(article.getByRole("button", { name: "退回修改" })).toBeTruthy();
    expect(await menuItems(/^更多合并操作$/)).toEqual(["重新检查"]);
    await selectMenu(/^更多合并操作$/, "重新检查");
    await waitFor(() =>
      expect(recheckMerge).toHaveBeenCalledWith(
        "p-1",
        "C-1",
        "D-9",
        expect.any(String),
      ),
    );
  },
);

test("a gate waiting for its first event shows no result, while disabled projects are unchanged", async () => {
  const q = checkedMerge("queued");
  const client = fakeClient({
    needsYou: async () =>
      page([
        {
          ...q,
          merge_confirmation: {
            ...q.merge_confirmation,
            merge_check: null,
            blockers: ["合并检查：尚无结果"],
          },
        },
      ]),
  });
  const view = render(<NeedsYouPage projectId="p-1" client={client} />);
  await screen.findByRole("article", { name: "合并确认 Q-3" });
  expect(view.container.querySelector(".decision-check")?.textContent).toBe(
    "合并检查：尚无结果",
  );
  expect(screen.queryByText("排队中")).toBeNull();
  expect(screen.getByText("用时：尚未开始")).toBeTruthy();
  expect(screen.queryByRole("link", { name: "查看日志" })).toBeNull();
  view.unmount();
  render(
    <NeedsYouPage
      projectId="p-1"
      client={fakeClient({ needsYou: async () => page([merge()]) })}
    />,
  );
  await screen.findByRole("button", { name: "确认合并" });
  expect(screen.queryByText("合并检查")).toBeNull();
  expect(screen.queryByText("检查通过后才会合并")).toBeNull();
  expect(
    screen.queryByText("合并闸门配置无效，请查看 server 启动日志"),
  ).toBeNull();
});

test("an invalid merge gate shows a fixed warning without a queued badge or recheck", async () => {
  const decision = merge();
  const confirmation = decision.merge_confirmation;
  if (!confirmation) throw new Error("Missing fixture");
  render(
    <NeedsYouPage
      projectId="p-1"
      client={fakeClient({
        needsYou: async () =>
          page([
            {
              ...decision,
              merge_confirmation: {
                ...confirmation,
                merge_gate_invalid: true,
              },
            },
          ]),
      })}
    />,
  );
  const article = within(
    await screen.findByRole("article", { name: "合并确认 Q-3" }),
  );
  expect(
    article.getByText("合并闸门配置无效，请查看 server 启动日志"),
  ).toBeTruthy();
  expect(article.queryByText("排队中")).toBeNull();
  expect(article.queryByRole("button", { name: "重新检查" })).toBeNull();
  expect(article.getByRole("button", { name: "确认合并" })).toBeTruthy();
});

test("notices list delegated merges and decisions without blocking, and can be marked read", async () => {
  const markNoticesRead = vi.fn().mockResolvedValue(undefined);
  const notice = (id: string, kind: "merge" | "decision", read = false) => ({
    id,
    kind,
    card_id: "C-1",
    decision_id: kind === "merge" ? "Q-7" : "Q-8",
    question: "",
    option: "merge",
    resolved_by: "pm",
    body: kind === "merge" ? "改了登录页；无风险。" : "方案 A。理由：按惯例",
    proxy_authority: null,
    at: "2026-01-01T00:00:00.000Z",
    read,
  });
  render(
    <NeedsYouPage
      client={fakeClient({
        needsYou: async () => ({
          ...page([]),
          human_actions: [],
          notices: [notice("E-2", "merge"), notice("E-1", "decision", true)],
        }),
        markNoticesRead,
      })}
      projectId="p-1"
    />,
  );
  const group = await screen.findByRole("region", { name: "知会" });
  expect(within(group).getByText("知会（未读 1）")).toBeTruthy();
  expect(within(group).getByText("PM 代确认合并")).toBeTruthy();
  // C-459: the first body line is the folded summary and the details body.
  expect(within(group).getAllByText("改了登录页；无风险。")).toHaveLength(2);
  // Notices do not count as things waiting on the human.
  expect(screen.queryByText(/件事等你处理/)).toBeNull();
  const merge = within(group).getByRole("article", { name: "知会 Q-7" });
  expect(
    within(merge)
      .getByRole("link", { name: "查看拍板记录" })
      .getAttribute("href"),
  ).toContain("decision-history");
  fireEvent.click(within(merge).getByRole("button", { name: /^标为已读/ }));
  await waitFor(() =>
    expect(markNoticesRead).toHaveBeenCalledWith("p-1", ["E-2"]),
  );
  const read = within(group).getByRole("article", { name: "知会 Q-8" });
  expect(within(read).queryByRole("button", { name: /^标为已读/ })).toBeNull();
});

const pagedNotice = (n: number, read = true): NoticeView => ({
  id: `notice-${n}`,
  kind: "decision",
  card_id: "C-1",
  decision_id: `Q-${n}`,
  question: "",
  option: "go",
  resolved_by: "pm",
  author_display: "PM 后台（PM Ops）",
  body: `已选择方案 ${n}`,
  proxy_authority: null,
  at: new Date(Date.UTC(2026, 0, 1, 0, n)).toISOString(),
  read,
});

test.each(["all", "one"])(
  "marking %s notices read before expanding preserves the loaded history boundary",
  async (mark) => {
    const unread = Array.from({ length: 25 }, (_, i) =>
      pagedNotice(53 - i, false),
    );
    const first = Array.from({ length: 10 }, (_, i) => pagedNotice(28 - i));
    let current: NeedsPage = {
      ...page([]),
      human_actions: [],
      notices: [...unread, ...first],
      notices_next_cursor: "notice-19",
    };
    const markNoticesRead = vi.fn().mockImplementation(async () => {
      current = {
        ...current,
        notices:
          mark === "all"
            ? Array.from({ length: 10 }, (_, i) => pagedNotice(53 - i))
            : [...unread.slice(1), pagedNotice(53), ...first.slice(0, 9)],
        notices_next_cursor: mark === "all" ? "notice-44" : "notice-20",
      };
    });
    const notices = vi
      .fn()
      .mockResolvedValueOnce({
        notices: Array.from({ length: 10 }, (_, i) => pagedNotice(18 - i)),
        next_cursor: "notice-9",
        unread_count: mark === "all" ? 0 : 24,
      })
      .mockResolvedValueOnce({
        notices: Array.from({ length: 8 }, (_, i) => pagedNotice(8 - i)),
        next_cursor: null,
        unread_count: mark === "all" ? 0 : 24,
      });
    render(
      <NeedsYouPage
        projectId="p-1"
        client={fakeClient({
          needsYou: async () => current,
          notices,
          markNoticesRead,
        })}
      />,
    );
    const group = await screen.findByRole("region", { name: "知会" });
    const rows = () => within(group).getAllByRole("article");
    const initialRows = rows();
    expect(initialRows).toHaveLength(35);
    fireEvent.click(
      mark === "all"
        ? within(group).getByRole("button", { name: "全部标为已读" })
        : within(initialRows[0] as HTMLElement).getByRole("button", {
            name: /^标为已读/,
          }),
    );
    await within(group).findByText(`知会（未读 ${mark === "all" ? 0 : 24}）`);
    expect(rows()).toHaveLength(35);
    expect(notices).not.toHaveBeenCalled();
    fireEvent.click(within(group).getByRole("button", { name: "显示更多" }));
    const expandedRows = await waitFor(() => {
      const current = rows();
      expect(current).toHaveLength(45);
      return current;
    });
    expect(notices).toHaveBeenNthCalledWith(1, "p-1", "notice-19");
    // Query once per state, not once per old row (35 full visibility scans).
    expect(initialRows.every((row) => expandedRows.includes(row))).toBe(true);
    fireEvent.click(within(group).getByRole("button", { name: "显示更多" }));
    await waitFor(() => expect(rows()).toHaveLength(53));
    expect(notices).toHaveBeenNthCalledWith(2, "p-1", "notice-9");
    expect(
      within(group).queryByRole("button", { name: "显示更多" }),
    ).toBeNull();
  },
);

test("marking all notices read does not reopen pagination when every notice was already visible", async () => {
  const unread = Array.from({ length: 25 }, (_, i) =>
    pagedNotice(35 - i, false),
  );
  const first = Array.from({ length: 10 }, (_, i) => pagedNotice(10 - i));
  let current: NeedsPage = {
    ...page([]),
    human_actions: [],
    notices: [...unread, ...first],
    notices_next_cursor: null,
  };
  const notices = vi.fn();
  render(
    <NeedsYouPage
      projectId="p-1"
      client={fakeClient({
        needsYou: async () => current,
        notices,
        markNoticesRead: async () => {
          current = {
            ...current,
            notices: Array.from({ length: 10 }, (_, i) => pagedNotice(35 - i)),
            notices_next_cursor: "notice-26",
          };
        },
      })}
    />,
  );
  const group = await screen.findByRole("region", { name: "知会" });
  expect(within(group).queryByRole("button", { name: "显示更多" })).toBeNull();
  fireEvent.click(within(group).getByRole("button", { name: "全部标为已读" }));
  await within(group).findByText("知会（未读 0）");
  expect(within(group).getAllByRole("article")).toHaveLength(35);
  expect(within(group).queryByRole("button", { name: "显示更多" })).toBeNull();
  expect(notices).not.toHaveBeenCalled();
});

test("notices append server pages, keep all unread first and retain visible rows during requests and refreshes", async () => {
  const unread = Array.from({ length: 12 }, (_, i) =>
    pagedNotice(12 - i, false),
  );
  const first = Array.from({ length: 10 }, (_, i) => pagedNotice(35 - i));
  let current: NeedsPage = {
    ...page([]),
    human_actions: [],
    notices: [...unread, ...first],
    notices_next_cursor: "notice-26",
  };
  let finish: (page: NoticesPage) => void = () => {};
  const notices = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise<NoticesPage>((resolve) => {
          finish = resolve;
        }),
    )
    .mockRejectedValueOnce(new Error("暂时离线"))
    .mockResolvedValueOnce({
      notices: [pagedNotice(15), pagedNotice(14), pagedNotice(13)],
      next_cursor: null,
      unread_count: 12,
    });
  const markNoticesRead = vi.fn().mockImplementation(async () => {
    current = { ...current, notices: first };
  });
  const client = fakeClient({
    needsYou: async () => current,
    notices,
    markNoticesRead,
  });
  const view = render(<NeedsYouPage client={client} projectId="p-1" />);
  const group = await screen.findByRole("region", { name: "知会" });
  const rows = () => within(group).getAllByRole("article");
  const initialRows = rows();
  expect(initialRows).toHaveLength(22);
  expect(
    initialRows
      .slice(0, 12)
      .every((row) => within(row).queryByRole("button", { name: /^标为已读/ })),
  ).toBe(true);
  fireEvent.click(within(group).getByRole("button", { name: "显示更多" }));
  fireEvent.click(within(group).getByRole("button", { name: "显示更多" }));
  expect(notices).toHaveBeenCalledTimes(1);
  expect(notices).toHaveBeenLastCalledWith("p-1", "notice-26");
  expect(rows()).toEqual(initialRows);
  const feedback = screen.getByText("正在加载更多知会…");
  expect(group.contains(feedback)).toBe(false);
  await act(async () =>
    finish({
      notices: Array.from({ length: 10 }, (_, i) => pagedNotice(25 - i)),
      next_cursor: "notice-16",
      unread_count: 12,
    }),
  );
  const expandedRows = rows();
  expect(expandedRows).toHaveLength(32);
  expect(expandedRows.slice(0, 22)).toEqual(initialRows);
  fireEvent.click(within(group).getByRole("button", { name: "显示更多" }));
  expect((await screen.findByRole("alert")).textContent).toContain("暂时离线");
  expect(rows()).toHaveLength(32);
  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  await waitFor(() => expect(rows()).toHaveLength(35));
  expect(notices).toHaveBeenLastCalledWith("p-1", "notice-16");
  expect(within(group).queryByRole("button", { name: "显示更多" })).toBeNull();
  // First-page SSE refreshes must not collapse already expanded history.
  current = { ...current, notices: [...unread, ...first] };
  view.rerender(<NeedsYouPage client={client} projectId="p-1" revision={1} />);
  await waitFor(() => expect(rows()).toHaveLength(35));
  fireEvent.click(within(group).getByRole("button", { name: "全部标为已读" }));
  await waitFor(() =>
    expect(markNoticesRead).toHaveBeenCalledWith(
      "p-1",
      unread.map((n) => n.id),
    ),
  );
  await within(group).findByText("知会（未读 0）");
  expect(rows()).toHaveLength(35);
  expect(within(group).queryByRole("button", { name: /^标为已读/ })).toBeNull();
});

test("a late notice page from a previous project cannot appear in the next project", async () => {
  let finish: (page: NoticesPage) => void = () => {};
  const client = fakeClient({
    needsYou: async (project) => ({
      ...page([]),
      human_actions: [],
      notices: [pagedNotice(project === "p-1" ? 20 : 99)],
      notices_next_cursor: project === "p-1" ? "notice-20" : null,
    }),
    notices: () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  });
  const view = render(<NeedsYouPage client={client} projectId="p-1" />);
  fireEvent.click(await screen.findByRole("button", { name: "显示更多" }));
  view.rerender(<NeedsYouPage client={client} projectId="p-2" />);
  await screen.findByRole("article", { name: "知会 Q-99" });
  await act(async () =>
    finish({ notices: [pagedNotice(19)], next_cursor: null, unread_count: 0 }),
  );
  expect(screen.queryByRole("article", { name: "知会 Q-19" })).toBeNull();
});

test("PM-held merges keep their count and existing actions after explicit takeover", async () => {
  const recordDecision = vi.fn().mockResolvedValue(undefined);
  render(
    <NeedsYouPage
      client={fakeClient({
        needsYou: async () => ({
          ...page([]),
          human_actions: [],
          pm_held_merges: [
            merge({ id: "Q-9", decider: "role:pm", blocking: false }),
          ],
        }),
        recordDecision,
      })}
      projectId="p-1"
    />,
  );
  const group = await screen.findByRole("region", {
    name: "PM 代确认中的合并",
  });
  expect(screen.queryByText(/件事等你处理/)).toBeNull();
  const item = within(group).getByRole("article", { name: "合并确认 Q-9" });
  expect(within(item).getByText("PM 代确认中")).toBeTruthy();
  expect(within(item).queryByRole("button", { name: "确认合并" })).toBeNull();
  fireEvent.click(within(item).getByRole("button", { name: "接手处理" }));
  const dialog = screen.getByRole("dialog", { name: "接手 PM 合并确认" });
  expect(
    within(dialog).getByText("这条由 PM 处理即可，确定要接手吗"),
  ).toBeTruthy();
  expect(recordDecision).not.toHaveBeenCalled();
  fireEvent.click(within(dialog).getByRole("button", { name: "确认接手" }));
  await waitFor(() =>
    expect(document.activeElement).toBe(
      within(item).getByRole("form", { name: "合并处理操作" }),
    ),
  );
  expect(recordDecision).not.toHaveBeenCalled();
  expect(within(item).getByText("PM 代确认中")).toBeTruthy();
  await selectMenu(/^更多合并操作$/, "暂不合并…");
  changeControl(await screen.findByLabelText("暂缓原因（必填）"), {
    target: { value: "等待核对" },
  });
  fireEvent.click(screen.getByRole("button", { name: "登记暂缓" }));
  await waitFor(() =>
    expect(recordDecision).toHaveBeenCalledWith(
      "p-1",
      "Q-9",
      "hold",
      "等待核对",
      expect.any(String),
      false,
      undefined,
    ),
  );
  fireEvent.click(within(item).getByRole("button", { name: "确认合并" }));
  await waitFor(() =>
    expect(recordDecision).toHaveBeenCalledWith(
      "p-1",
      "Q-9",
      "merge",
      "",
      expect.any(String),
    ),
  );
});

test("C-777: a stuck system merge confirmation is listed with a takeover entry", async () => {
  const recordDecision = vi.fn().mockResolvedValue(undefined);
  render(
    <NeedsYouPage
      client={fakeClient({
        needsYou: async () => ({
          ...page([]),
          human_actions: [],
          stalled_system_merges: [
            merge({ id: "Q-1424", decider: "system", blocking: false }),
          ],
        }),
        recordDecision,
      })}
      projectId="p-1"
    />,
  );
  const group = await screen.findByRole("region", {
    name: "系统合并确认未决",
  });
  expect(screen.queryByText("没有需要你处理的事")).toBeNull();
  const item = within(group).getByRole("article", {
    name: "合并确认 Q-1424",
  });
  expect(within(item).queryByRole("button", { name: "确认合并" })).toBeNull();
  fireEvent.click(within(item).getByRole("button", { name: "接手处理" }));
  const dialog = screen.getByRole("dialog", { name: "接手系统合并确认" });
  expect(recordDecision).not.toHaveBeenCalled();
  fireEvent.click(within(dialog).getByRole("button", { name: "确认接手" }));
  fireEvent.click(
    await within(item).findByRole("button", { name: "确认合并" }),
  );
  await waitFor(() =>
    expect(recordDecision).toHaveBeenCalledWith(
      "p-1",
      "Q-1424",
      "merge",
      "",
      expect.any(String),
    ),
  );
});

const pmPage = (decision = merge({ decider: "role:pm", blocking: false })) => ({
  ...page([]),
  human_actions: [],
  pm_held_merges: [decision],
});

test.each(["取消", "关闭接手确认", "Escape"])(
  "PM takeover dismissed with %s restores focus without sending a decision",
  async (dismiss) => {
    const recordDecision = vi.fn();
    const applySuggestion = vi.fn();
    render(
      <NeedsYouPage
        client={fakeClient({
          needsYou: async () => pmPage(),
          recordDecision,
          applySuggestion,
        })}
        projectId="p-1"
      />,
    );
    const trigger = await screen.findByRole("button", { name: "接手处理" });
    trigger.focus();
    fireEvent.click(trigger);
    const dialog = screen.getByRole("dialog");
    expect(document.activeElement).toBe(
      within(dialog).getByRole("button", { name: "取消" }),
    );
    if (dismiss === "Escape")
      fireEvent.keyDown(within(dialog).getByRole("button", { name: "取消" }), {
        key: "Escape",
      });
    else fireEvent.click(within(dialog).getByRole("button", { name: dismiss }));
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("button", { name: "确认合并" })).toBeNull();
    expect(recordDecision).not.toHaveBeenCalled();
    expect(applySuggestion).not.toHaveBeenCalled();
    expect(screen.getByText("PM 代确认中")).toBeTruthy();
  },
);

test("PM takeover preserves pending, failure feedback and the original idempotent retry", async () => {
  let reject: (error: Error) => void = () => {};
  const recordDecision = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise<void>((_, fail) => {
          reject = fail;
        }),
    )
    .mockResolvedValue(undefined);
  render(
    <NeedsYouPage
      client={fakeClient({ needsYou: async () => pmPage(), recordDecision })}
      projectId="p-1"
    />,
  );
  fireEvent.click(await screen.findByRole("button", { name: "接手处理" }));
  fireEvent.click(screen.getByRole("button", { name: "确认接手" }));
  const submit = screen.getByRole("button", { name: "确认合并" });
  fireEvent.click(submit);
  fireEvent.click(submit);
  expect(recordDecision).toHaveBeenCalledTimes(1);
  expect((submit as HTMLButtonElement).disabled).toBe(true);
  await act(async () => reject(new Error("暂时离线")));
  expect((await screen.findByRole("alert")).textContent).toContain("暂时离线");
  expect((submit as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(submit);
  await screen.findByText("已提交");
  expect(recordDecision).toHaveBeenCalledTimes(2);
  expect(recordDecision.mock.calls[1]).toEqual(recordDecision.mock.calls[0]);
});

test.each([undefined, "queued", "running", "passed"] as const)(
  "PM takeover explains unfinished checks (%s) and keeps the merge qualification",
  async (status) => {
    const original = merge({ decider: "role:pm" });
    if (!original.merge_confirmation) throw new Error("Missing merge fixture");
    const decision: NeedsDecision = {
      ...original,
      merge_confirmation: {
        ...original.merge_confirmation,
        merge_gate_enabled: true,
        blockers: status === "passed" ? [] : ["合并检查尚未通过"],
        merge_check: status
          ? {
              status,
              completion_id: "D-9",
              attempt_id: "check-1",
              checks: [],
              updated_at: "2026-01-01T00:00:00.000Z",
            }
          : null,
      },
    };
    const recordDecision = vi.fn();
    render(
      <NeedsYouPage
        client={fakeClient({
          needsYou: async () => pmPage(decision),
          recordDecision,
        })}
        projectId="p-1"
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "接手处理" }));
    expect(!!screen.queryByText("合并检查尚未结束，请等待检查结果。")).toBe(
      status !== "passed",
    );
    fireEvent.click(screen.getByRole("button", { name: "确认接手" }));
    const submit = screen.getByRole("button", {
      name: "确认合并",
    }) as HTMLButtonElement;
    expect(submit.disabled).toBe(status !== "passed");
    expect((await menuItems(/^更多合并操作$/)).includes("仍要合并…")).toBe(
      status !== "passed",
    );
    expect(recordDecision).not.toHaveBeenCalled();
  },
);

test("a new PM merge completion requires a fresh takeover and suggestion actions stay behind it", async () => {
  let decision = merge({
    decider: "role:pm",
    suggestion: {
      option: "merge",
      rationale: "检查通过",
      stale: false,
      version: 1,
      by: "assignment:A-2",
      at: "2026-01-01T00:00:00.000Z",
    },
  });
  const client = fakeClient({ needsYou: async () => pmPage(decision) });
  const view = render(<NeedsYouPage client={client} projectId="p-1" />);
  fireEvent.click(await screen.findByRole("button", { name: "接手处理" }));
  expect(screen.queryByRole("button", { name: "按建议：确认合并" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "确认接手" }));
  expect(screen.getByRole("button", { name: "按建议：确认合并" })).toBeTruthy();
  if (!decision.merge_confirmation?.completion)
    throw new Error("Missing completion fixture");
  decision = {
    ...decision,
    merge_confirmation: {
      ...decision.merge_confirmation,
      completion: { ...decision.merge_confirmation.completion, id: "D-10" },
    },
  };
  view.rerender(<NeedsYouPage client={client} projectId="p-1" revision={1} />);
  await screen.findByRole("button", { name: "接手处理" });
  expect(screen.queryByRole("button", { name: "按建议：确认合并" })).toBeNull();
});

test("C-154: a confirmation handed over by the PM is labelled and counts down from the restarted due time", async () => {
  render(
    <NeedsYouPage
      client={fakeClient({
        needsYou: async () =>
          page([
            merge({
              id: "Q-3",
              // Opened long ago: a countdown from creation would show 0.
              waited_ms: 3_600_000,
              handed_over_from_pm: {
                at: "2026-01-01T01:00:00.000Z",
                reason:
                  "后台项目经理 A-2 已暂停，项目已无活跃后台，待处理事项转交给你。",
              },
              auto_merge: {
                minutes: 5,
                due_at: "2026-01-01T01:05:00.000Z",
                remaining_ms: 4 * 60_000 + 30_000,
              },
            }),
            merge({ id: "Q-4", card_id: "C-4" }),
          ]),
      })}
      projectId="p-1"
    />,
  );
  const handed = await screen.findByRole("article", { name: "合并确认 Q-3" });
  expect(
    within(handed).getByText("由 PM 转交").getAttribute("title"),
  ).toContain("已暂停");
  expect(handed.textContent).toContain("剩余 5 分钟");
  const direct = screen.getByRole("article", { name: "合并确认 Q-4" });
  expect(within(direct).queryByText("由 PM 转交")).toBeNull();
});

test("C-182: human snoozed confirmations show an accessible tag, reason and expiry", async () => {
  const until = "2035-01-01T04:30:00.000Z";
  render(
    <NeedsYouPage
      client={fakeClient({
        needsYou: async () =>
          page([
            {
              ...merge(),
              status: "snoozed",
              snooze: {
                reason: "等待核对",
                until,
                at: "2035-01-01T00:30:00.000Z",
                by: "human",
              },
            },
          ]),
      })}
      projectId="p-1"
    />,
  );
  expect(await screen.findByText("暂缓原因：等待核对")).toBeTruthy();
  const status = screen.getByRole("region", { name: "Q-3 状态" });
  expect(status.textContent).toContain("已暂缓至");
  const expiry = status.querySelector("time");
  expect(expiry?.dateTime).toBe(until);
  expect(expiry?.title).toContain("2035");
  expect(
    within(status)
      .getByText("等你确认")
      .querySelector("svg")
      ?.getAttribute("aria-hidden"),
  ).toBe("true");
});

test("C-179: an open action shows the pre-merge check reminder with a direct link", async () => {
  const base = page([]);
  const text =
    "合并前核对项「张良截图核对」已通过，H-1「需要连接设备」仍在挡合并，请确认是否可以完成";
  const needsYou = vi.fn().mockResolvedValue({
    ...base,
    human_actions: base.human_actions.map((h) => ({
      ...h,
      pre_merge_check_reminder: {
        label: "张良截图核对",
        text,
        at: "2031-01-01T00:00:00.000Z",
      },
    })),
  });
  render(<NeedsYouPage client={fakeClient({ needsYou })} projectId="p-1" />);
  const reminder = await screen.findByLabelText("H-1 核对项提醒");
  expect(reminder.textContent).toContain(text);
  expect(
    within(reminder).getByRole("link", { name: "在卡片中查看" }),
  ).toHaveProperty(
    "href",
    expect.stringContaining("#/p/p-1/cards/C-1?at=human-action-H-1"),
  );
});

test.each(["C-1", null])(
  "external delivery failure keeps its error icon after marking read (card %s)",
  async (card_id) => {
    let notice: NoticeView = {
      id: "ext-event",
      kind: "external_message",
      decision_id: null,
      card_id,
      question: "外部提醒未能送达，请在工作台查看待办",
      body: "外部提醒已停止重试。原事项仍可在工作台处理。",
      option: "",
      resolved_by: "system",
      proxy_authority: null,
      at: "2026-01-01T00:00:00.000Z",
      read: false,
    };
    const mark = vi.fn(async () => {
      notice = { ...notice, read: true };
      return { notice_ids: [notice.id] };
    });
    render(
      <NeedsYouPage
        projectId="p-1"
        client={fakeClient({
          needsYou: async () => ({ ...page([]), notices: [notice] }),
          markNoticesRead: mark,
        })}
      />,
    );
    const row = await screen.findByRole("article", { name: "知会 ext-event" });
    expect(within(row).getByText("外部提醒未送达")).toBeTruthy();
    expect(
      row.querySelector(".status-failed svg.status-shape-error"),
    ).not.toBeNull();
    expect(row.querySelector("svg.status-shape-success")).toBeNull();
    expect(row.classList.contains("read")).toBe(false);
    expect(within(row).queryByText("PM 代拍")).toBeNull();
    expect(
      within(row).queryByRole("link", { name: "查看拍板记录" }),
    ).toBeNull();
    if (card_id)
      expect(
        within(row).getByRole("link", { name: card_id }).getAttribute("href"),
      ).toBe("#/p/p-1/cards/C-1");
    else expect(within(row).queryByRole("link")).toBeNull();
    fireEvent.click(within(row).getByRole("button", { name: /^标为已读/ }));
    await waitFor(() => expect(mark).toHaveBeenCalledWith("p-1", [notice.id]));
    await waitFor(() => expect(row.classList.contains("read")).toBe(true));
    expect(within(row).queryByRole("button", { name: /^标为已读/ })).toBeNull();
    expect(
      row.querySelector(".status-failed svg.status-shape-error"),
    ).not.toBeNull();
    expect(row.querySelector("svg.status-shape-success")).toBeNull();
    expect(within(row).getByText("外部提醒未送达")).toBeTruthy();
  },
);

test.each(["accepted_delivery_rework", null] as const)(
  "human-only %s decisions expose no future delegation",
  async (trigger) => {
    const recordDecision = vi.fn().mockResolvedValue(undefined);
    const decision = q({
      trigger,
      category: "feature_detail",
      human_required_reason: "本次必须由人亲自确认",
      question: "退回产出修改？",
      options: [
        {
          key: "return_for_rework",
          description: "正式退回作者修改",
          impact: "重新交付并审核",
        },
        { key: "keep", description: "保留当前产出", impact: "不执行返工" },
      ],
      recommended: "return_for_rework",
    });
    render(
      <NeedsYouPage
        projectId="p-1"
        client={fakeClient({
          recordDecision,
          needsYou: async () => page([decision]),
        })}
      />,
    );
    const article = within(
      await screen.findByRole("article", { name: "拍板 Q-1" }),
    );
    expect(
      article.queryByRole("checkbox", { name: "此类问题以后由 PM 代拍" }),
    ).toBeNull();
    if (trigger === "accepted_delivery_rework") {
      expect(article.queryByText("return_for_rework")).toBeNull();
      expect(article.queryByText("keep")).toBeNull();
      expect(article.getByRole("radio", { name: /退回作者修改/ })).toBeTruthy();
      expect(article.getByRole("radio", { name: /保留当前产出/ })).toBeTruthy();
    }
    fireEvent.click(
      article.getAllByRole("radio")[0] ??
        (() => {
          throw new Error("Missing option");
        })(),
    );
    changeControl(article.getByRole("textbox"), {
      target: { value: "本人确认" },
    });
    fireEvent.click(article.getByRole("button", { name: "按所选拍板" }));
    await waitFor(() =>
      expect(recordDecision).toHaveBeenCalledWith(
        "p-1",
        "Q-1",
        "return_for_rework",
        "本人确认",
        expect.any(String),
      ),
    );
  },
);

test.each([0, 3])(
  "A3b pause banner shows %i waiting cards (C-1034: no settings link)",
  async (waiting_count) => {
    const client = fakeClient({
      needsYou: async () => ({
        decisions: [],
        human_actions: [],
        incidents: [],
        auto_merge_pause: { paused: true, waiting_count },
        waiting_merge_checks_count: 2,
      }),
    });
    render(<NeedsYouPage client={client} projectId="p-1" />);
    expect(
      await screen.findByText(`自动合并已暂停（${waiting_count} 张等待）`),
    ).toBeTruthy();
    // C-1034: the pause has no settings control; it is set from the CLI.
    expect(
      within(screen.getByLabelText("自动合并暂停")).queryByRole("link"),
    ).toBeNull();
    expect(screen.getByText(/条合并确认的检查在排队或运行中/)).toBeTruthy();
  },
);

test("A3b older servers and an unpaused project do not show a pause banner", async () => {
  render(<NeedsYouPage client={fakeClient()} projectId="p-1" />);
  await screen.findByRole("heading", { name: "Needs You" });
  expect(screen.queryByLabelText("自动合并暂停")).toBeNull();
});

test("C-383 later action close requires a reason, supports keyboard cancellation, retries and refreshes counts", async () => {
  let data: NeedsPage = {
    ...page([]),
    human_actions: [],
    incidents: [],
    later: [
      {
        kind: "human_action",
        id: "H-9",
        card_id: "C-1",
        title: "等待上线后核对",
        waiting_for: "等待项目经理放行",
      },
      {
        kind: "decision",
        id: "Q-9",
        card_id: "C-1",
        title: "等待拍板",
        waiting_for: "等待交付",
      },
    ],
  };
  let resolve: (() => void) | undefined;
  const cancelAction = vi
    .fn()
    .mockRejectedValueOnce(new Error("网络故障"))
    .mockImplementationOnce(
      () =>
        new Promise<void>((done) => {
          resolve = () => {
            data = {
              ...data,
              later: data.later?.filter((item) => item.id !== "H-9"),
            };
            done();
          };
        }),
    );
  const needsYou = vi.fn(async () => data);
  render(
    <NeedsYouPage
      client={fakeClient({ needsYou, cancelAction })}
      projectId="p-1"
    />,
  );
  const later = await screen.findByText(/稍后（2）/);
  fireEvent.click(later);
  const trigger = screen.getByRole("button", { name: "关闭 H-9（不再需要）" });
  expect(
    screen.getAllByRole("button", { name: "关闭 H-9（不再需要）" }),
  ).toHaveLength(1);
  fireEvent.click(trigger);
  let dialog = screen.getByRole("dialog", { name: "关闭待办 H-9" });
  const reason = within(dialog).getByLabelText("关闭理由（必填）");
  await waitFor(() => expect(document.activeElement).toBe(reason));
  expect(
    within(dialog).getByRole("button", { name: "确认关闭" }),
  ).toHaveProperty("disabled", true);
  fireEvent.keyDown(reason, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(document.activeElement).toBe(trigger);
  expect(cancelAction).not.toHaveBeenCalled();
  fireEvent.click(trigger);
  dialog = screen.getByRole("dialog");
  changeControl(within(dialog).getByLabelText("关闭理由（必填）"), {
    target: { value: "方案已取消" },
  });
  fireEvent.click(within(dialog).getByRole("button", { name: "确认关闭" }));
  await waitFor(() => expect(cancelAction).toHaveBeenCalledTimes(1));
  expect(await within(dialog).findByRole("alert")).toBeTruthy();
  await waitFor(() =>
    expect(document.activeElement).toBe(
      within(dialog).getByLabelText("关闭理由（必填）"),
    ),
  );
  fireEvent.click(within(dialog).getByRole("button", { name: "暂不关闭" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  fireEvent.click(trigger);
  dialog = screen.getByRole("dialog");
  expect(within(dialog).queryByRole("alert")).toBeNull();
  expect(within(dialog).getByLabelText("关闭理由（必填）")).toHaveProperty(
    "value",
    "方案已取消",
  );
  fireEvent.click(within(dialog).getByRole("button", { name: "确认关闭" }));
  fireEvent.click(within(dialog).getByRole("button", { name: "确认关闭" }));
  expect(cancelAction).toHaveBeenCalledTimes(2);
  expect(cancelAction.mock.calls[0]).toEqual(cancelAction.mock.calls[1]);
  expect(cancelAction.mock.calls[0]?.slice(0, 3)).toEqual([
    "p-1",
    "H-9",
    "方案已取消",
  ]);
  expect(
    within(dialog).getByRole("button", { name: "暂不关闭" }),
  ).toHaveProperty("disabled", true);
  await act(async () => resolve?.());
  expect(
    await screen.findByText("H-9 已关闭（不再需要），未记为完成。"),
  ).toBeTruthy();
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(await screen.findByText(/稍后（1）/)).toBeTruthy();
  await waitFor(() =>
    expect(document.activeElement).toBe(screen.getByText(/稍后（1）/)),
  );
  expect(
    screen.queryByRole("button", { name: "关闭 H-9（不再需要）" }),
  ).toBeNull();
});

test.each([
  ["assignment:A-9", "后台已完成"],
  ["system", "系统已核销"],
])(
  "host execution notice identifies %s without a decision link",
  async (author, label) => {
    render(
      <NeedsYouPage
        projectId="p-1"
        client={fakeClient({
          needsYou: async () => ({
            ...page([]),
            human_actions: [],
            notices: [
              {
                id: "host-result",
                kind: "human_action",
                decision_id: null,
                card_id: "C-1",
                question: `H-9 ${label}`,
                option: "已完成",
                body: "只读取证已完成",
                resolved_by: author,
                proxy_authority: null,
                at: "2026-01-01T00:00:00Z",
                read: false,
              },
            ],
          }),
        })}
      />,
    );
    expect(await screen.findByText(label)).toBeTruthy();
    // Folded summary and details body carry the same first line.
    expect(screen.getAllByText("只读取证已完成")).toHaveLength(2);
    expect(screen.queryByRole("link", { name: "查看拍板记录" })).toBeNull();
  },
);

test("C-383 close failures stay in document flow below the title and clear when the reason changes", async () => {
  const removeStyles = installLayoutStyles();
  try {
    render(
      <NeedsYouPage
        projectId="p-1"
        client={fakeClient({
          needsYou: async () => ({
            ...page([]),
            human_actions: [],
            incidents: [],
            later: [
              {
                kind: "human_action",
                id: "H-9",
                card_id: "C-1",
                title: "稍后事项",
                waiting_for: "等待放行",
              },
            ],
          }),
          cancelAction: async () => {
            throw new Error("网络故障");
          },
        })}
      />,
    );
    fireEvent.click(await screen.findByText(/稍后（1）/));
    fireEvent.click(
      screen.getByRole("button", { name: "关闭 H-9（不再需要）" }),
    );
    const dialog = screen.getByRole("dialog");
    const title = within(dialog).getByRole("heading", { name: "关闭待办 H-9" });
    const input = within(dialog).getByLabelText("关闭理由（必填）");
    changeControl(input, { target: { value: "不再需要" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "确认关闭" }));
    const alert = await within(dialog).findByRole("alert");
    const region = alert.parentElement;
    if (!region) throw new Error("Missing feedback region");
    expect(getComputedStyle(region).position).toBe("static");
    expect(getComputedStyle(region).maxWidth).toBe("none");
    expect(getComputedStyle(region).alignItems).toBe("stretch");
    expect(
      title.compareDocumentPosition(region) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(region.parentElement).toBe(dialog);
    changeControl(input, { target: { value: "新的关闭理由" } });
    expect(within(dialog).queryByRole("alert")).toBeNull();
  } finally {
    cleanup();
    removeStyles();
  }
});

test("C-383 successful close keeps focus beside the remaining later actions and preserves the empty summary", async () => {
  let data: NeedsPage = {
    ...page([]),
    human_actions: [],
    incidents: [],
    later: ["H-9", "H-10"].map((id) => ({
      kind: "human_action",
      id,
      card_id: "C-1",
      title: "稍后事项",
      waiting_for: "等待放行",
    })),
  };
  const client = fakeClient({
    needsYou: async () => data,
    cancelAction: async (_project, id) => {
      data = { ...data, later: data.later?.filter((item) => item.id !== id) };
    },
  });
  render(<NeedsYouPage projectId="p-1" client={client} />);
  const summary = await screen.findByText(/稍后（2）/);
  fireEvent.click(summary);
  const next = screen.getByRole("button", { name: "关闭 H-10（不再需要）" });
  const nextFocus = vi.spyOn(next, "focus");
  const summaryFocus = vi.spyOn(summary, "focus");
  const close = (id: string) => {
    fireEvent.click(
      screen.getByRole("button", { name: `关闭 ${id}（不再需要）` }),
    );
    const dialog = screen.getByRole("dialog");
    changeControl(within(dialog).getByLabelText("关闭理由（必填）"), {
      target: { value: "不再需要" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "确认关闭" }));
  };
  close("H-9");
  await waitFor(() => expect(document.activeElement).toBe(next));
  expect(nextFocus).toHaveBeenCalledWith({ preventScroll: true });
  const message = screen.getByText("H-9 已关闭（不再需要），未记为完成。");
  expect(message.closest("section")).toBe(summary.closest("section"));
  close("H-10");
  expect(screen.queryByText("H-9 已关闭（不再需要），未记为完成。")).toBeNull();
  await waitFor(() => expect(document.activeElement).toBe(summary));
  expect(summaryFocus).toHaveBeenCalledWith({ preventScroll: true });
  expect(summary.textContent).toContain("稍后（0）");
  expect(
    within(summary.closest("section") as HTMLElement).getByText(
      "没有需要你处理的事",
    ),
  ).toBeTruthy();
});

test("grouped questions show each source and attachment while answering only the current question", async () => {
  const proof = attachment({
    id: "attachment-2",
    mime: "text/plain",
    original_filename: "第二项证据.txt",
  });
  const first = q({
    trigger: null,
    category: "credential",
    question: "第一项用途",
    blocking: false,
    author_display: "开发者甲",
  });
  const second = q({
    id: "Q-2",
    trigger: null,
    category: "credential",
    question: "第二项范围",
    blocking: true,
    attachments: [proof],
    author_display: "审核者乙",
    status: "provisional",
  });
  const recordDecision = vi.fn<CardiganClient["recordDecision"]>(
    async () => undefined,
  );
  render(
    <NeedsYouPage
      projectId="p-1"
      client={fakeClient({
        needsYou: async () =>
          page([
            {
              ...first,
              blocking: true,
              question: "第一项用途（同类共 2 项）",
              grouped_decisions: [first, second],
            },
          ]),
        recordDecision,
      })}
    />,
  );
  const group = await screen.findByRole("region", { name: "同类待处理事项" });
  expect(
    within(group).getByText("本次只回答 Q-1，其余事项仍待处理。"),
  ).toBeTruthy();
  const details = within(group)
    .getByText(/Q-2 · 第二项范围/)
    .closest("details");
  if (!details) throw new Error("Missing grouped details");
  fireEvent.click(details.querySelector("summary") as HTMLElement);
  expect(details.open).toBe(true);
  expect(within(details).getByText("审核者乙")).toBeTruthy();
  expect(
    within(details)
      .getByRole("link", { name: /第二项证据/ })
      .getAttribute("href"),
  ).toBe(proof.download_path);
  expect(within(details).getByText(/阻塞工作/)).toBeTruthy();
  expect(within(details).queryByRole("radio")).toBeNull();
  const current = screen.getByRole("article", { name: "拍板 Q-1" });
  expect(current.className).toContain("urgent");
  expect(within(current).getByText("当前回答 Q-1 · 第一项用途")).toBeTruthy();
  expect(within(group).queryByRole("group", { name: /选择方案/ })).toBeNull();
  const removeStyles = installLayoutStyles();
  try {
    const summary = details.querySelector("summary");
    if (!summary) throw new Error("Missing question summary");
    expect(getComputedStyle(summary).minHeight).toBe("44px");
  } finally {
    removeStyles();
  }
  expect(
    within(current).getByRole("button", { name: "按所选回答 Q-1" }),
  ).toBeTruthy();
  fireEvent.click(within(current).getByRole("radio", { name: /合并/ }));
  fireEvent.submit(
    within(current)
      .getByRole("group", { name: "回答 Q-1：选择方案" })
      .closest("form") as HTMLFormElement,
  );
  await waitFor(() => expect(recordDecision).toHaveBeenCalled());
  expect(recordDecision.mock.calls[0]?.slice(0, 3)).toEqual([
    "p-1",
    "Q-1",
    "merge",
  ]);
});

test("structured terminal steps display and copy the exact multiline command without completing the action", async () => {
  const data = page([]);
  const terminal = {
    target: "测试机",
    login: "使用管理账号",
    command: `printf '%s\\n' 'two words' '${"a".repeat(1102)}'\nprintf 'done'`,
    expected_output: "打印 done",
    on_failure: "保留输出",
  };
  const writeText = vi.fn(async () => {}),
    completeAction = vi.fn();
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });
  render(
    <NeedsYouPage
      projectId="p-1"
      client={fakeClient({
        needsYou: async () => ({
          ...data,
          human_actions: data.human_actions.map((h) => ({ ...h, terminal })),
        }),
        completeAction,
      })}
    />,
  );
  const row = await screen.findByRole("article", { name: "执行 H-1" });
  for (const v of [
    terminal.target,
    terminal.login,
    terminal.expected_output,
    terminal.on_failure,
  ])
    expect(row.textContent).toContain(v);
  expect(row.querySelector("pre code")?.textContent).toBe(terminal.command);
  fireEvent.click(within(row).getByRole("button", { name: "复制执行命令" }));
  await waitFor(() => expect(writeText).toHaveBeenCalledWith(terminal.command));
  expect(completeAction).not.toHaveBeenCalled();
});

test("a story proposal waits for one-click confirmation; a stale version says to refresh in the row", async () => {
  const proposalPage = (version: number): NeedsPage => ({
    ...page([]),
    human_actions: [],
    story_proposals: [
      {
        card_id: "C-7",
        card_title: "需求：导出报表",
        version,
        entry_id: `C-7#${version}`,
        submitted_at: "2026-01-01T00:00:00.000Z",
        waited_ms: 60000,
        children: [
          { title: "导出接口", template_id: "dev", owner_role: "coder" },
          { title: "导出按钮", template_id: "ui", owner_role: "coder" },
        ],
      },
    ],
  });
  let data = proposalPage(2);
  const needsYou = vi.fn(async () => data);
  const confirm = vi.fn<CardiganClient["confirmStoryProposal"]>(async () => {
    throw new ApiError(409, "stale_target", "已更新");
  });
  render(
    <NeedsYouPage
      client={fakeClient({ needsYou, confirmStoryProposal: confirm })}
      projectId="p-1"
      revision={0}
    />,
  );
  const group = await screen.findByRole("region", { name: "要你处理" });
  expect(
    within(group).getByRole("heading", { name: "要你处理（1）" }),
  ).toBeTruthy();
  const row = within(group).getByRole("article", { name: "确认拆解 C-7" });
  expect(within(row).getByText("确认拆解：第 2 版，2 张子卡")).toBeTruthy();
  expect(within(row).getByText("导出接口、导出按钮")).toBeTruthy();
  expect(
    within(row)
      .getByRole("link", { name: "回到需求卡提修改意见" })
      .getAttribute("href"),
  ).toBe("#/p/p-1/cards/C-7");
  const action = within(row).getByRole("button", {
    name: "确认开卡 C-7 第 2 版",
  });
  fireEvent.click(action);
  await waitFor(() =>
    expect(confirm).toHaveBeenCalledWith("p-1", "C-7", 2, expect.any(String)),
  );
  const alert = await within(row).findByRole("alert");
  expect(alert.textContent).toContain("拆解方案已更新，请刷新后再确认");
  data = proposalPage(3);
  fireEvent.click(within(alert).getByRole("button", { name: "刷新" }));
  expect(
    await screen.findByRole("button", { name: "确认开卡 C-7 第 3 版" }),
  ).toBeTruthy();

  confirm.mockResolvedValueOnce({
    card_id: "C-7",
    version: 3,
    card_ids: ["C-8", "C-9"],
    replayed: false,
  });
  data = { ...proposalPage(3), story_proposals: [] };
  fireEvent.click(screen.getByRole("button", { name: "确认开卡 C-7 第 3 版" }));
  await waitFor(() =>
    expect(screen.queryByRole("region", { name: "要你处理" })).toBeNull(),
  );
  expect(await screen.findByText("没有需要你处理的事")).toBeTruthy();
});

test("张良's actions sit in their own group without a complete form and can be taken back (C-742)", async () => {
  const reassignAction = vi.fn(async () => undefined);
  const item = {
    id: "H-7",
    card_id: "C-1",
    instructions: "张良：换主机运维会话",
    expected_return: "新会话编号",
    why: "只能在主机上操作",
    triage: "human" as const,
    executor: "operator" as const,
    waited_ms: 0,
    due: null,
    blocked_work_items: [],
  };
  render(
    <NeedsYouPage
      projectId="p-1"
      client={fakeClient({
        needsYou: async () => ({
          decisions: [],
          human_actions: [item],
          incidents: [],
        }),
        reassignAction,
      })}
    />,
  );
  const article = await screen.findByRole("article", { name: "执行 H-7" });
  expect(article.closest("section")?.getAttribute("aria-label")).toBe(
    "交给张良",
  );
  expect(screen.queryByRole("region", { name: "要你处理" })).toBeNull();
  expect(screen.queryByText(/件事等你处理/)).toBeNull();
  expect(within(article).getByText("待张良执行")).toBeTruthy();
  expect(screen.queryByText("没有需要你处理的事")).toBeNull();
  expect(
    within(article).queryByRole("button", { name: "确认已完成" }),
  ).toBeNull();
  expect(within(article).queryByLabelText("H-7 执行结果")).toBeNull();
  fireEvent.click(within(article).getByRole("button", { name: "改由我处理" }));
  await waitFor(() =>
    expect(reassignAction).toHaveBeenCalledWith(
      "p-1",
      "H-7",
      "owner",
      "所有者改为自己处理",
      expect.any(String),
    ),
  );
});

test("C-750: finished cards wait in 待你标记完成 with PM's note and a link to mark done", async () => {
  render(
    <NeedsYouPage
      projectId="p-1"
      client={fakeClient({
        needsYou: async () => ({
          decisions: [],
          human_actions: [],
          incidents: [],
          cards_to_close: [
            {
              card_id: "C-23",
              card_title: "整理发布规则",
              template: "general",
              required_work_items: 0,
              close_request: {
                reason: "规则已写进文档",
                set_by: "assignment:A-4",
                set_at: "2026-01-01T00:00:00.000Z",
              },
              since: "2026-01-01T00:00:00.000Z",
              waited_ms: 2 * 3600000,
            },
            {
              card_id: "C-24",
              card_title: "调查卡",
              template: "investigation",
              required_work_items: 2,
              close_request: null,
              since: null,
              waited_ms: null,
            },
          ],
        }),
      })}
    />,
  );
  const group = await screen.findByRole("region", { name: "要你处理" });
  expect(
    within(group).getByRole("heading", { name: "要你处理（2）" }),
  ).toBeTruthy();
  const asked = within(group).getByRole("article", {
    name: "待你标记完成 C-23",
  });
  expect(within(asked).getByText("规则已写进文档")).toBeTruthy();
  expect(within(asked).getByText("已等待 2 小时")).toBeTruthy();
  expect(
    within(asked)
      .getByRole("link", { name: "标记完成 C-23" })
      .getAttribute("href"),
  ).toBe("#/p/p-1/cards/C-23");
  const auto = within(group).getByRole("article", {
    name: "待你标记完成 C-24",
  });
  expect(within(auto).getByText("2 个必需工作项已全部通过")).toBeTruthy();
  expect(screen.queryByText("没有需要你处理的事")).toBeNull();
});

/** C-917, synthetic SEN-C-515: two questions of one card for the owner. */
const raisedBy = (id: string, name: string) => ({
  author: `assignment:A-${id}`,
  employee: { id: `E-${id}`, name, title: "项目经理", avatar: null },
});
const q834 = q({
  id: "Q-834",
  trigger: null,
  blocking: false,
  question: "请你确认：设计验收是否通过",
  same_card_pending: [
    {
      id: "Q-835",
      question: "请你确认：锁定界面和玩家规则",
      ...raisedBy("7", "林黛玉"),
    },
  ],
  ...raisedBy("6", "王熙凤"),
});
const q835 = q({
  id: "Q-835",
  trigger: null,
  blocking: false,
  question: "请你确认：锁定界面和玩家规则",
  same_card_pending: [
    {
      id: "Q-834",
      question: "请你确认：设计验收是否通过",
      ...raisedBy("6", "王熙凤"),
    },
  ],
  ...raisedBy("7", "林黛玉"),
});

test("C-917: each question of a card with two for you counts the other and names its title and raiser", async () => {
  render(
    <NeedsYouPage
      client={fakeClient({ needsYou: async () => page([q834, q835]) })}
      projectId="p-1"
    />,
  );
  for (const [id, other, name] of [
    ["Q-834", "请你确认：锁定界面和玩家规则", "林黛玉"],
    ["Q-835", "请你确认：设计验收是否通过", "王熙凤"],
  ] as const) {
    const row = await screen.findByRole("article", { name: `拍板 ${id}` });
    // Seen on the folded row (its status), and as the list's heading.
    expect(
      within(row)
        .getAllByText("本卡还有 1 条待你拍板")
        .map((e) => e.closest("[data-ui=badge]") !== null),
    ).toEqual([true, false]);
    const list = within(row).getByRole("list", { name: "本卡其它待拍板" });
    expect(list.textContent).toContain(other);
    expect(list.textContent).toContain("发起方");
    expect(list.textContent).toContain(name);
    expect(row.textContent).not.toContain("同卡有新答复");
  }
});

test("C-917: after an answer the other question is marked possibly stale and still answers; a second answer asks to refresh", async () => {
  const marked = q({
    ...q835,
    same_card_pending: [],
    possibly_stale: { decision_id: "Q-834", at: "2026-01-01T00:00:00.000Z" },
  });
  const recordDecision = vi
    .fn()
    .mockRejectedValueOnce(
      new ApiError(409, "illegal_transition", "Cannot apply resolve"),
    )
    .mockResolvedValue(undefined);
  render(
    <NeedsYouPage
      client={fakeClient({
        needsYou: async () => page([marked]),
        recordDecision,
      })}
      projectId="p-1"
    />,
  );
  const row = await screen.findByRole("article", { name: "拍板 Q-835" });
  expect(
    within(row).getAllByText("同卡有新答复，内容可能过时").length,
  ).toBeGreaterThan(0);
  expect(within(row).queryByText(/本卡还有/u)).toBeNull();
  fireEvent.click(within(row).getByRole("radio", { name: /合并/u }));
  const submit = within(row).getByRole("button", { name: "按所选拍板" });
  expect((submit as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(submit);
  expect(
    await within(row).findByText("这条拍板已经处理过了，请刷新后查看。"),
  ).toBeTruthy();
});
