import { describe, expect, test } from "vitest";
import { ROUTE_TEMPLATES, requestRoute, requestSection } from "./http.js";

/**
 * C-1011: every route the Workbench answers to GET, with an example path
 * whose identifiers (`PID`, `ID…`) must never reach the template. One line
 * per handler in `server.ts` and the modules it delegates to.
 */
const P = "/api/projects/PID";
const T = "/api/projects/:project_id";
const READS: readonly (readonly [string, string])[] = [
  ["/api/session", "/api/session"],
  ["/api/me", "/api/me"],
  ["/api/me/feishu", "/api/me/feishu"],
  ["/api/projects", "/api/projects"],
  ["/api/offsite", "/api/offsite"],
  ["/api/process-health", "/api/process-health"],
  ["/api/run-mode", "/api/run-mode"],
  ["/api/refs/resolve", "/api/refs/resolve"],
  ["/api/shared-files", "/api/shared-files"],
  ["/api/shared-files/versions", "/api/shared-files/versions"],
  ["/api/shared-files/download", "/api/shared-files/download"],
  ["/api/device-pairings/status", "/api/device-pairings/status"],
  ["/api/device-pairings/init-script", "/api/device-pairings/init-script"],
  [`/api/avatars/${"a".repeat(64)}`, "/api/avatars/:sha256"],
  ["/api/members", "/api/members"],
  ["/api/project-templates", "/api/project-templates"],
  ["/api/project-templates/ID1", "/api/project-templates/:id"],
  ["/api/project-template-choices", "/api/project-template-choices"],
  ["/api/project-new", "/api/project-new"],
  ["/api/project-new/ID1", "/api/project-new/:project"],
  ["/api/project-new/ID1/staff", "/api/project-new/:project/staff"],
  ["/api/project-new-staff", "/api/project-new-staff"],
  ["/api/feishu-settings", "/api/feishu-settings"],
  ["/api/launch-settings", "/api/launch-settings"],
  ["/api/launch-settings/profiles", "/api/launch-settings/profiles"],
  ["/api/launch-settings/models", "/api/launch-settings/models"],
  [`${P}/cards`, `${T}/cards`],
  [`${P}/cards/version`, `${T}/cards/version`],
  [`${P}/cards/ID1`, `${T}/cards/:id`],
  [`${P}/cards/ID1/mentions`, `${T}/cards/:id/mentions`],
  [`${P}/cards/ID1/attachment-refs`, `${T}/cards/:id/attachment-refs`],
  [
    `${P}/cards/ID1/attachment-refs/ID2`,
    `${T}/cards/:id/attachment-refs/:attachment_id`,
  ],
  [
    `${P}/cards/ID1/attachment-refs/ID2/thumbnail`,
    `${T}/cards/:id/attachment-refs/:attachment_id/thumbnail`,
  ],
  [
    `${P}/cards/ID1/attachment-refs/ID2/preview`,
    `${T}/cards/:id/attachment-refs/:attachment_id/preview`,
  ],
  [
    `${P}/cards/ID1/attachment-refs/ID2/poster`,
    `${T}/cards/:id/attachment-refs/:attachment_id/poster`,
  ],
  [`${P}/favorites`, `${T}/favorites`],
  [`${P}/needs-you`, `${T}/needs-you`],
  [`${P}/needs-you/counts`, `${T}/needs-you/counts`],
  [`${P}/needs-you/version`, `${T}/needs-you/version`],
  [`${P}/notices`, `${T}/notices`],
  [`${P}/snapshot`, `${T}/snapshot`],
  [`${P}/activity`, `${T}/activity`],
  [`${P}/stream`, `${T}/stream`],
  [`${P}/preferences`, `${T}/preferences`],
  [`${P}/release-notes`, `${T}/release-notes`],
  [`${P}/decision-history`, `${T}/decision-history`],
  [`${P}/capability-guides`, `${T}/capability-guides`],
  [`${P}/employees`, `${T}/employees`],
  [`${P}/employees/options`, `${T}/employees/options`],
  [`${P}/execution`, `${T}/execution`],
  [`${P}/execution/capacity`, `${T}/execution/capacity`],
  [`${P}/execution/diagnostics`, `${T}/execution/diagnostics`],
  [
    `${P}/execution/assignments/ID1/runs`,
    `${T}/execution/assignments/:id/runs`,
  ],
  [
    `${P}/execution/assignments/ID1/diff`,
    `${T}/execution/assignments/:id/diff`,
  ],
  [`${P}/attachments/ID1`, `${T}/attachments/:id`],
  [`${P}/attachments/ID1/thumbnail`, `${T}/attachments/:id/thumbnail`],
  [`${P}/attachments/ID1/preview`, `${T}/attachments/:id/preview`],
  [`${P}/attachments/ID1/poster`, `${T}/attachments/:id/poster`],
  [`${P}/uploads/ID1`, `${T}/uploads/:id`],
  [`${P}/prechecks/ID1`, `${T}/prechecks/:attempt_id`],
  [`${P}/merge-checks/ID1`, `${T}/merge-checks/:attempt_id`],
  [`${P}/merge-batches/ID1`, `${T}/merge-batches/:id`],
  [`${P}/card-templates`, `${T}/card-templates`],
  [`${P}/card-templates/ID1`, `${T}/card-templates/:id`],
  [`${P}/card-templates/ID1/history`, `${T}/card-templates/:id/history`],
  [`${P}/roles`, `${T}/roles`],
  [`${P}/roles/ID1`, `${T}/roles/:id`],
  [`${P}/roles/ID1/history`, `${T}/roles/:id/history`],
  [`${P}/roles/ID1/export`, `${T}/roles/:id/export`],
  [`${P}/memory`, `${T}/memory`],
  [`${P}/memory/layers`, `${T}/memory/layers`],
  [`${P}/memory/proposals`, `${T}/memory/proposals`],
  [`${P}/memory/confirmations`, `${T}/memory/confirmations`],
  [`${P}/memory/events`, `${T}/memory/events`],
  [`${P}/memory/delegations`, `${T}/memory/delegations`],
  [`${P}/memory/assets/ID1`, `${T}/memory/assets/:id`],
  [`${P}/memory/entries/ID1`, `${T}/memory/entries/:key`],
  [`${P}/memory/entries/ID1/diff`, `${T}/memory/entries/:key/diff`],
  [`${P}/machines`, `${T}/machines`],
  [`${P}/machines/ID1`, `${T}/machines/:id`],
  [`${P}/machines/ID1/checks/ID2`, `${T}/machines/:id/checks/:check_id`],
  [`${P}/machines/ID1/devices`, `${T}/machines/:id/devices`],
  [
    `${P}/machines/ID1/devices/android/ID2`,
    `${T}/machines/:id/devices/:type/:device`,
  ],
  [`${P}/worker-wizards/defaults`, `${T}/worker-wizards/defaults`],
  [`${P}/worker-wizards/machines/ID1`, `${T}/worker-wizards/machines/:id`],
  [`${P}/worker-wizards/ID1`, `${T}/worker-wizards/:id`],
];

