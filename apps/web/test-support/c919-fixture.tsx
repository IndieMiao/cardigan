import { createRoot } from "react-dom/client";
import { App } from "../src/App.js";
import { executionDisplayKey } from "../src/execution-display.js";
import { executionSortKey } from "../src/execution-sort.js";
import { executionDisplayFixture } from "../src/testing/execution-display-fixture.js";
import { fakeClient } from "../src/testing/fixtures.js";
import "@fontsource-variable/inter";
import "@fontsource-variable/noto-sans-sc";
import "@fontsource-variable/jetbrains-mono";
import "../src/components/ui/theme.css";

// C-919 evidence only: the C-314 synthetic Assignments (A-4 PM Ops, A-5 host
// ops and the external A-8 PM front desk are standing; A-6 is released).
// No network client or database.
Date.now = () => new Date("2026-11-15T07:47:30Z").getTime();
const params = new URLSearchParams(location.search);
localStorage.setItem(
  executionDisplayKey("p-1"),
  JSON.stringify({
    mode: params.get("mode") ?? "table",
    grouped: params.get("grouped") === "1",
  }),
);
localStorage.setItem(executionSortKey("p-1"), params.get("sort") ?? "desc");
const data = executionDisplayFixture();
const root = document.getElementById("root");
if (!root) throw new Error("Missing fixture root");
createRoot(root).render(
  <App
    client={fakeClient({
      subscribe: (_project, callbacks) => {
        callbacks.status("live");
        return () => {};
      },
      execution: async () => data,
    })}
  />,
);
