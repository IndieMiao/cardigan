import { createRoot } from "react-dom/client";
import { App } from "../src/App.js";
import { ApiError, type RunModeInput, type RunModeView } from "../src/api.js";
import { card, cardDetail, fakeClient, NOW } from "../src/testing/fixtures.js";
import "@fontsource-variable/inter";
import "@fontsource-variable/noto-sans-sc";
import "@fontsource-variable/jetbrains-mono";
import "../src/components/ui/theme.css";

// C-897 synthetic data: the page-skeleton's seven cards plus a run mode the
// page answers itself (no server or database). `?mode=normal|slow|rest`
// picks the starting mode; `&until=<minutes>` sets its restore time from the
// fixed clock. Switching checks the same ranges as the server (C-896) and
// answers its messages, so the refused case shows a real-shaped error.
Date.now = () => new Date(NOW).getTime();
const params = new URLSearchParams(location.search);
const startMode = (params.get("mode") ?? "normal") as RunModeView["mode"];
const untilMinutes = params.get("until");
const at = (minutes: number) =>
  new Date(new Date(NOW).getTime() + minutes * 60000).toISOString();
let runMode: RunModeView = {
  mode: startMode,
  until:
    startMode !== "normal" && untilMinutes ? at(Number(untilMinutes)) : null,
  patrol_interval_minutes:
    startMode === "rest" ? null : startMode === "slow" ? 120 : 30,
  updated_at: at(-30),
  updated_by: startMode === "normal" ? null : "M-1",
};

function switchMode(input: RunModeInput): RunModeView {
  const refuse = (message: string) => {
    throw new ApiError(400, "validation_failed", message);
  };
  if (input.until !== null && Date.parse(input.until) <= Date.now())
    refuse("恢复时间必须晚于当前时间");
  const interval = input.patrol_interval_minutes;
  if (
    interval !== undefined &&
    !(Number.isSafeInteger(interval) && interval >= 30 && interval <= 1440)
  )
    refuse("巡检间隔必须是 30 到 1440 分钟之间的整数");
  runMode = {
    mode: input.mode,
    until: input.until,
    patrol_interval_minutes:
      input.mode === "slow"
        ? (interval ?? 180)
        : input.mode === "rest"
          ? null
          : 30,
    updated_at: new Date(Date.now()).toISOString(),
    updated_by: "M-1",
  };
  return runMode;
}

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
  title:
    i === 1 ? "核对卡片页工具栏、长标题与下一步负责人" : `示例任务 ${i + 1}`,
  status,
  waiting_on: [],
  why: "等待下一步处理",
  priority: i % 5,
  attachment_count: i,
}));
const client = fakeClient({
  subscribe: (_project, callbacks) => {
    callbacks.status("live");
    return () => {};
  },
  cards: async (_project, filter) => ({
    project_id: "p-1",
    filter,
    cards,
    counts: { total: 7, needs_me: 0, agent: 7 },
  }),
  card: async () => cardDetail({ card: cards[1], attachments: [] }),
  executionCapacity: async () => ({
    agents: [
      {
        machine_id: "fixture",
        label: "示例机器",
        running: 2,
        total_running: 4,
        limit: 6,
        max_limit: 8,
        queued: 1,
        merge_check_slots: 0,
      },
    ],
    merge_checks: [
      { machine_id: "fixture-ci", running: 1, limit: 3, queued: 0 },
    ],
    merge_config_invalid: false,
  }),
  runMode: async () => runMode,
  setRunMode: async (input) => switchMode(input),
});
const root = document.getElementById("root");
if (!root) throw new Error("Missing root");
createRoot(root).render(<App client={client} />);
