import { createRoot } from "react-dom/client";
import { App } from "../src/App.js";
import type { CardDetail, MemberView } from "../src/api.js";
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

// C-962 evidence only: one synthetic card whose timeline holds the signed-in
// member's comments (one retracted), another member's comment, Agent and PM
// comments (one retracted), two deliveries (one by a long-named author) and a
// review with their results. No backend, database or production data; names
// are made up.
Date.now = () => Date.parse(NOW);
const ago = (minutes: number) =>
  new Date(Date.parse(NOW) - minutes * 60_000).toISOString();
const me: MemberView = {
  id: "M-1",
  name: "周明",
  title: "所有者",
  avatar: null,
};
const other: MemberView = {
  id: "M-2",
  name: "陈晓",
  title: "成员",
  avatar: null,
};
const engineer = {
  id: "E-3",
  name: "沈清",
  title: "前端工程师",
  avatar: null,
};
const longName = {
  id: "E-5",
  name: "欧阳长名字的前端工程师示例",
  title: "前端工程师",
  avatar: null,
};
const pm = {
  id: "E-6",
  name: "许然",
  title: "PM",
  avatar: null,
};
const reviewer = {
  id: "E-4",
  name: "顾言",
  title: "代码审核",
  avatar: null,
};
const detail = cardDetail({
  card: { ...card, title: "时间线合成卡片" },
  attachments: [],
  deliveries: [
    {
      id: "V-1",
      work_item_id: "W-1",
      kind: "code",
      summary: "时间挪到右上角，自己的评论加竖线。",
      subject: { kind: "git_head", value: "a".repeat(40) },
      status: "accepted",
    },
    {
      id: "V-2",
      work_item_id: "W-1",
      kind: "code",
      summary: "长名作者的交付，头部放不下时结论和时间换到名字下方。",
      subject: { kind: "git_head", value: "b".repeat(40) },
      status: "accepted",
    },
  ] as unknown as CardDetail["deliveries"],
  reviews: [
    {
      id: "R-1",
      work_item_id: "W-2",
      delivery_id: "V-1",
      target_sha: "a".repeat(40),
      verdict: "approved",
      issues: [],
    },
  ] as unknown as CardDetail["reviews"],
  timeline: [
    timelineEntry({
      id: "C-1#8",
      event_seq: 8,
      type: "comment",
      author: "human",
      member: me,
      body: "im 私聊功能是否在",
      created_at: ago(0),
    }),
    timelineEntry({
      id: "C-1#11",
      event_seq: 11,
      type: "delivery",
      delivery_id: "V-2",
      work_item_id: "W-1",
      author: "assignment:A-99999",
      employee: longName,
      author_role: "frontend_engineer",
      created_at: ago(2),
    }),
    timelineEntry({
      id: "C-1#10",
      event_seq: 10,
      type: "comment",
      author: "human",
      member: me,
      body: "自己的评论已撤回。",
      retracted: true,
      created_at: ago(3),
    }),
    timelineEntry({
      id: "C-1#9",
      event_seq: 9,
      type: "comment",
      author: "assignment:A-2282",
      employee: pm,
      author_role: "pm",
      body: "PM 的评论，样式不变。",
      created_at: ago(4),
    }),
    timelineEntry({
      id: "C-1#7",
      event_seq: 7,
      type: "comment",
      author: "assignment:A-2279",
      employee: engineer,
      author_role: "frontend_engineer",
      body: "已核：与 C-1#2 时间线条目一致，无补充。",
      created_at: ago(1),
    }),
    timelineEntry({
      id: "C-1#6",
      event_seq: 6,
      type: "comment",
      author: "human",
      member: other,
      body: "这条是另一位成员的评论，样式不变。",
      created_at: ago(5),
    }),
    timelineEntry({
      id: "C-1#5",
      event_seq: 5,
      type: "review",
      review_id: "R-1",
      author: "assignment:A-2281",
      employee: reviewer,
      author_role: "reviewer",
      created_at: ago(20),
    }),
    timelineEntry({
      id: "C-1#4",
      event_seq: 4,
      type: "delivery",
      delivery_id: "V-1",
      work_item_id: "W-1",
      author: "assignment:A-2279",
      employee: engineer,
      author_role: "frontend_engineer",
      created_at: ago(40),
    }),
    timelineEntry({
      id: "C-1#3",
      event_seq: 3,
      type: "comment",
      author: "assignment:A-2279",
      employee: engineer,
      author_role: "frontend_engineer",
      body: "这条评论已撤回。",
      retracted: true,
      created_at: ago(60),
    }),
    timelineEntry({
      id: "C-1#2",
      event_seq: 2,
      type: "comment",
      author: "human",
      member: me,
      body: "第二条自己的评论：亮暗主题都要能看出竖线和底色。",
      created_at: ago(90),
    }),
  ],
  counts: { timeline: 10, deliveries: 2, reviews: 1, open_decisions: 0 },
});
const client = fakeClient({
  subscribe: (_project, callbacks) => {
    callbacks.status("live");
    return () => {};
  },
  card: async () => detail,
  me: async () => ({ member: me }),
});
const root = document.getElementById("root");
if (!root) throw new Error("Missing fixture root");
createRoot(root).render(<App client={client} />);
