import { execFileSync, spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { type AddressInfo, connect, createServer as tcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { candidatePushCommand } from "./candidate-push.js";
import { CentralGitTransport } from "./central.js";
import {
  isGithubSshRemote,
  parseGithubProxy,
  SSH_PROXY_HELPER,
  sshProxyCommand,
  sshRemoteHost,
} from "./github-proxy.js";
import { mergePushCommand, remoteHeadCommand } from "./merge-push.js";

/**
 * A local HTTP CONNECT proxy that records every tunnel request. With `target`
 * it relays to that local port, otherwise it answers 502 (no real network).
 */
async function fakeProxy(target?: number) {
  const connects: string[] = [];
  const server: Server = createServer((_request, response) => {
    connects.push("plain-http");
    response.writeHead(400).end();
  });
  server.on("connect", (request, socket, head) => {
    connects.push(request.url ?? "");
    if (target === undefined) {
      socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
      return;
    }
    const upstream = connect(target, "127.0.0.1", () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on("error", () => socket.destroy());
    socket.on("error", () => upstream.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  servers.push(server);
  return { url: `http://127.0.0.1:${port}`, connects };
}
const servers: { close(): unknown }[] = [];
let root: string;
let repository: string;
let sha: string;
const git = (args: string[], cwd = repository) =>
  execFileSync("git", args, {
    cwd,
    env: {
      PATH: process.env.PATH,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.invalid",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.invalid",
    },
    encoding: "utf8",
  }).trim();
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "github-proxy-"));
  await mkdir(join(root, "central"), { mode: 0o700 });
  repository = join(root, "central", "fixture.git");
  await mkdir(repository, { mode: 0o700 });
  git(["init", "-q", "--bare", "."]);
  const tree = git(["mktree"], repository);
  sha = git(["commit-tree", tree, "-m", "initial"]);
});
afterEach(async () => {
  for (const server of servers.splice(0)) server.close();
  await rm(root, { recursive: true, force: true });
});
const candidate = (proxy?: string) => ({
  repo: "fixture/project",
  sha,
  ref: "refs/heads/ci/C-1/D-1/attempt-1",
  token: `ghs_${"a".repeat(36)}`,
  ...(proxy ? { proxy } : {}),
});

test.each([
  ["http://127.0.0.1:7890", "http://127.0.0.1:7890"],
  ["http://Proxy.Example:80/", "http://proxy.example:80"],
])("C-1067: accepts proxy %s", (value, normalized) => {
  expect(parseGithubProxy(value)).toBe(normalized);
});
test.each([
  "127.0.0.1:7890",
  "http://127.0.0.1",
  "https://127.0.0.1:7890",
  "socks5://127.0.0.1:7890",
  "http://user:secret@127.0.0.1:7890",
  "http://127.0.0.1:7890/path",
  "http://127.0.0.1:7890?x=1",
  "http://127.0.0.1:0",
  "http://127.0.0.1:65536",
  "http://-x:1",
  "http://a b:1",
  "",
])("C-1067: rejects proxy %j with a fixed message", (value) => {
  expect(() => parseGithubProxy(value)).toThrow(/^github\.proxy 必须是/u);
});
test.each([
  ["git@github.com:o/r.git", "github.com", true],
  ["ssh://git@github.com/o/r.git", "github.com", true],
  ["ssh://git@ssh.github.com:443/o/r.git", "ssh.github.com", true],
  ["git@GitHub.com:o/r.git", "github.com", true],
  ["git@gitlab.example:o/r.git", "gitlab.example", false],
  [
    "ssh://git@github.com.evil.example/o/r.git",
    "github.com.evil.example",
    false,
  ],
  ["file:///srv/remote.git", undefined, false],
])("C-1067: %s is host %s (GitHub: %s)", (remote, host, github) => {
  expect(sshRemoteHost(remote)).toBe(host);
  expect(isGithubSshRemote(remote)).toBe(github);
});

test("C-1067: without a host proxy the candidate push command is exactly as before", () => {
  const { env } = candidatePushCommand(repository, candidate());
  expect(env.GIT_CONFIG_COUNT).toBe("1");
  expect(env).not.toHaveProperty("GIT_CONFIG_KEY_1");
  expect(Object.keys(env).filter((key) => /proxy/iu.test(key))).toEqual([]);
});
test("C-1067: a host proxy is passed as command-scope config for github.com only", () => {
  const { args, env } = candidatePushCommand(
    repository,
    candidate("http://127.0.0.1:7890"),
  );
  expect(env.GIT_CONFIG_COUNT).toBe("2");
  expect(env.GIT_CONFIG_KEY_1).toBe("http.https://github.com/.proxy");
  expect(env.GIT_CONFIG_VALUE_1).toBe("http://127.0.0.1:7890");
  expect(args.join(" ")).not.toContain("7890");
  expect(() =>
    candidatePushCommand(repository, candidate("http://u:p@127.0.0.1:1")),
  ).toThrow("Invalid candidate push");
});
test("C-1067: the merge push gets an ssh ProxyCommand only with a proxy", () => {
  const route = {
    remote: "git@github.com:fixture/project.git",
    branch: "main",
    keyFile: "/keys/deploy",
    knownHostsFile: "/keys/known_hosts",
  };
  const direct = mergePushCommand(repository, { ...route, sha });
  expect(direct.env.GIT_SSH_COMMAND).not.toContain("ProxyCommand");
  for (const command of [
    mergePushCommand(repository, {
      ...route,
      sha,
      proxy: "http://127.0.0.1:7890",
    }),
    remoteHeadCommand(repository, { ...route, proxy: "http://127.0.0.1:7890" }),
  ])
    expect(command.env.GIT_SSH_COMMAND).toContain(
      `'-o' 'ProxyCommand='\\''${process.execPath}'\\'' '\\''${SSH_PROXY_HELPER}'\\'' '\\''127.0.0.1'\\'' '\\''7890'\\'' %h %p'`,
    );
  expect(() =>
    mergePushCommand(repository, { ...route, sha, proxy: "socks5://x:1" }),
  ).toThrow("Invalid push transport");
});
test("C-1067: ssh ProxyCommand escapes % in paths", () => {
  expect(
    sshProxyCommand("http://127.0.0.1:7890", {
      node: "/opt/100%/node",
      helper: "/h'x.mjs",
    }),
  ).toBe(`'/opt/100%%/node' '/h'\\''x.mjs' '127.0.0.1' '7890' %h %p`);
});

test("C-1067: a candidate push with a host proxy reaches github.com only through it", async () => {
  const proxy = await fakeProxy();
  const result = await new CentralGitTransport({
    dataDir: root,
  }).pushCandidateCommit(repository, candidate(proxy.url));
  expect(proxy.connects).toEqual(["github.com:443"]);
  expect(result).toMatchObject({ status: "failed", reason: "network" });
});
test("C-1067: the host proxy overrides a manual proxy in the central repository", async () => {
  const manual = await fakeProxy();
  const host = await fakeProxy();
  git(["config", "http.https://github.com/.proxy", manual.url]);
  await new CentralGitTransport({ dataDir: root }).pushCandidateCommit(
    repository,
    candidate(host.url),
  );
  expect(host.connects).toEqual(["github.com:443"]);
  expect(manual.connects).toEqual([]);
  // Without a host proxy the repository's own setting still applies (unchanged).
  await new CentralGitTransport({ dataDir: root }).pushCandidateCommit(
    repository,
    candidate(),
  );
  expect(manual.connects).toEqual(["github.com:443"]);
});
test("C-1067: a candidate cleanup with a host proxy reads and deletes through it", async () => {
  const proxy = await fakeProxy();
  const removed = await new CentralGitTransport({
    dataDir: root,
  }).deleteCandidateCommit(repository, candidate(proxy.url));
  expect(removed).toBe(false);
  expect(proxy.connects).toEqual(["github.com:443"]);
});
test("C-1067: merge push and remote head read tunnel ssh through the host proxy", async () => {
  const proxy = await fakeProxy();
  const keys = join(root, "keys");
  await mkdir(keys, { mode: 0o700 });
  await writeFile(join(keys, "known_hosts"), "", { mode: 0o600 });
  const route = {
    remote: "git@github.com:fixture/project.git",
    branch: "main",
    keyFile: join(keys, "missing-key"),
    knownHostsFile: join(keys, "known_hosts"),
    proxy: proxy.url,
  };
  const transport = new CentralGitTransport({ dataDir: root });
  expect(
    await transport.pushMergedCommit(repository, { ...route, sha }),
  ).toMatchObject({ status: "failed", reason: "network" });
  expect(await transport.readPushRemoteHead(repository, route)).toMatchObject({
    status: "failed",
    reason: "network",
  });
  expect(proxy.connects).toEqual(["github.com:22", "github.com:22"]);
});
test("C-1067: the ssh helper relays both directions after CONNECT succeeds", async () => {
  const echo = tcpServer((socket) => socket.pipe(socket));
  await new Promise<void>((resolve) => echo.listen(0, "127.0.0.1", resolve));
  servers.push(echo);
  const proxy = await fakeProxy((echo.address() as AddressInfo).port);
  const { port } = new URL(proxy.url);
  const child = spawn(process.execPath, [
    SSH_PROXY_HELPER,
    "127.0.0.1",
    port,
    "github.com",
    "22",
  ]);
  let output = "";
  child.stdout.setEncoding("utf8");
  const received = new Promise<void>((resolve) =>
    child.stdout.on("data", (chunk: string) => {
      output += chunk;
      if (output.includes("SSH-2.0-test")) resolve();
    }),
  );
  child.stdin.write("SSH-2.0-test\r\n");
  await received;
  child.stdin.end();
  const code = await new Promise((resolve) => child.on("close", resolve));
  expect(proxy.connects).toEqual(["github.com:22"]);
  expect(output).toBe("SSH-2.0-test\r\n");
  expect(code).toBe(0);
});
test("C-1067: the ssh helper fails with a network-shaped message when the proxy refuses", async () => {
  const proxy = await fakeProxy();
  const { port } = new URL(proxy.url);
  const child = spawn(process.execPath, [
    SSH_PROXY_HELPER,
    "127.0.0.1",
    port,
    "github.com",
    "22",
  ]);
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });
  const code = await new Promise((resolve) => child.on("close", resolve));
  expect(code).toBe(255);
  expect(stderr).toMatch(/Connection refused .*answered 502/u);
});
