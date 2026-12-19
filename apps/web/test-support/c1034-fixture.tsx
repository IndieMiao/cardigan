import { createRoot } from "react-dom/client";
import { App } from "../src/App.js";
import type { PreferencesView } from "../src/api.js";
import { fakeClient, NOW } from "../src/testing/fixtures.js";
import { launchSettingsFixture } from "../src/testing/launch-settings-fixture.js";
import "@fontsource-variable/inter";
import "@fontsource-variable/noto-sans-sc";
import "@fontsource-variable/jetbrains-mono";
import "../src/components/ui/theme.css";
import { settingsPanels } from "./settings-panels-data.js";

// C-1034 evidence: one synthetic preference record (C-455 values), the C-479
// panel data (2 machines, 3 roles, 3 templates) and the C-518 launch settings
// (4 profiles, 4 Providers). No backend, live data or credential.
Date.now = () => new Date(NOW).getTime();
let preferences: PreferencesView = {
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
const update = (patch: Partial<PreferencesView>) => {
  preferences = { ...preferences, ...patch };
};
const client = fakeClient({
  ...settingsPanels,
  launchSettings: async () => structuredClone(launchSettingsFixture),
  preferences: async () => preferences,
  setPreferences: async (_p, minutes) =>
    update({ auto_merge_after_minutes: minutes }),
  setSystemRules: async (_p, input) => update(input),
  setCrossCardRead: async (_p, value) => update({ cross_card_read: value }),
  setAutoMerge: async (_p, value) =>
    update({ auto_merge: value ? "on" : "off" }),
  setPmMergeConfirmation: async (_p, value) =>
    update({ pm_merge_confirmation: value }),
  setDelegation: async (_p, category, value) =>
    update({
      decision_delegation: {
        ...preferences.decision_delegation,
        [category]: value,
      },
    }),
});
const root = document.getElementById("root");
if (!root) throw new Error("Missing screenshot fixture root");
createRoot(root).render(<App client={client} />);
