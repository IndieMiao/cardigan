import type {
  StoryProposal,
  StoryQuestionGroup,
  StoryReply,
  TimelineEntryId,
} from "@cardigan/domain";
import { createRoot } from "react-dom/client";
import { App } from "../src/App.js";
import { ApiError, type CardDetail } from "../src/api.js";
import type { StreamCallbacks } from "../src/stream.js";
import {
  card,
  cardDetail,
  fakeClient,
  NOW,
  timelineEntry,
} from "../src/testing/fixtures.js";
import "@fontsource-variable/inter";
import "@fontsource-variable/noto-sans-sc";
import "@fontsource-variable/jetbrains-mono";
import "../src/components/ui/theme.css";

// C-1075 evidence only: one story card with a proposal waiting for
// confirmation and one checklist of four questions: the first answered, the
// second a legacy proposal default (open since C-1074), the last two open.
// `?fail=1` makes the first write fail like a dropped connection; the retry
// succeeds and the next read shows the server's resolution. Writes follow the
// domain rules (answer, accept_recommended, accept_defaults). No network
// client, database or production data.
Date.now = () => Date.parse(NOW);
const id = (n: number) => `C-1#${n}` as TimelineEntryId;
type Question = StoryQuestionGroup["questions"][number];
const questions: Question[] = [
  {
    question: "合成问题 1：报表按哪种格式导出？",
    recommended: "CSV（UTF-8 带 BOM）",
    impact: "Excel 直接打开不乱码",
    resolution: {
      source: "answer",
      value: "CSV 和 XLSX 都要",
      entry_id: id(4),
    },
  },
  {
    question: "合成问题 2：导出范围是否跟随当前筛选？",
    recommended: "跟随当前筛选",
    impact: "与看板所见一致",
    resolution: {
      source: "proposal_default",
      value: "跟随当前筛选",
      entry_id: id(5),
    },
  },
  {
    question: "合成问题 3：是否包含已取消的卡片？",
    recommended: "不包含",
    impact: "报表更短",
  },
  {
    question: "合成问题 4：文件名怎么起？",
    recommended: "项目代号加日期",
    impact: "按日期排序方便",
  },
];
const group = { id: id(3), questions } as StoryQuestionGroup;
const proposal: StoryProposal = {
  version: 1,
  entry_id: id(5),
  submitted_at: NOW,
  children: [
    {
      title: "导出数据接口",
      template_id: "dev",
      goal: "按当前筛选返回卡片编号、标题、状态和最近更新时间。",
      acceptance_criteria: ["只返回当前筛选的卡片"],
      depends_on: [],
      priority: 3,
      owner_role: "coder",
    },
    {
      title: "导出按钮与下载",
      template_id: "ui",
      goal: "在看板工具栏旁提供导出按钮。",
      acceptance_criteria: ["按钮遵守界面规范"],
      depends_on: [1],
      priority: 2,
      owner_role: "frontend_engineer",
      state_and_save: "无写入",
    },
  ],
};
let seq = 5;
let failNext = new URLSearchParams(location.search).has("fail");
const extra: CardDetail["timeline"] = [];
function detail(): CardDetail {
  return cardDetail({
    card: {
      ...card,
      title: "合成需求卡：导出看板报表",
      goal: "合成需求：把看板上的卡片导出成报表。",
      acceptance_criteria: [],
      story: {
        discussion_rounds: 1,
        question_groups: [group],
        proposals: [proposal],
      },
    },
    timeline: [
      ...extra,
      timelineEntry({
        id: id(5),
        event_seq: 5,
        body: "拆解方案第 1 版（合成）",
        author: "assignment:A-2",
        author_display: "合成 PM",
      }),
      timelineEntry({
        id: id(4),
        event_seq: 4,
        body: `提交回答\n\n${id(3)} 第 1 题：CSV 和 XLSX 都要`,
        author: "human",
        author_display: "合成用户",
      }),
      timelineEntry({
        id: id(3),
        event_seq: 3,
        body: "问题清单（合成）",
        author: "assignment:A-2",
        author_display: "合成 PM",
      }),
    ],
    counts: {
      timeline: 3 + extra.length,
      deliveries: 0,
      reviews: 0,
      open_decisions: 0,
    },
  });
}
const listeners = new Set<StreamCallbacks>();
const state = { reads: 0, pending: 0, writes: [] as unknown[] };
const open = (q: Question) =>
  !q.resolution || q.resolution.source === "proposal_default";
const client = fakeClient({
  subscribe: (_project, callbacks) => {
    listeners.add(callbacks);
    callbacks.status("live");
    callbacks.ready();
    return () => listeners.delete(callbacks);
  },
  card: async () => {
    state.pending += 1;
    await new Promise((resolve) => setTimeout(resolve, 120));
    state.pending -= 1;
    state.reads += 1;
    return detail();
  },
  confirmStoryProposal: async () => {
    throw new ApiError(409, "illegal_transition", "合成环境不开卡");
  },
  addComment: async (_project, _card, input) => {
    const reply = (input as { story_discussion?: StoryReply }).story_discussion;
    state.writes.push(reply);
    await new Promise((resolve) => setTimeout(resolve, 120));
    if (failNext) {
      failNext = false;
      throw new ApiError(503, "unavailable", "连接中断（合成）");
    }
    seq += 1;
    const entry_id = id(seq);
    const lines: string[] = [];
    questions.forEach((q, i) => {
      const number = i + 1;
      if (!open(q) || !reply) return;
      let resolution: Question["resolution"];
      if (reply.action === "answer" && reply.number === number)
        resolution = { source: "answer", value: reply.answer, entry_id };
      else if (
        reply.action === "accept_defaults" ||
        (reply.action === "accept_recommended" && reply.number === number)
      )
        resolution = {
          source: "accepted_default",
          value: q.recommended,
          entry_id,
        };
      if (!resolution) return;
      lines.push(`${group.id} 第 ${number} 题：${resolution.value}`);
      questions[i] = { ...q, resolution };
    });
    extra.unshift(
      timelineEntry({
        id: entry_id,
        event_seq: seq,
        body: [input.body, ...lines].join("\n\n"),
        author: "human",
        author_display: "合成用户",
      }),
    );
    for (const listener of listeners)
      listener.change({ stream: "C-1", seq, type: "comment_posted" });
    return { id: entry_id };
  },
});
Object.assign(window, { __c1075: { state } });
const root = document.getElementById("root");
if (!root) throw new Error("Missing fixture root");
createRoot(root).render(<App client={client} />);
