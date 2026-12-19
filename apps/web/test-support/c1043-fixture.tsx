import { createRoot } from "react-dom/client";
import { App } from "../src/App.js";
import type { PreferencesView } from "../src/api.js";
import { fakeClient, NOW } from "../src/testing/fixtures.js";
import { launchSettingsFixture } from "../src/testing/launch-settings-fixture.js";
import { projectNewApi } from "../src/testing/project-new.js";
import { projectTemplatesApi } from "../src/testing/project-templates.js";
import "@fontsource-variable/inter";
import "@fontsource-variable/noto-sans-sc";
import "@fontsource-variable/jetbrains-mono";
import "../src/components/ui/theme.css";
import { settingsPanels } from "./settings-panels-data.js";

// C-1043 evidence: the C-1044 settings fixture plus three synthetic
// new-project records — “Alpha 商城” stopped at the GitHub step (failed,
// reason shown), “Beta 看板” waiting for the GitHub App install (running),
// “Gamma 工具” done. Two templates to choose from (通用, 网页应用). In memory
// only: no backend, live data, credential or real command.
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
const records = projectNewApi([
  { project: "gamma", name: "Gamma 工具", code: "GAM" },
  {
    project: "alpha",
    name: "Alpha 商城",
    code: "ALP",
    repo_url: "git@github.com:acme/alpha-shop.git",
  },
  { project: "beta", name: "Beta 看板", code: "BET" },
]);
records.finish("gamma");
records.advance("alpha", "项目 alpha，代号 ALP");
records.advance("alpha", "按项目模板 general 第 1 版：10 个角色、6 项偏好");
records.fail(
  "alpha",
  "github：gh 没有登录；在主机运行 gh auth login 后重试",
);
records.advance("beta", "项目 beta，代号 BET");
records.advance("beta", "按项目模板 general 第 1 版：10 个角色、6 项偏好");
records.advance(
  "beta",
  "私有仓库 https://github.com/acme/beta（基线 main），检查工作流已提交，六步命令都是 true",
);
records.wait(
  "beta",
  "https://github.com/apps/cardigan-bot/installations/new",
);
const client = fakeClient({
  ...settingsPanels,
  ...projectTemplatesApi(() => NOW),
  ...records.client,
  launchSettings: async () => structuredClone(launchSettingsFixture),
  preferences: async () => preferences,
});
const root = document.getElementById("root");
if (!root) throw new Error("Missing screenshot fixture root");
createRoot(root).render(<App client={client} />);
