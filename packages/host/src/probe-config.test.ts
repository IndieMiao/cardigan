import {
  chmodSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { loadProbeProfiles, parseProbeProfiles } from "./probe-config.js";

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});
const valid = {
  projects: {
    sample: {
      github: {
        executor: "github",
        operations: ["smoke", "status", "cleanup"],
      },
      config: { operations: ["smoke"] },
    },
  },
};
test("private profiles default off and contain only named operations and bounded host policy", () => {
  const root = mkdtempSync(join(tmpdir(), "probe-profile-"));
  roots.push(root);
  const path = join(root, "probes.yaml");
  expect(loadProbeProfiles(path)).toEqual({});
  writeFileSync(path, JSON.stringify(valid), { mode: 0o600 });
  expect(loadProbeProfiles(path).sample?.github).toMatchObject({
    timeout_ms: 900000,
    rest_budget_per_hour: 120,
  });
  chmodSync(path, 0o644);
  expect(() => loadProbeProfiles(path)).toThrow("配置无效");
  chmodSync(path, 0o600);
  symlinkSync(path, join(root, "link"));
  expect(() => loadProbeProfiles(join(root, "link"))).toThrow("配置无效");
});
test.each([
  { command: "echo secret" },
  { path: "/private" },
  { token: "secret" },
  { branch: "main" },
  { operations: ["push"] },
  { operations: ["smoke", "smoke"] },
  { executor: "../other" },
  { rest_budget_per_hour: 0 },
  { rest_budget_per_hour: 2001 },
  { timeout_ms: 3600001 },
  { timeout_ms: 1.5 },
])("rejects unbounded or executable profile fields: %j", (patch) => {
  expect(() =>
    parseProbeProfiles(
      JSON.stringify({
        projects: {
          sample: { github: { ...valid.projects.sample.github, ...patch } },
        },
      }),
    ),
  ).toThrow();
});
test("unknown targets and YAML aliases cannot expand probe authority", () => {
  expect(() =>
    parseProbeProfiles("projects: {sample: {model: {operations: [smoke]}}}"),
  ).toThrow();
  expect(() =>
    parseProbeProfiles("projects: &p {sample: {config: *p}}"),
  ).toThrow();
});
const ssh = {
  operations: ["smoke", "status", "cancel", "cleanup"],
  checks: [
    { name: "smoke", run: "pnpm smoke\npnpm boot", timeout_ms: 600000 },
    { name: "boot-2", run: "pnpm boot" },
  ],
};
const withSsh = (patch: object) =>
  JSON.stringify({ projects: { sample: { ssh: { ...ssh, ...patch } } } });
test("ssh profiles carry only bounded host smoke commands and default to 15 minutes", () => {
  expect(parseProbeProfiles(withSsh({})).sample?.ssh).toEqual({
    operations: ssh.operations,
    timeout_ms: 900000,
    rest_budget_per_hour: 120,
    checks: ssh.checks,
  });
  // The other targets keep their existing defaults.
  const both = parseProbeProfiles(JSON.stringify(valid)).sample;
  expect(both?.github?.timeout_ms).toBe(900000);
  expect(both?.config?.timeout_ms).toBe(30000);
  expect(both?.config?.checks).toBeUndefined();
});
test.each([
  { checks: undefined },
  { checks: [] },
  { checks: "pnpm smoke" },
  {
    checks: Array.from({ length: 11 }, (_, i) => ({ name: `s${i}`, run: "x" })),
  },
  { checks: [{ name: "smoke", run: "  " }] },
  { checks: [{ name: "Smoke", run: "x" }] },
  { checks: [{ name: "smoke", run: "x\u0000" }] },
  { checks: [{ name: "smoke", run: "x".repeat(4001) }] },
  { checks: [{ name: "smoke", run: "x", env: { TOKEN: "secret" } }] },
  { checks: [{ name: "smoke", run: "x", timeout_ms: 0 }] },
  {
    checks: [
      { name: "smoke", run: "x" },
      { name: "smoke", run: "y" },
    ],
  },
  { executor: "other-project" },
  { rest_budget_per_hour: 10 },
  { host: "executor.example" },
])("rejects unbounded ssh probe fields: %j", (patch) => {
  expect(() => parseProbeProfiles(withSsh(patch))).toThrow();
});
