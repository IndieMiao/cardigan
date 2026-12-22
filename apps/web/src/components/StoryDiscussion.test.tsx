// @vitest-environment jsdom
import type { TimelineEntryId } from "@cardigan/domain";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { fakeClient } from "../testing/fixtures.js";
import { StoryDiscussion } from "./StoryDiscussion.js";

afterEach(cleanup);
const group_id = "C-1#2" as TimelineEntryId;
const story = {
  discussion_rounds: 0,
  question_groups: [
    {
      id: group_id,
      questions: [
        { question: "布局？", recommended: "一列", impact: "容易阅读" },
        { question: "顺序？", recommended: "按时间", impact: "新内容在后" },
        { question: "颜色？", recommended: "灰", impact: "沿用主题" },
      ],
    },
  ],
};
const props = (addComment = vi.fn(), reload = vi.fn()) => ({
  client: fakeClient({ addComment }),
  projectId: "p",
  cardId: "C-1",
  story,
  closed: false,
  reload,
});
const field = (n: number) =>
  screen.getByRole("textbox", { name: `第 ${n} 题回答` }) as HTMLInputElement;
const question = (n: number) =>
  screen.getAllByRole("listitem")[n - 1] as HTMLElement;
const recommend = (n: number) =>
  screen.getByRole("button", { name: `第 ${n} 题按推荐` });
const submitOf = (n: number) =>
  within(screen.getByRole("form", { name: `第 ${n} 题` })).getByRole("button", {
    name: "提交",
  });

test("C-1075: every open question waits for the human with its own answer field, 提交 and 按推荐; 全部按推荐 heads the checklist", () => {
  render(<StoryDiscussion {...props()} />);
  expect(screen.getAllByText("待你回答")).toHaveLength(3);
  expect(screen.queryByRole("radio")).toBeNull();
  expect(screen.getAllByRole("button").map((b) => b.textContent)).toEqual([
    "全部按推荐",
    "提交",
    "按推荐",
    "提交",
    "按推荐",
    "提交",
    "按推荐",
  ]);
  for (const n of [1, 2, 3]) {
    expect(field(n).value).toBe("");
    expect(within(question(n)).getByText("待你回答")).toBeDefined();
  }
  // Without a proposal nothing is drafted on the recommendation yet.
  expect(screen.queryByText("未答：方案暂按推荐写，你回答后会改")).toBeNull();
});

test("C-1075: 按推荐 writes that question at once; a failure shows the reason under it and keeps typed text and the retry key", async () => {
  const addComment = vi
      .fn()
      .mockRejectedValueOnce(new TypeError())
      .mockResolvedValue({ id: "C-1#3" }),
    reload = vi.fn();
  render(<StoryDiscussion {...props(addComment, reload)} />);
  fireEvent.change(field(3), { target: { value: "蓝" } });
  fireEvent.click(recommend(2));
  const alert = await screen.findByRole("alert");
  expect(question(2).contains(alert)).toBe(true);
  expect(field(3).value).toBe("蓝");
  expect(reload).not.toHaveBeenCalled();
  fireEvent.click(recommend(2));
  await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
  expect(addComment).toHaveBeenCalledTimes(2);
  expect(addComment.mock.calls[1]).toEqual(addComment.mock.calls[0]);
  expect(addComment).toHaveBeenCalledWith(
    "p",
    "C-1",
    {
      body: "按推荐",
      story_discussion: { action: "accept_recommended", group_id, number: 2 },
    },
    expect.any(String),
  );
  expect(screen.queryByRole("alert")).toBeNull();
  // No optimistic update: that question stays locked until the reload.
  fireEvent.click(recommend(2));
  expect(addComment).toHaveBeenCalledTimes(2);
  expect(recommend(2).getAttribute("aria-disabled")).toBe("true");
  expect(field(3).value).toBe("蓝");
});

