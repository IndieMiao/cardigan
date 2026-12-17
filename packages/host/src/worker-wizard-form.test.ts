import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { stringify } from "yaml";
import { workerNextAction } from "./worker-onboarding-probes.js";
import {
  workerDraftForm,
  workerDraftLayout,
  workerWizardForm,
} from "./worker-wizard-form.js";

const form = {
  machine_id: "worker-a",
  label: "Test",
  os: "linux",
  arch: "x64",
  host: "private.invalid",
  port: 22,
  account: "cg_example",
  uid: 2201,
  gid: 2201,
  mcp_url: "https://private.example.ts.net/mcp",
};
const data = "/private/controller";
let root = "";
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = "";
});
function write(values: Record<string, unknown>) {
  root = mkdtempSync(join(tmpdir(), "worker-draft-"));
  const draft = workerWizardForm(root, data, "example", values);
  writeFileSync(
    join(root, "worker-worker-a-example.yaml"),
    stringify(draft.raw),
    { mode: 0o600 },
  );
  return draft;
}

test.each([
  ["Linux /srv", { ...form }, undefined],
  ["SteamOS /home", { ...form, layout: "home" }, "home"],
  ["macOS", { ...form, os: "macos", arch: "arm64" }, undefined],
  [
    "macOS through a relay",
    {
      ...form,
      os: "macos",
      arch: "arm64",
      jump_host: "relay.example.ts.net",
      jump_port: 22,
      jump_user: "cardigan-relay",
    },
    undefined,
  ],
])(
  "C-846: a written %s draft gives back the form it came from",
  (_name, values, layout) => {
    const draft = write(values);
    expect(workerDraftLayout(root, "example", "worker-a")).toBe(layout);
    const again = workerDraftForm(root, data, "example", "worker-a", "Test");
    expect(again).toEqual(values);
    const rebuilt = workerWizardForm(root, data, "example", again ?? {});
    expect(rebuilt.raw).toEqual(draft.raw);
    expect(rebuilt.commands).toEqual(draft.commands);
  },
);

test("C-846: no draft is nothing; a draft edited by hand is a conflict", () => {
  root = mkdtempSync(join(tmpdir(), "worker-draft-"));
  expect(workerDraftLayout(root, "example", "worker-a")).toBeUndefined();
  expect(
    workerDraftForm(root, data, "example", "worker-a", "Test"),
  ).toBeUndefined();
  const draft = workerWizardForm(root, data, "example", form);
  writeFileSync(
    join(root, "worker-worker-a-example.yaml"),
    stringify({ ...draft.raw, timeout_ms: 4500 }),
    { mode: 0o600 },
  );
  expect(() =>
    workerDraftForm(root, data, "example", "worker-a", "Test"),
  ).toThrow("worker_config_conflict");
  expect(() => workerDraftLayout(root, "example", "../x")).toThrow();
});

test("C-1025: a relay adds fixed private key files and its own pinned alias", () => {
  root = mkdtempSync(join(tmpdir(), "worker-draft-"));
  const draft = workerWizardForm(root, data, "example", {
    ...form,
    host: "100.64.0.9",
    jump_host: "relay.example.ts.net",
    jump_user: "cardigan-relay",
  });
  expect(draft.raw.runtime.machines[0]).toMatchObject({
    host: "100.64.0.9",
    jump: {
      host: "relay.example.ts.net",
      port: 22,
      user: "cardigan-relay",
      identity_file: join(root, "worker-jump-key"),
      known_hosts_file: join(root, "worker-jump-known-hosts"),
      host_key_alias: "worker-a-jump",
    },
  });
  expect(draft.config.worker.execution.jump?.hostKeyAlias).toBe(
    "worker-a-jump",
  );
  expect(workerNextAction("ssh", draft.config)).toContain(
    "经跳板连接：核对 worker-jump-key 与 worker-jump-known-hosts（别名 worker-a-jump）",
  );
  expect(
    workerNextAction(
      "ssh",
      workerWizardForm(root, data, "example", form).config,
    ),
  ).not.toContain("跳板");
  expect(
    workerWizardForm(root, data, "example", form).raw.runtime.machines[0],
  ).not.toHaveProperty("jump");
  for (const bad of [
    { jump_host: "relay.example.ts.net" },
    { jump_user: "cardigan-relay" },
    { jump_port: 22 },
    { jump_host: "relay.example.ts.net", jump_user: "r", jump_port: "22" },
    { jump_host: "a@relay", jump_user: "r" },
  ])
    expect(() =>
      workerWizardForm(root, data, "example", { ...form, ...bad }),
    ).toThrow();
});
