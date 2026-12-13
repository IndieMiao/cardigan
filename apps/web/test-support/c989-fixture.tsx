import { createRoot } from "react-dom/client";
import { App } from "../src/App.js";
import type { CardListItem, MemberAdminRow } from "../src/api.js";
import { ApiError } from "../src/api.js";
import { card, fakeClient, NOW } from "../src/testing/fixtures.js";
import "@fontsource-variable/inter";
import "@fontsource-variable/noto-sans-sc";
import "@fontsource-variable/jetbrains-mono";
import "../src/components/ui/theme.css";

// C-989 evidence only: the page-skeleton fixture's seven synthetic cards (the
// cards page is the reference) and four synthetic members in memory: the
// administrator, a member with two grants, an observer and a deactivated
// member who never signed in. Saving a grant for 王五 (M-3) always fails.
// `?member` signs in as 李四 (a member), to show the page refused. No
// backend, database or production data.
Date.now = () => new Date(NOW).getTime();
const params = new URLSearchParams(location.search);
const cards: CardListItem[] = (
  [
    "todo",
    "in_progress",
    "review",
    "awaiting_merge",
    "backlog",
    "cancelled",
    "done",
  ] as const
).map((status, i) => ({
  ...card,
  id: `C-${i + 1}`,
  title:
    i === 1 ? "核对卡片页工具栏、长标题与下一步负责人" : `示例任务 ${i + 1}`,
  status,
  waiting_on: [],
  why: "等待下一步处理",
  priority: i % 5,
  attachment_count: i,
}));
const hoursAgo = (h: number) =>
  new Date(Date.parse(NOW) - h * 3_600_000).toISOString();
const projects = [
  { id: "p-1", name: "Cardigan 自己" },
  { id: "p-2", name: "合成项目二" },
];
let members: MemberAdminRow[] = [
  {
    id: "M-1",
    name: "邵杰",
    title: "所有者",
    avatar: "/avatars/v1/cao-cao/head-64.webp",
    role: "owner",
    login: "owner",
    status: "active",
    last_login_at: hoursAgo(1),
    grants: null,
  },
  {
    id: "M-2",
    name: "李四",
    title: "前端",
    avatar: "/avatars/v1/guan-yu/head-64.webp",
    role: "member",
    login: "lisi",
    status: "active",
    last_login_at: hoursAgo(30),
    grants: [
      { project_id: "p-1", role: "member" },
      { project_id: "p-2", role: "observer" },
    ],
  },
  {
    id: "M-3",
    name: "王五",
    title: "产品",
    avatar: null,
    role: "observer",
    login: "wangwu",
    status: "active",
    last_login_at: hoursAgo(200),
    grants: [{ project_id: "p-1", role: "observer" }],
  },
  {
    id: "M-4",
    name: "赵六",
    title: "外包",
    avatar: null,
    role: "member",
    login: "zhaoliu",
    status: "inactive",
    last_login_at: null,
    grants: [],
  },
];
const writes: unknown[] = [];
Object.assign(window, { __c989: { writes } });
const slow = () => new Promise((r) => setTimeout(r, 150));
const put = (id: string, patch: Partial<MemberAdminRow>) => {
  members = members.map((m) => (m.id === id ? { ...m, ...patch } : m));
  return members.find((m) => m.id === id) as MemberAdminRow;
};
const client = fakeClient({
  subscribe: (_project, callbacks) => {
    callbacks.status("live");
    return () => {};
  },
  projects: async () =>
    projects.map((p) => ({ ...p, created_at: NOW, code: "CDG" })),
  me: async () =>
    params.has("member")
      ? {
          member: { id: "M-2", name: "李四", title: "前端", avatar: null },
          role: "member",
          projects: [{ id: "p-1", role: "member" }],
        }
      : {
          member: { id: "M-1", name: "邵杰", title: "所有者", avatar: null },
          role: "owner",
          projects: null,
        },
  cards: async (_project, filter) => ({
    project_id: "p-1",
    filter,
    cards,
    counts: { total: 7, needs_me: 0, agent: 7 },
  }),
  members: async () => ({ members, projects }),
  setMemberRole: async (id, role) => {
    writes.push({ id, role });
    await slow();
    return put(id, { role });
  },
  setMemberGrants: async (id, grants) => {
    writes.push({ id, grants });
    await slow();
    if (id === "M-3")
      throw new ApiError(400, "validation_failed", "合成失败：项目授权未保存");
    return put(id, { grants });
  },
  setMemberActive: async (id, active) => {
    writes.push({ id, active });
    await slow();
    return put(id, { status: active ? "active" : "inactive" });
  },
  inviteMember: async (input) => {
    writes.push({ invite: input });
    await slow();
    return {
      id: "INV-5",
      role: input.role,
      grants: input.grants,
      expires_at: new Date(
        Date.parse(NOW) + (input.hours ?? 72) * 3_600_000,
      ).toISOString(),
      token: "c989-synthetic-token-not-a-secret",
    };
  },
});
const root = document.getElementById("root");
if (!root) throw new Error("Missing root");
createRoot(root).render(<App client={client} />);
