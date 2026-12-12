import { createRoot } from "react-dom/client";
import { App } from "../src/App.js";
import type { MemberView, TimelineEntryView } from "../src/api.js";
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

// C-975 evidence only: two synthetic projects (codes CDG and SEN), one card
// each whose timeline holds an Agent comment, a single system event and a
// member comment that pastes the other project's full timeline number. No
// backend, database or production data; names are made up.
Date.now = () => Date.parse(NOW);
const ago = (minutes: number) =>
  new Date(Date.parse(NOW) - minutes * 60_000).toISOString();
const me: MemberView = {
  id: "M-1",
  name: "周明",
  title: "所有者",
  avatar: null,
};
const engineer = {
  id: "E-3",
  name: "沈清",
  title: "前端工程师",
  avatar: null,
};
const projects = [
  { id: "cardigan", name: "Cardigan", code: "CDG", created_at: NOW },
  { id: "sensen", name: "Sensen", code: "SEN", created_at: NOW },
];
const cards: Record<
  string,
  {
    card: string;
    comment: number;
    event: number;
    pasted: number;
    other: { project: string; card: string; entry: string; code: string };
  }
> = {
  cardigan: {
    card: "C-970",
    comment: 3,
    event: 2,
    pasted: 4,
    other: { project: "sensen", card: "C-697", entry: "C-697#76", code: "SEN" },
  },
  sensen: {
    card: "C-697",
    comment: 76,
    event: 75,
    pasted: 77,
    other: {
      project: "cardigan",
      card: "C-970",
      entry: "C-970#3",
      code: "CDG",
    },
  },
};
const detail = (projectId: string) => {
  const c = cards[projectId] ?? cards.cardigan;
  if (!c) throw new Error("missing fixture card");
  const id = (n: number) => `${c.card}#${n}`;
  const full = `${c.other.code}-${c.other.entry}`;
  const timeline: TimelineEntryView[] = [
    timelineEntry({
      id: id(c.pasted),
      card_id: c.card,
      event_seq: c.pasted,
      type: "comment",
      author: "human",
      member: me,
      body: `同 ${full} 的结论。`,
      references: [
        {
          kind: "timeline_entry",
          id: full,
          exists: true,
          status: "active",
          card_id: c.other.card,
          project_id: c.other.project,
          local_id: c.other.entry,
        } as unknown as TimelineEntryView["references"][number],
      ],
      created_at: ago(1),
    }),
    timelineEntry({
      id: id(c.comment),
      card_id: c.card,
      event_seq: c.comment,
      type: "comment",
      author: "assignment:A-2279",
      employee: engineer,
      author_role: "frontend_engineer",
      body: "已按验收标准自查，附图见交付。",
      created_at: ago(30),
    }),
    timelineEntry({
      id: id(c.event),
      card_id: c.card,
      event_seq: c.event,
      type: "status_change",
      event_type: "work_item_assigned",
      author: "system",
      body: "系统按角色 frontend_engineer 自动指派 W-1 给 E-3",
      created_at: ago(60),
    }),
  ];
  return cardDetail({
    card: {
      ...card,
      id: c.card as never,
      project_id: projectId as never,
      title: "时间线合成卡片",
    },
    attachments: [],
    deliveries: [],
    reviews: [],
    timeline,
    counts: {
      timeline: timeline.length,
      deliveries: 0,
      reviews: 0,
      open_decisions: 0,
    },
  });
};
const client = fakeClient({
  subscribe: (_project, callbacks) => {
    callbacks.status("live");
    return () => {};
  },
  projects: async () => projects,
  card: async (projectId) => detail(projectId),
  me: async () => ({ member: me }),
});
const root = document.getElementById("root");
if (!root) throw new Error("Missing fixture root");
createRoot(root).render(<App client={client} />);
