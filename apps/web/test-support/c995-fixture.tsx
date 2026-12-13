import { createRoot } from "react-dom/client";
import { App } from "../src/App.js";
import {
  ApiError,
  type CardDetail,
  type CommentEditInput,
  type MemberView,
} from "../src/api.js";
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

// C-995 evidence only: one synthetic card whose timeline holds the signed-in
// member's comments (one edited twice), another member's comment and an
// Agent comment. No backend, database or production data; names are made up.
// `window.__c995Fail = true` makes the next save fail.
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
const detail = cardDetail({
  card: { ...card, title: "评论编辑合成卡片" },
  attachments: [],
  deliveries: [],
  reviews: [],
  timeline: [
    timelineEntry({
      id: "C-1#8",
      event_seq: 8,
      type: "comment",
      author: "human",
      member: me,
      body: "导出前请再核对一次列宽，窄屏下不要出现横向滚动。",
      created_at: ago(2),
    }),
    timelineEntry({
      id: "C-1#7",
      event_seq: 7,
      type: "comment",
      author: "assignment:A-2279",
      employee: engineer,
      author_role: "frontend_engineer",
      body: "已按要求调整表头对齐，截图见交付。",
      created_at: ago(6),
    }),
    timelineEntry({
      id: "C-1#6",
      event_seq: 6,
      type: "comment",
      author: "human",
      member: other,
      body: "另一位成员的评论，没有编辑入口。",
      created_at: ago(9),
    }),
    timelineEntry({
      id: "C-1#5",
      event_seq: 5,
      type: "comment",
      author: "human",
      member: me,
      body: "列表页的筛选改成下拉菜单，@沈清 看一下窄屏。",
      mentions: ["@沈清"],
      created_at: ago(30),
      edited: { revision: 3, at: ago(12), by: "human" },
      revisions: [
        {
          revision: 1,
          body: "列表页的筛选改成下拉菜单。",
          mentions: [],
          author: "human",
          created_at: ago(30),
        },
        {
          revision: 2,
          body: "列表页的筛选改成下拉菜单，窄屏也要看。",
          mentions: [],
          author: "human",
          created_at: ago(20),
        },
        {
          revision: 3,
          body: "列表页的筛选改成下拉菜单，@沈清 看一下窄屏。",
          mentions: ["@沈清"],
          author: "human",
          created_at: ago(12),
        },
      ],
    }),
  ],
  counts: { timeline: 4, deliveries: 0, reviews: 0, open_decisions: 0 },
});
const flags = window as unknown as { __c995Fail?: boolean };
const client = fakeClient({
  subscribe: (_project, callbacks) => {
    callbacks.status("live");
    return () => {};
  },
  card: async () => detail as CardDetail,
  me: async () => ({ member: me }),
  mentionCandidates: async () => ({
    employees: [
      { ...engineer, related: true },
      {
        id: "E-4",
        name: "顾言",
        title: "代码审核",
        avatar: null,
        related: true,
      },
    ],
  }),
  editComment: async (_project, _card, input: CommentEditInput) => {
    if (flags.__c995Fail)
      throw new ApiError(
        409,
        "illegal_transition",
        "这条评论已被替换，请修改替换后的评论",
      );
    return { id: input.entry_id, body: input.body, mentions: [] };
  },
});
const root = document.getElementById("root");
if (!root) throw new Error("Missing fixture root");
createRoot(root).render(<App client={client} />);