/** Write routes, so every template in the table is exercised once. */
const WRITES: readonly (readonly [string, string])[] = [
  ["/api/login", "/api/login"],
  ["/api/logout", "/api/logout"],
  ["/api/invitations/accept", "/api/invitations/accept"],
  ["/api/password-resets/accept", "/api/password-resets/accept"],
  ["/api/shared-files/uploads/commit", "/api/shared-files/uploads/commit"],
  ["/api/device-pairings", "/api/device-pairings"],
  ["/api/members/invitations", "/api/members/invitations"],
  ["/api/members/ID1/grants", "/api/members/:id/grants"],
  ["/api/project-new/ID1/retry", "/api/project-new/:project/retry"],
  ["/api/project-templates/ID1/update", "/api/project-templates/:id/update"],
  ["/api/feishu-settings/confirm", "/api/feishu-settings/confirm"],
  ["/api/feishu-settings/test/lark_app", "/api/feishu-settings/test/lark_app"],
  [`${P}/employees/ID1/update`, `${T}/employees/:id/update`],
  [`${P}/cards/ID1/favorite`, `${T}/cards/:id/favorite`],
  [`${P}/icon`, `${T}/icon`],
  [`${P}/card-templates/validate`, `${T}/card-templates/validate`],
  [`${P}/roles/copy`, `${T}/roles/copy`],
  [`${P}/role-document/apply`, `${T}/role-document/apply`],
  [`${P}/memory/delegations/ID1`, `${T}/memory/delegations/:id`],
  [`${P}/memory/proposals/ID1/decision`, `${T}/memory/proposals/:id/decision`],
  [`${P}/machines/ID1/drain`, `${T}/machines/:id/drain`],
  [
    `${P}/machines/ID1/reservations/ID2/cancel`,
    `${T}/machines/:id/reservations/:reservation_id/cancel`,
  ],
  [`${P}/worker-wizards/pairing`, `${T}/worker-wizards/pairing`],
  [`${P}/worker-wizards/ID1/confirm`, `${T}/worker-wizards/:id/confirm`],
  [`${P}/notices/read`, `${T}/notices/read`],
  [`${P}/work-items/ID1/cancel`, `${T}/work-items/:id/cancel`],
  [`${P}/decisions/ID1/resolve`, `${T}/decisions/:id/resolve`],
];

