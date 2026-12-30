import { createRoot } from "react-dom/client";
import { App } from "../src/App.js";
import { ApiError, type ProjectSummary } from "../src/api.js";
import { card, fakeClient, NOW } from "../src/testing/fixtures.js";
import "@fontsource-variable/inter";
import "@fontsource-variable/noto-sans-sc";
import "@fontsource-variable/jetbrains-mono";
import "../src/components/ui/theme.css";

// C-1105 evidence: seven synthetic projects, the first with an icon its
// owner set (🎮), the others on the C-1104 defaults; seven synthetic cards
// as on the page skeleton. `?role=member` signs in as a member, `?save=fail`
// refuses every icon write, `?save=hold` never answers one. In memory only:
// no backend, live data or real account.
Date.now = () => new Date(NOW).getTime();
const query = new URLSearchParams(location.search);
const names = [
  ["kestrel", "KES", "🎮"],
  ["sparrow", "SPA"],
  ["heron", "HER"],
  ["falcon", "FAL"],
  ["osprey", "OSP"],
  ["plover", "PLO"],
  ["wren", "WRE"],
] as const;
const defaults = ["🦊", "🐳", "🌵", "🍄", "🚀", "🎯", "🧩"];
let projects: ProjectSummary[] = names.map(([name, code, icon], i) => ({
  id: `p-${i + 1}`,
  name,
  code,
  created_at: NOW,
  icon: icon ?? defaults[i] ?? "🦊",
  icon_is_default: icon === undefined,
}));
const statuses = [
  "todo",
  "in_progress",
  "review",
  "awaiting_merge",
  "backlog",
  "cancelled",
  "done",
] as const;
const cards = statuses.map((status, i) => ({
  ...card,
  id: `C-${i + 1}`,
  title: `示例任务 ${i + 1}`,
  status,
  priority: i % 5,
  waiting_on: [],
  why: "等待下一步处理",
}));
const client = fakeClient({
  subscribe: (_project, callbacks) => {
    callbacks.status("live");
    return () => {};
  },
  me: async () =>
    query.get("role") === "member"
      ? {
          member: null,
          role: "member",
          projects: projects.map((p) => ({ id: p.id, role: "member" })),
        }
      : { member: null, role: "owner", projects: null },
  projects: async () => projects,
  setProjectIcon: async (projectId, icon) => {
    const save = query.get("save");
    if (save === "hold") return new Promise(() => {});
    await new Promise((done) => setTimeout(done, 200));
    if (save === "fail")
      throw new ApiError(500, "internal", "写入项目图标失败");
    const position = projects.findIndex((p) => p.id === projectId);
    projects = projects.map((p, i) =>
      p.id === projectId
        ? {
            ...p,
            icon: icon ?? defaults[i] ?? "🦊",
            icon_is_default: icon === null,
          }
        : p,
    );
    const updated = projects[position];
    if (!updated) throw new ApiError(404, "not_found", "项目不存在");
    return updated;
  },
  cards: async (_project, filter) => ({
    project_id: "p-1",
    filter,
    cards,
    counts: { total: 7, needs_me: 0, agent: 7 },
  }),
});
const root = document.getElementById("root");
if (!root) throw new Error("Missing root");
createRoot(root).render(<App client={client} />);
