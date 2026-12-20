import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { createServer as createTlsServer } from "node:https";
import { type AddressInfo, connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CentralGitTransport } from "@cardigan/git-transport";
import { afterEach, beforeAll, expect, test } from "vitest";
import { GithubClient } from "./github-client.js";
import { githubProxyFetch } from "./github-proxy-fetch.js";
import { liveMergeGateConfig } from "./live-config.js";
import { loadMergeGateConfig } from "./merge-gate-config.js";
import type { GithubMergeGateExecutor } from "./merge-gate-executors.js";
import { addMergeGateProject } from "./merge-gate-project.js";

const closers: { close(): unknown }[] = [];
const roots: string[] = [];
afterEach(async () => {
  for (const server of closers.splice(0)) server.close();
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});
const temporary = async (prefix: string) => {
  const root = await mkdtemp(join(tmpdir(), prefix));
  roots.push(root);
  return root;
};

/** Records each CONNECT; relays to `target` (a local port) or answers 502. */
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
  closers.push(server);
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    connects,
  };
}

let tls: { key: string; cert: string };
beforeAll(async () => {
  const root = await temporary("cg-github-proxy-tls-");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=api.github.com",
      "-addext",
      "subjectAltName=DNS:api.github.com,DNS:storage.example.invalid",
      "-keyout",
      join(root, "key.pem"),
      "-out",
      join(root, "cert.pem"),
    ],
    { stdio: "ignore" },
  );
  tls = {
    key: await readFile(join(root, "key.pem"), "utf8"),
    cert: await readFile(join(root, "cert.pem"), "utf8"),
  };
});
/** A local stand-in for api.github.com, reachable only through the proxy. */
async function fakeGithub() {
  const seen: {
    method: string;
    url: string;
    headers: Record<string, unknown>;
    body: string;
  }[] = [];
  const server = createTlsServer(tls, (request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => {
      body += chunk;
    });
    request.on("end", () => {
      seen.push({
        method: request.method ?? "",
        url: request.url ?? "",
        headers: request.headers,
        body,
      });
      if (request.url === "/etag") response.writeHead(304).end();
      else if (request.url === "/moved")
        response
          .writeHead(302, { location: "https://api.github.com/zen" })
          .end();
      else if (request.url === "/away")
        response
          .writeHead(302, {
            location: "https://storage.example.invalid/blob",
          })
          .end();
      else
        response
          .writeHead(201, {
            "content-type": "application/json",
            "x-github-request-id": "ABCD:1234",
          })
          .end(JSON.stringify({ ok: true, method: request.method }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(server);
  return { port: (server.address() as AddressInfo).port, seen };
}

test("C-1067: the GitHub proxy fetch tunnels requests, headers and bodies through CONNECT", async () => {
  const github = await fakeGithub();
  const proxy = await fakeProxy(github.port);
  const request = githubProxyFetch(proxy.url, { ca: tls.cert });
  const response = await request(
    "https://api.github.com/repos/o/r/dispatches",
    {
      method: "POST",
      redirect: "error",
      headers: { Authorization: "Bearer secret", Accept: "application/json" },
      body: JSON.stringify({ ref: "main" }),
    },
  );
  expect(response.status).toBe(201);
  expect(response.ok).toBe(true);
  expect(response.headers.get("x-github-request-id")).toBe("ABCD:1234");
  expect(await response.json()).toEqual({ ok: true, method: "POST" });
  expect(github.seen).toEqual([
    expect.objectContaining({
      method: "POST",
      url: "/repos/o/r/dispatches",
      body: '{"ref":"main"}',
      headers: expect.objectContaining({
        authorization: "Bearer secret",
        accept: "application/json",
        "user-agent": "node",
      }),
    }),
  ]);
  // A streamed body, as job logs are read.
  const streamed = await request("https://api.github.com/logs");
  const reader = streamed.body!.getReader();
  let text = "";
  for (let part = await reader.read(); !part.done; part = await reader.read())
    text += new TextDecoder().decode(part.value);
  expect(JSON.parse(text)).toEqual({ ok: true, method: "GET" });
  expect((await request("https://api.github.com/etag")).status).toBe(304);
  expect(proxy.connects.every((c) => c === "api.github.com:443")).toBe(true);
  expect(proxy.connects.length).toBeGreaterThan(0);
});
test("C-1067: redirects follow the fetch modes the GitHub clients use", async () => {
  const github = await fakeGithub();
  const proxy = await fakeProxy(github.port);
  const request = githubProxyFetch(proxy.url, { ca: tls.cert });
  await expect(
    request("https://api.github.com/moved", { redirect: "error" }),
  ).rejects.toThrow(TypeError);
  const manual = await request("https://api.github.com/moved", {
    redirect: "manual",
  });
  expect(manual.status).toBe(302);
  expect(manual.headers.get("location")).toBe("https://api.github.com/zen");
  const followed = await request("https://api.github.com/moved");
  expect(followed.status).toBe(201);
  expect(github.seen.map((s) => s.url)).toEqual([
    "/moved",
    "/moved",
    "/moved",
    "/zen",
  ]);
  // Same origin keeps the credential; another origin never receives it.
  github.seen.length = 0;
  await request("https://api.github.com/moved", {
    headers: { Authorization: "Bearer secret" },
  });
  await request("https://api.github.com/away", {
    headers: { Authorization: "Bearer secret", Cookie: "c=1" },
  });
  expect(
    github.seen.map((s) => [s.url, s.headers.authorization, s.headers.cookie]),
  ).toEqual([
    ["/moved", "Bearer secret", undefined],
    ["/zen", "Bearer secret", undefined],
    ["/away", "Bearer secret", "c=1"],
    ["/blob", undefined, undefined],
  ]);
  expect(proxy.connects).toContain("storage.example.invalid:443");
});
test("C-1067: an aborted request and a refusing proxy reject like fetch", async () => {
  const refusing = await fakeProxy();
  await expect(
    githubProxyFetch(refusing.url)("https://api.github.com/zen"),
  ).rejects.toThrow("fetch failed");
  expect(refusing.connects).toEqual(["api.github.com:443"]);
  const controller = new AbortController();
  controller.abort(new DOMException("stop", "AbortError"));
  await expect(
    githubProxyFetch(refusing.url)("https://api.github.com/zen", {
      signal: controller.signal,
    }),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(() => githubProxyFetch("socks5://127.0.0.1:1")).toThrow(
    /github\.proxy/u,
  );
});
test("C-1067: a GitHub client with the host proxy sends its API requests through it", async () => {
  const proxy = await fakeProxy();
  const dataDir = await temporary("cg-github-proxy-client-");
  await mkdir(join(dataDir, "keys"), { mode: 0o700 });
  const pem = generateKeyPairSync("rsa", { modulusLength: 2048 })
    .privateKey.export({ type: "pkcs8", format: "pem" })
    .toString();
  await writeFile(join(dataDir, "keys", "app.pem"), pem, { mode: 0o600 });
  const config: GithubMergeGateExecutor = {
    name: "github",
    type: "github",
    repo: "fixture/project",
    workflow: ".github/workflows/check.yml",
    appId: 1,
    installationId: 2,
    privateKeyFile: join(dataDir, "keys", "app.pem"),
    botLogin: "fixture[bot]",
    maxConcurrent: 1,
    proxy: proxy.url,
  };
  await expect(new GithubClient({ config, dataDir }).token()).rejects.toThrow();
  expect(proxy.connects).toEqual(["api.github.com:443"]);
});

const app = {
  type: "github",
  repo: "owner/old",
  workflow: ".github/workflows/cardigan-check.yml",
  app_id: 11,
  installation_id: 22,
  private_key_file: "github/app.pem",
  bot_login: "cardigan-app[bot]",
  max_concurrent: 2,
};
async function hostConfig(top: string[]) {
  const root = await temporary("cg-github-proxy-config-");
  const configDir = join(root, "config"),
    dataDir = join(root, "data");
  for (const path of [configDir, dataDir, join(dataDir, "github")])
    await mkdir(path, { mode: 0o700 });
  for (const name of ["app.pem", "deploy.key", "known_hosts"])
    await writeFile(join(dataDir, "github", name), "fictional", {
      mode: 0o600,
    });
  const file = join(configDir, "merge-gate.yaml");
  await writeFile(
    file,
    [
      ...top,
      "projects:",
      "  old:",
      "    executor: github-old",
      "    checks:",
      "      - name: test",
      "        run: 'true'",
      "    push:",
      "      - remote: git@github.com:owner/old.git",
      "        key_file: github/deploy.key",
      "        known_hosts_file: github/known_hosts",
      "      - remote: git@git.example.invalid:owner/mirror.git",
      "        branch: mirror",
      "        base_branch: release",
      "        key_file: github/deploy.key",
      "        known_hosts_file: github/known_hosts",
      "executors:",
      "  github-old:",
      ...Object.entries(app).map(([k, v]) => `    ${k}: ${JSON.stringify(v)}`),
      "",
    ].join("\n"),
    { mode: 0o600 },
  );
  const projects = ["old", "new"].map((id) => ({ id, base_branch: "main" }));
  const load = () =>
    loadMergeGateConfig({
      configDir,
      dataDir,
      projectIds: projects.map((p) => p.id),
    });
  return { file, configDir, dataDir, projects, load };
}

test("C-1067: without github.proxy nothing carries a proxy (behavior unchanged)", async () => {
  const f = await hostConfig([]);
  const config = await f.load();
  expect(config.errors).toEqual([]);
  expect(config.githubProxy).toBeUndefined();
  const old = config.forProject("old");
  if (old.status !== "enabled") throw new Error("expected enabled");
  expect(old.executor).not.toHaveProperty("proxy");
  for (const route of old.push ?? []) expect(route).not.toHaveProperty("proxy");
});
test("C-1067: github.proxy reaches GitHub executors and GitHub push routes only", async () => {
  const f = await hostConfig(["github:", "  proxy: http://127.0.0.1:7890"]);
  const config = await f.load();
  expect(config.errors).toEqual([]);
  expect(config.githubProxy).toBe("http://127.0.0.1:7890");
  const old = config.forProject("old");
  expect(old).toMatchObject({
    status: "enabled",
    executor: { name: "github-old", proxy: "http://127.0.0.1:7890" },
    push: [
      {
        remote: "git@github.com:owner/old.git",
        proxy: "http://127.0.0.1:7890",
      },
      { remote: "git@git.example.invalid:owner/mirror.git" },
    ],
  });
  expect(
    old.status === "enabled" && old.push?.[1] && "proxy" in old.push[1],
  ).toBe(false);
  expect(config.forExecutor?.("github-old")?.proxy).toBe(
    "http://127.0.0.1:7890",
  );
});
test.each([
  ["github:\n  proxy: socks5://127.0.0.1:7890", /github\.proxy 必须是/u],
  ["github:\n  proxy: http://user:pw@127.0.0.1:7890", /github\.proxy 必须是/u],
  ["github:\n  token: x", /github 只能包含 proxy/u],
  ["github: http://127.0.0.1:7890", /github 只能包含 proxy/u],
])(
  "C-1067: an invalid github section %j pauses every project",
  async (top, message) => {
    const f = await hostConfig(top.split("\n"));
    const config = await f.load();
    expect(config.errors).toEqual([expect.stringMatching(message)]);
    expect(config.forProject("old")).toMatchObject({ status: "invalid" });
    expect(config.githubProxy).toBeUndefined();
    expect(config.errors.join("")).not.toContain("pw@");
  },
);
test("C-1067: the running server's configuration keeps the startup github.proxy", async () => {
  const f = await hostConfig(["github:", "  proxy: http://127.0.0.1:7890"]);
  const live = await liveMergeGateConfig({
    file: f.file,
    projects: () => f.projects,
    load: () => f.load(),
  });
  expect(live.githubProxy).toBe("http://127.0.0.1:7890");
  const direct = await hostConfig([]);
  expect(
    (
      await liveMergeGateConfig({
        file: direct.file,
        projects: () => direct.projects,
        load: () => direct.load(),
      })
    ).githubProxy,
  ).toBeUndefined();
});
test("C-1067: a project added later inherits the host proxy, and its first pushes use it", async () => {
  const f = await hostConfig(["github:", "  proxy: http://127.0.0.1:7890"]);
  const added = await addMergeGateProject({
    project: "new",
    repo: "owner/new",
    dataDir: f.dataDir,
    configDir: f.configDir,
    projects: f.projects,
    push: {
      keyFile: "github/deploy.key",
      knownHostsFile: "github/known_hosts",
    },
  });
  expect(added.status).toBe("written");
  // Only the host-level line names the proxy: nothing per project or repository.
  const text = await readFile(f.file, "utf8");
  expect(text.match(/7890/gu)).toHaveLength(1);
  const proxy = await fakeProxy();
  await writeFile(f.file, text.replace("http://127.0.0.1:7890", proxy.url), {
    mode: 0o600,
  });
  const gate = (await f.load()).forProject("new");
  if (gate.status !== "enabled" || gate.executor?.type !== "github")
    throw new Error("expected an enabled GitHub project");
  expect(gate.executor.proxy).toBe(proxy.url);
  expect(gate.push?.[0]?.proxy).toBe(proxy.url);
  // A fresh central repository with no git configuration of its own.
  const central = join(f.dataDir, "central");
  await mkdir(central, { mode: 0o700 });
  const repository = join(central, "new.git");
  await mkdir(repository, { mode: 0o700 });
  const git = (args: string[]) =>
    execFileSync("git", args, {
      cwd: repository,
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
  git(["init", "-q", "--bare", "."]);
  const sha = git(["commit-tree", git(["mktree"]), "-m", "initial"]);
  expect(git(["config", "--local", "--list"])).not.toContain("proxy");
  const transport = new CentralGitTransport({ dataDir: f.dataDir });
  await transport.pushCandidateCommit(repository, {
    repo: gate.executor.repo,
    sha,
    ref: "refs/heads/ci/C-1/D-1/attempt-1",
    token: `ghs_${"a".repeat(36)}`,
    ...(gate.executor.proxy ? { proxy: gate.executor.proxy } : {}),
  });
  const route = gate.push?.[0];
  if (!route) throw new Error("expected a push route");
  await transport.pushMergedCommit(repository, { ...route, sha });
  expect(proxy.connects).toEqual(["github.com:443", "github.com:22"]);
});
