import { createRoot } from "react-dom/client";
import { App } from "../src/App.js";
import type { PreferencesView } from "../src/api.js";
import { fakeClient, NOW } from "../src/testing/fixtures.js";
import { launchSettingsFixture } from "../src/testing/launch-settings-fixture.js";
import {
  GENERAL_CONTENT,
  projectTemplatesApi,
} from "../src/testing/project-templates.js";
import "@fontsource-variable/inter";
import "@fontsource-variable/noto-sans-sc";
import "@fontsource-variable/jetbrains-mono";
import "../src/components/ui/theme.css";
import { settingsPanels } from "./settings-panels-data.js";

// C-1044 evidence: the C-1034 settings fixture plus four synthetic project
// templates — the built-in “通用” (used by p-1), “前端团队” copied from it and
// edited once (v2, used by 2 projects), “空白起步” (blank, v1) and “旧版流程”
// (switched off). In memory only: no backend, live data or credential.
Date.now = () => new Date(NOW).getTime();
const preferences: PreferencesView = {
  auto_merge_after_minutes: null,
  merge_gate_enabled: false,
  flow_version: 5,
  cross_card_read: true,
  auto_merge_paused: false,
  system_auto_assign_verifiers: true,
  system_reminders: false,
  system_reminder_policy: null,
  review_max_rounds: 5,
  independent_review_max_rounds: 3,
  review_max_rounds_ceiling: 20,
  merge_confirm_stall_after_minutes: 60,
  merge_confirm_snooze_default_minutes: 240,
  merge_confirm_snooze_max_minutes: 4320,
  decision_delegation: { spending: false, publish: true },
};
const templates = projectTemplatesApi(() => NOW);
const at = (day: number) =>
  `2025-12-${String(day).padStart(2, "0")}T08:00:00.000Z`;
templates.entries.set("frontend", {
  status: "active",
  projects: ["p-2", "p-3"],
  versions: [
    {
      template_id: "frontend",
      version: 1,
      content: { ...GENERAL_CONTENT, name: "通用（副本）" },
      origin: { kind: "template", template_id: "general", version: 1 },
      created_at: at(20),
      created_by: "human:M-1",
    },
    {
      template_id: "frontend",
      version: 2,
      content: {
        ...GENERAL_CONTENT,
        name: "前端团队",
        description: "Web 前端项目：多一个前端工程师，检查命令跑 Web 构建",
        preferences: {
          ...GENERAL_CONTENT.preferences,
          cross_card_read: true,
          high_risk_paths: [".github/**", "deploy/**", "apps/web/src/api.ts"],
        },
        check_commands: {
          ...GENERAL_CONTENT.check_commands,
          build: "pnpm --filter @cardigan/web build",
        },
        roles: [
          ...GENERAL_CONTENT.roles,
          {
            role_id: "frontend_engineer",
            source: "default_pack",
            harness: "codex",
            launch_profile_ref: "codex-astra",
          },
        ],
        machines: ["local", "builder"],
      },
      origin: { kind: "edit" },
      created_at: at(28),
      created_by: "human:M-1",
    },
  ],
});
templates.entries.set("blank-start", {
  status: "active",
  projects: [],
  versions: [
    {
      template_id: "blank-start",
      version: 1,
      content: {
        ...GENERAL_CONTENT,
        name: "空白起步",
        description: "",
        roles: [],
        preferences: {},
        check_commands: {
          install: "true",
          build: "true",
          test: "true",
          lint: "true",
          deps: "true",
          e2e: "true",
        },
      },
      origin: { kind: "blank" },
      created_at: at(29),
      created_by: "human:M-1",
    },
  ],
});
templates.entries.set("legacy-flow", {
  status: "inactive",
  projects: ["p-4"],
  versions: [
    {
      template_id: "legacy-flow",
      version: 1,
      content: {
        ...GENERAL_CONTENT,
        name: "旧版流程",
        preferences: { flow_version: 3, review_max_rounds: 3 },
      },
      origin: { kind: "project", project_id: "p-4" },
      created_at: at(10),
      created_by: "human:M-1",
    },
  ],
});
const client = fakeClient({
  ...settingsPanels,
  ...templates,
  launchSettings: async () => structuredClone(launchSettingsFixture),
  preferences: async () => preferences,
});
const root = document.getElementById("root");
if (!root) throw new Error("Missing screenshot fixture root");
createRoot(root).render(<App client={client} />);