describe("C-1011 Workbench route templates", () => {
  test("every read route has a fixed template without its identifiers", () => {
    for (const [path, template] of READS) {
      const route = requestRoute(path);
      expect(route, path).toBe(template);
      expect(route, path).not.toMatch(/PID|ID\d|a{64}/);
    }
    for (const [path, template] of WRITES)
      expect(requestRoute(path), path).toBe(template);
  });

  test("every template in the table is reached by a route above", () => {
    const reached = new Set([...READS, ...WRITES].map(([, t]) => t));
    // `(a|b)` stands for any of its words: reached when one of them is.
    const words = (template: string): string[] => {
      const match = /\(([^)]+)\)/.exec(template);
      if (!match) return [template];
      return (match[1] ?? "")
        .split("|")
        .flatMap((word) => words(template.replace(match[0], word)));
    };
    for (const template of ROUTE_TEMPLATES) {
      expect(
        words(template).some((t) => reached.has(t)),
        template,
      ).toBe(true);
    }
  });

  test("unknown API paths are unmatched and nothing else leaks", () => {
    expect(requestRoute("/api/path-secret")).toBe("unmatched");
    expect(requestRoute(`${P}/cards/ID1/secret-op`)).toBe("unmatched");
    expect(requestRoute(`${P}/machines/ID1/secret`)).toBe("unmatched");
    expect(requestRoute("/api/feishu-settings/test/secret")).toBe("unmatched");
    expect(requestRoute("/assets/index-secret.js")).toBe("/static/*");
  });

  test("a card detail or Needs You read names its section from a fixed list", () => {
    const section = (route: string, query: string) =>
      requestSection(route, new URLSearchParams(query));
    for (const name of [
      "overview",
      "timeline",
      "work",
      "records",
      "attachments",
    ])
      expect(section(`${T}/cards/:id`, `section=${name}&limit=20`)).toBe(name);
    expect(section(`${T}/cards/:id`, "")).toBe("full");
    expect(section(`${T}/cards/:id`, "section=query-secret")).toBe("other");
    for (const name of ["decisions", "merges", "actions", "later", "notices"])
      expect(section(`${T}/needs-you`, `section=${name}`)).toBe(name);
    expect(section(`${T}/needs-you`, "")).toBe("full");
    expect(section(`${T}/needs-you`, "section=query-secret")).toBe("other");
    expect(section(`${T}/cards`, "section=overview")).toBeUndefined();
  });
});
