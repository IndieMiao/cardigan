import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, test, vi } from "vitest";
import { centralFixture, commit, git } from "../test-support/git.js";
import {
  classifyPushFailure,
  mergePushCommand,
  parseRemoteHead,
  remoteHeadCommand,
} from "./merge-push.js";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const close of cleanup.splice(0)) await close();
});
test("push is a literal fast-forward refspec with isolated SSH and an exact environment whitelist", () => {
  vi.stubEnv("SSH_AUTH_SOCK", "/host/agent");
  vi.stubEnv("PROVIDER_KEY", "sensitive");
  vi.stubEnv("GIT_SSH_COMMAND", "host-hook");
  const p = mergePushCommand("/fixture/center.git", {
    sha: "a".repeat(40),
    remote: "git@example.invalid:team/repo.git",
    branch: "main",
    keyFile: "/private/key with 'quote",
    knownHostsFile: "/private/known",
  });
  expect(p.args.slice(-4)).toEqual([
    "--porcelain",
    "--",
    "git@example.invalid:team/repo.git",
    `${"a".repeat(40)}:refs/heads/main`,
  ]);
  expect(p.args.some((a) => a.startsWith("+") || a.startsWith("--force"))).toBe(
    false,
  );
  for (const value of [
    "'-F' '/dev/null'",
    "IdentitiesOnly=yes",
    "IdentityAgent=none",
    "StrictHostKeyChecking=yes",
    'UserKnownHostsFile="/private/known"',
    "'\\''",
  ])
    expect(p.env.GIT_SSH_COMMAND).toContain(value);
  expect(Object.keys(p.env).sort()).toEqual(
    [
      "PATH",
      "LC_ALL",
      "LANG",
      "GIT_CONFIG_NOSYSTEM",
      "GIT_CONFIG_GLOBAL",
      "GIT_TERMINAL_PROMPT",
      "GIT_NO_REPLACE_OBJECTS",
      "GIT_SSH_COMMAND",
      "GIT_SSH_VARIANT",
    ].sort(),
  );
  expect(JSON.stringify(p)).not.toContain("sensitive");
  expect(p.env.SSH_AUTH_SOCK).toBeUndefined();
});
test("real local push succeeds, repeats harmlessly and refuses a diverged remote without exposing diagnostics", async () => {
  const f = await centralFixture();
  cleanup.push(f.close);
  const center = await f.central.ensureCentral(f.project),
    remote = join(f.root, "remote.git");
  await git(f.root, "init", "--bare", remote);
  const input = {
    sha: f.initial,
    remote: pathToFileURL(remote).href,
    branch: "main",
  };
  expect(await f.transport.pushMergedCommit(center, input)).toEqual({
    status: "pushed",
  });
  expect(await f.transport.pushMergedCommit(center, input)).toEqual({
    status: "pushed",
  });
  const next = await commit(f.source, "next");
  await f.central.syncFromSource(f.project);
  expect(
    await f.transport.pushMergedCommit(center, { ...input, sha: next }),
  ).toEqual({ status: "pushed" });
  const other = join(f.root, "other");
  await git(f.root, "clone", "-b", "main", remote, other);
  const remoteTip = await commit(other, "remote-only");
  await git(other, "push", "origin", "main");
  const localTip = await commit(f.source, "local-only");
  await f.central.syncFromSource(f.project);
  expect(
    await f.transport.pushMergedCommit(center, { ...input, sha: localTip }),
  ).toEqual({ status: "failed", reason: "rejected", exit_code: 1 });
  expect(await git(remote, "rev-parse", "main")).toBe(remoteTip);
  expect(await git(center, "rev-parse", "main")).toBe(localTip);
}, 30_000);
test("a mutable workspace is refused as the push cwd", async () => {
  const f = await centralFixture();
  cleanup.push(f.close);
  const workspace = join(f.root, "workspace");
  await mkdir(workspace);
  await writeFile(join(workspace, "marker"), "keep");
  expect(
    await f.transport.pushMergedCommit(workspace, {
      sha: f.initial,
      remote: "file:///unused",
      branch: "main",
    }),
  ).toEqual({ status: "failed", reason: "other" });
});
test.each([
  ["! [rejected] (fetch first)", "rejected"],
  ["Permission denied (publickey). secret", "auth"],
  ["Host key verification failed", "auth"],
  ["Could not resolve hostname private-host", "network"],
  ["fatal: opaque secret", "other"],
])("classifies diagnostics without returning them", (message, expected) => {
  expect(classifyPushFailure(message ?? "")).toBe(expected);
});
test("C-1057: the remote head read uses the push transport and asks for one exact ref", () => {
  vi.stubEnv("SSH_AUTH_SOCK", "/host/agent");
  const input = {
    remote: "git@example.invalid:team/repo.git",
    branch: "main",
    keyFile: "/private/key",
    knownHostsFile: "/private/known",
  };
  const read = remoteHeadCommand("/fixture/center.git", input),
    push = mergePushCommand("/fixture/center.git", {
      ...input,
      sha: "a".repeat(40),
    });
  expect(read.env).toEqual(push.env);
  expect(read.args.slice(-5)).toEqual([
    "ls-remote",
    "--refs",
    "--",
    "git@example.invalid:team/repo.git",
    "refs/heads/main",
  ]);
  expect(read.args).not.toContain("push");
  expect(() =>
    remoteHeadCommand("/fixture/center.git", { ...input, branch: "-x" }),
  ).toThrow();
  expect(() =>
    remoteHeadCommand("/fixture/center.git", { ...input, keyFile: undefined }),
  ).toThrow("Missing push credentials");
  const a = "a".repeat(40),
    b = "b".repeat(40);
  // ls-remote patterns also match a suffix such as refs/heads/team/main.
  expect(
    parseRemoteHead(
      `${b}\trefs/heads/team/main\n${a}\trefs/heads/main\n`,
      "main",
    ),
  ).toBe(a);
  expect(parseRemoteHead(`${b}\trefs/heads/team/main`, "main")).toBeNull();
  expect(parseRemoteHead("", "main")).toBeNull();
  expect(() => parseRemoteHead("garbage\trefs/heads/main", "main")).toThrow();
});
test("C-1057: real remote head reads report a missing branch, the pushed head and an unreachable remote", async () => {
  const f = await centralFixture();
  cleanup.push(f.close);
  const center = await f.central.ensureCentral(f.project),
    remote = join(f.root, "remote.git");
  await git(f.root, "init", "--bare", remote);
  const input = { remote: pathToFileURL(remote).href, branch: "main" };
  expect(await f.transport.readPushRemoteHead(center, input)).toEqual({
    status: "read",
    sha: null,
  });
  await f.transport.pushMergedCommit(center, { ...input, sha: f.initial });
  expect(await f.transport.readPushRemoteHead(center, input)).toEqual({
    status: "read",
    sha: f.initial,
  });
  const missing = await f.transport.readPushRemoteHead(center, {
    ...input,
    remote: pathToFileURL(join(f.root, "missing.git")).href,
  });
  expect(missing).toMatchObject({ status: "failed" });
  expect(JSON.stringify(missing)).not.toContain("missing.git");
  const workspace = join(f.root, "workspace");
  await mkdir(workspace);
  expect(await f.transport.readPushRemoteHead(workspace, input)).toEqual({
    status: "failed",
    reason: "other",
  });
}, 30_000);
