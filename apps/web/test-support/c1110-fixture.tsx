import { createRoot } from "react-dom/client";
import { App } from "../src/App.js";
import {
  ApiError,
  type CardDetail,
  type CardListItem,
  type CrossProjectLinks,
  type CrossProjectLinkView,
  type ProjectGroupsView,
  type ProjectSummary,
} from "../src/api.js";
import { card, cardDetail, fakeClient } from "../src/testing/fixtures.js";
import "@fontsource-variable/inter";
import "@fontsource-variable/noto-sans-sc";
import "@fontsource-variable/jetbrains-mono";
import "../src/components/ui/theme.css";

// C-1110 evidence (C-1109 方案 B): the open project fnk-collab (FNKC) is in
// the group FNK with fnk-app (FNKA) and fuenke (FNKD). C-12 links FNKA-C-5
// (in progress), FNKA-C-9 (blocked) and FNKD-C-3 (merged) and is linked by
// FNKD-C-7; C-14 links FNKA-C-11 (cancelled); C-16 links FNKA-C-6. The data
// of C-1109's prototype, so the screenshots compare with its design images.
// `?role=member` is a member granted FNKA and FNKC only: every FNKD end is
// its number and 无权查看. `?save=fail` refuses a group save, `?save=hold`
// never answers one. In memory only: no backend, live data or real account.
const now = "2026-12-30T08:00:00.000Z";
Date.now = () => Date.parse(now);
const query = new URLSearchParams(location.search);
const member = query.get("role") === "member";

const projectRows = [
  ["fnk-app", "FNKA", "📦", "FNK"],
  ["fuenke", "FNKD", "📘", "FNK"],
  ["fnk-collab", "FNKC", "🤝", "FNK"],
  ["cardigan", "CDG", "🧶"],
  ["sentinel", "SEN", "🛰️"],
  ["kestrel", "KES", "🎮"],
  ["garden", "GDN", "🌿"],
] as const;
const grants = new Set(["fnk-app", "fnk-collab", "cardigan"]);
let groups: { name: string; projects: string[]; updated_at: string }[] = [
  {
    name: "FNK",
    projects: ["fnk-app", "fuenke", "fnk-collab"],
    updated_at: "2026-12-27T15:00:00.000Z",
  },
];
const groupOf = (id: string) => groups.find((g) => g.projects.includes(id));
const projects = (): ProjectSummary[] => {
  const listed = projectRows.filter(([id]) => !member || grants.has(id));
  return listed.map(([id, code, icon]) => {
    const group = groupOf(id);
    const together =
      group &&
      group.projects.filter((p) => listed.some(([l]) => l === p)).length > 1;
    return {
      id,
      name: id,
      code,
      created_at: now,
      icon,
      icon_is_default: false,
      ...(together ? { group: group.name } : {}),
    };
  });
};
const groupsView = (): ProjectGroupsView => ({
  groups: groups.map((g) => ({
    name: g.name,
    projects: g.projects.map((id) => {
      const row = projectRows.find(([p]) => p === id);
      return { id, code: row?.[1] ?? null, name: id };
    }),
    updated_at: g.updated_at,
  })),
  projects: projectRows.map(([id, code]) => ({
    id,
    code,
    name: id,
    group: groupOf(id)?.name ?? null,
  })),
});

const end = (
  id: string,
  title: string,
  extra: Partial<CrossProjectLinkView & { access: "granted" }> = {},
): CrossProjectLinkView => {
  const [code, ...local] = id.split("-");
  const project = projectRows.find(([, c]) => c === code)?.[0] ?? "";
  if (member && !grants.has(project)) return { id, access: "forbidden" };
  return {
    id,
    access: "granted",
    same_group: true,
    project_id: project,
    local_id: local.join("-"),
    title,
    status: "in_progress",
    merged: false,
    blocked: false,
    ...extra,
  };
};
const links: Record<string, CrossProjectLinks> = {
  "C-12": {
    links: [
      end("FNKA-C-5", "库存接口按批次返回"),
      end("FNKA-C-9", "批次锁定与释放", { blocked: true }),
      end("FNKD-C-3", "批次字段文档方案", { status: "done", merged: true }),
    ],
    linked_by: [end("FNKD-C-7", "协同方案总览", { status: "review" })],
  },
  "C-14": {
    links: [end("FNKA-C-11", "离线库存快照", { status: "cancelled" })],
    linked_by: [],
  },
  "C-16": {
    links: [end("FNKA-C-6", "评论推送接口", { status: "todo" })],
    linked_by: [],
  },
};
const cardOf = (
  id: string,
  title: string,
  status: CardListItem["status"],
  priority: number,
): CardListItem => ({
  ...card,
  id,
  title,
  status,
  priority,
  why: "进行中",
  waiting_on: [],
  next_owners: [],
  updated_at: now,
  attachment_count: 0,
  progress: { completed: 1, total: 3 },
  ...(links[id] ? { cross_project: links[id] } : {}),
});
const cards: CardListItem[] = [
  cardOf("C-12", "协同编辑读取批次库存", "in_progress", 1),
  cardOf("C-14", "离线草稿合并", "in_progress", 2),
  cardOf("C-15", "编辑器工具栏重排", "review", 2),
  cardOf("C-16", "评论通知接入", "todo", 3),
];
const base = cardDetail();
const detail = (id: string): CardDetail => {
  const listed = cards.find((c) => c.id === id) ?? cards[0];
  return {
    ...base,
    project_id: "fnk-collab",
    card: {
      ...base.card,
      ...listed,
      goal: "协同编辑打开文档时按批次读取库存，库存锁定期间禁止改动对应段落。",
      acceptance_criteria: [],
      related_cards: [],
      created_at: "2026-12-28T02:00:00.000Z",
    },
    relations: {
      ...base.relations,
      ...(links[id] ? { cross_project: links[id] } : {}),
    },
  } as CardDetail;
};

const client = fakeClient({
  subscribe: (_project, callbacks) => {
    callbacks.status("live");
    return () => {};
  },
  me: async () =>
    member
      ? {
          member: null,
          role: "member",
          projects: [...grants].map((id) => ({ id, role: "member" })),
        }
      : { member: null, role: "owner", projects: null },
  projects: async () => projects(),
  cards: async (project, filter) => ({
    project_id: project,
    filter,
    cards: project === "fnk-collab" ? cards : [],
    counts: { total: cards.length, needs_me: 0, agent: 0 },
    ...(project === "fnk-collab" ? { cross_project_column: true } : {}),
  }),
  card: async (_project, id) => detail(id),
  projectGroups: async () => groupsView(),
  setProjectGroup: async (name, members) => {
    const save = query.get("save");
    if (save === "hold") return new Promise(() => {});
    await new Promise((done) => setTimeout(done, 200));
    if (save === "fail")
      throw new ApiError(
        409,
        "project_group_rejected",
        "项目 sentinel 已在别的组里",
      );
    groups = [
      ...groups.filter((g) => g.name !== name),
      { name, projects: [...members], updated_at: now },
    ];
    return groupsView();
  },
  clearProjectGroup: async (name) => {
    groups = groups.filter((g) => g.name !== name);
    return groupsView();
  },
});
const root = document.getElementById("root");
if (!root) throw new Error("Missing fixture root");
createRoot(root).render(<App client={client} />);
