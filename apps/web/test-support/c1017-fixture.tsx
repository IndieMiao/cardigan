import { createRoot } from "react-dom/client";
import { App } from "../src/App.js";
import type { ExecutionCapacity } from "../src/api.js";
import { executionDisplayFixture } from "../src/testing/execution-display-fixture.js";
import { card, fakeClient, NOW } from "../src/testing/fixtures.js";
import "@fontsource-variable/inter";
import "@fontsource-variable/noto-sans-sc";
import "@fontsource-variable/jetbrains-mono";
import "../src/components/ui/theme.css";

// C-1017 synthetic data: the machine counts of the owner's screenshot on
// C-1016 (4 Agent machines, 2 CI targets), 7 cards and the C-314 execution
// fixture (8 Assignments). Fixed clock; no server or database.
Date.now = () => new Date(NOW).getTime();
const machine = (
  id: string,
  running: number,
  limit: number,
  queued: number,
) => ({
  machine_id: id,
  label: id,
  running,
  total_running: running,
  limit,
  max_limit: 16,
  queued,
  merge_check_slots: 0,
});
const capacity: ExecutionCapacity = {
  agents: [
    machine("cardigan-ci", 7, 8, 0),
    machine("local", 4, 4, 2),
    machine("mac-mini", 6, 6, 1),
    machine("steamdeck", 1, 1, 0),
  ],
  merge_checks: [
    {
      machine_id: "github-actions",
      executor_type: "github",
      running: 2,
      limit: 16,
      queued: 0,
    },
    {
      machine_id: "github-actions-sensen",
      executor_type: "github",
      running: 1,
      limit: 4,
      queued: 0,
    },
  ],
  merge_config_invalid: false,
};
const cards = (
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
  title: `示例任务 ${i + 1}`,
  status,
  waiting_on: [],
  why: "等待下一步处理",
  priority: i % 5,
}));
const root = document.getElementById("root");
if (!root) throw new Error("Missing fixture root");
createRoot(root).render(
  <App
    client={fakeClient({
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
      execution: async () => executionDisplayFixture(),
      executionDiagnostics: async () => ({
        available: true,
        configuration: [],
        sessions: [],
      }),
      executionRuns: async (_project, id) => {
        const runs = executionDisplayFixture().runs.filter(
          (r) => r.assignment_id === id,
        );
        return { runs, total: runs.length, next_cursor: null };
      },
      executionCapacity: async () => capacity,
    })}
  />,
);
