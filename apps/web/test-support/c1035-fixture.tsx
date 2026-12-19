import { createRoot } from "react-dom/client";
import { App } from "../src/App.js";
import type { PreferencesView } from "../src/api.js";
import { fakeClient, NOW } from "../src/testing/fixtures.js";
import "@fontsource-variable/inter";
import "@fontsource-variable/noto-sans-sc";
import "@fontsource-variable/jetbrains-mono";
import "../src/components/ui/theme.css";

// C-1035 evidence: one synthetic preference record (C-455 values, 对外发布
// delegated, 花钱 not), no backend, live data or credential. `?fail` makes
// every authorization write fail, to show the failure state.
Date.now = () => new Date(NOW).getTime();
const fail = new URLSearchParams(location.search).has("fail");
let preferences: PreferencesView = {
  auto_merge_after_minutes: null,
  merge_gate_enabled: false,
  flow_version: 5,
  cross_card_read: true,
  auto_merge_paused: false,
  review_max_rounds: 5,
  independent_review_max_rounds: 3,
  review_max_rounds_ceiling: 20,
  decision_delegation: { spending: false, publish: true },
};
const update = (patch: Partial<PreferencesView>) => {
  preferences = { ...preferences, ...patch };
};
const refuse = () => {
  if (fail) throw new Error("测试：服务暂时不可用");
};
const client = fakeClient({
  subscribe: (_project, stream) => {
    stream.status("live");
    return () => {};
  },
  preferences: async () => preferences,
  setPmMergeConfirmation: async (_p, value) => {
    refuse();
    update({ pm_merge_confirmation: value });
  },
  setDelegation: async (_p, category, value) => {
    refuse();
    update({
      decision_delegation: {
        ...preferences.decision_delegation,
        [category]: value,
      },
    });
  },
});
const root = document.getElementById("root");
if (!root) throw new Error("Missing screenshot fixture root");
createRoot(root).render(<App client={client} />);