test("C-1075: 提交 sends only that question's typed answer; Enter submits it, a blank answer is refused under the question", async () => {
  const addComment = vi.fn().mockResolvedValue({ id: "C-1#3" }),
    reload = vi.fn();
  render(<StoryDiscussion {...props(addComment, reload)} />);
  fireEvent.click(submitOf(1));
  const alert = screen.getByRole("alert");
  expect(alert.textContent).toBe("请先填写回答");
  expect(question(1).contains(alert)).toBe(true);
  expect(document.activeElement).toBe(field(1));
  expect(addComment).not.toHaveBeenCalled();
  fireEvent.change(field(1), { target: { value: " 两列 " } });
  fireEvent.change(field(3), { target: { value: "蓝" } });
  fireEvent.submit(screen.getByRole("form", { name: "第 1 题" }));
  await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
  expect(addComment).toHaveBeenCalledTimes(1);
  expect(addComment).toHaveBeenCalledWith(
    "p",
    "C-1",
    {
      body: "提交回答",
      story_discussion: {
        action: "answer",
        group_id,
        number: 1,
        answer: "两列",
      },
    },
    expect.any(String),
  );
  // The other questions are untouched and still writable.
  expect(field(3).value).toBe("蓝");
  expect(recommend(3).getAttribute("aria-disabled")).toBeNull();
});

test("C-1075: 全部按推荐 targets the displayed group without asking; closed checklists offer no inputs", async () => {
  const addComment = vi.fn().mockResolvedValue({ id: "C-1#3" }),
    reload = vi.fn();
  render(<StoryDiscussion {...props(addComment, reload)} />);
  fireEvent.change(field(2), { target: { value: "倒序" } });
  fireEvent.click(screen.getByRole("button", { name: "全部按推荐" }));
  await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(addComment).toHaveBeenLastCalledWith(
    "p",
    "C-1",
    {
      body: "全部按推荐",
      story_discussion: { action: "accept_defaults", group_id },
    },
    expect.any(String),
  );
  expect(recommend(1).getAttribute("aria-disabled")).toBe("true");
  cleanup();
  render(<StoryDiscussion {...props(addComment, reload)} closed />);
  expect(screen.queryByRole("button")).toBeNull();
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(screen.getAllByText("待你回答")).toHaveLength(3);
});

test("C-1075: typed answers are not kept when the page is left and nothing asks first", () => {
  const view = render(<StoryDiscussion {...props()} />);
  const unload = () => {
    const event = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  };
  fireEvent.change(field(1), { target: { value: "两列" } });
  expect(unload()).toBe(false);
  view.unmount();
  render(<StoryDiscussion {...props()} />);
  expect(field(1).value).toBe("");
});

test("C-1075: settled questions show how; a legacy proposal default and any open question under an unconfirmed proposal wait for the human", () => {
  const sources = ["answer", "accepted_default", "proposal_default"] as const;
  const proposal = {
    version: 1,
    entry_id: "C-1#9" as TimelineEntryId,
    submitted_at: "2026-01-01T00:00:00.000Z",
    children: [],
  };
  const view = render(
    <StoryDiscussion
      {...props()}
      story={{
        discussion_rounds: 1,
        proposals: [proposal],
        question_groups: [
          {
            id: group_id,
            questions: [
              ...sources.map((source, i) => ({
                question: `问题 ${i + 1}`,
                recommended: "一列",
                impact: "容易阅读",
                resolution: { source, value: "一列", entry_id: group_id },
              })),
              { question: "问题 4", recommended: "灰", impact: "沿用主题" },
            ],
          },
        ],
      }}
    />,
  );
  expect(within(question(1)).getByText("已回答：一列")).toBeDefined();
  expect(within(question(2)).getByText("已按推荐：一列")).toBeDefined();
  for (const n of [3, 4]) {
    expect(within(question(n)).getByText("待你回答")).toBeDefined();
    expect(
      within(question(n)).getByText("未答：方案暂按推荐写，你回答后会改"),
    ).toBeDefined();
    expect(field(n)).toBeDefined();
  }
  expect(within(question(1)).queryByText("待你回答")).toBeNull();
  expect(
    screen.getByRole("heading", { name: "需求澄清 · 1 轮" }),
  ).toBeDefined();
  view.unmount();
  // A confirmed proposal no longer stands on the recommendation.
  render(
    <StoryDiscussion
      {...props()}
      story={{
        ...story,
        proposals: [
          {
            ...proposal,
            confirmed: {
              at: proposal.submitted_at,
              entry_id: proposal.entry_id,
              card_ids: [],
            },
          },
        ],
      }}
    />,
  );
  expect(screen.queryByText("未答：方案暂按推荐写，你回答后会改")).toBeNull();
});
