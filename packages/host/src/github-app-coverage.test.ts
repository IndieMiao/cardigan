/** C-1041: a waiting GitHub bootstrap continues once the owner installs the App. */
import { generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadCommandState } from "@cardigan/mcp-server";
import { Store } from "@cardigan/store";
import { afterEach, beforeEach, expect, test } from "vitest";
import { recheckGithubApps } from "./github-app-coverage.js";
import { readBootstrapState, writeBootstrapState } from "./github-bootstrap.js";

let root: string, dataDir: string, store: Store;
let installed = false;
const fetched: string[] = [];
const fakeFetch: typeof fetch = async (url, init) => {
  const auth = new Headers(init?.headers).get("authorization") ?? "";
  expect(auth).toMatch(/^Bearer eyJ/u);
  const path = String(url).replace("https://api.github.com/", "");
  fetched.push(path);
  const json = (data: unknown, status = 200) =>
    new Response(JSON.stringify(data), { status });
  if (path === "app") return json({ slug: "cardigan-checks" });
  if (path === "repos/IndieMiao/demo/installation" && installed)
    return json({ id: 99 });
  return json({ message: "Not Found" }, 404);
};
const clock = { now: () => "2026-12-19T04:00:00.000Z" };

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "cardigan-github-app-"));
  dataDir = join(root, "data");
  await mkdir(dataDir, { mode: 0o700 });
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  await writeFile(join(dataDir, "app.pem"), privateKey, { mode: 0o600 });
  store = Store.open({ dbPath: ":memory:" });
  store.createProject({ id: "demo" });
  store.createProject({ id: "other" });
  installed = false;
  fetched.length = 0;
});
afterEach(async () => {
  store.close();
  await rm(root, { recursive: true, force: true });
});

const actions = (project: string) =>
  store.uow.read((tx) => loadCommandState(tx, project)).human_actions;

test("the patrol opens the install link while uncovered and closes it once installed", async () => {
  await writeBootstrapState(dataDir, {
    version: 1,
    project: "demo",
    repo: "IndieMiao/demo",
    created_repo: "IndieMiao/demo",
    app: {
      app_id: 1234,
      private_key_file: "app.pem",
      status: "missing",
      install_url: "https://github.com/apps/cardigan-checks/installations/new",
    },
    steps: {},
  });
  const errors: string[] = [];
  const tick = () =>
    recheckGithubApps({
      store,
      dataDir,
      clock,
      fetch: fakeFetch,
      onError: (p, e) => errors.push(`${p}: ${String(e)}`),
    });

  await tick();
  expect(errors).toEqual([]);
  const [open] = actions("demo");
  expect(open).toMatchObject({ status: "open", category: "account" });
  expect(open?.instructions).toContain(
    "[GitHub App 安装页](https://github.com/apps/cardigan-checks/installations/new)",
  );
  expect(actions("other")).toEqual([]);

  // Still waiting: no second to-do.
  await tick();
  expect(actions("demo")).toHaveLength(1);

  installed = true;
  await tick();
  expect(actions("demo")[0]).toMatchObject({
    status: "cancelled",
    cancellation: { source: "github_app_rechecked" },
  });
  expect((await readBootstrapState(dataDir, "demo"))?.app).toMatchObject({
    status: "covered",
    installation_id: 99,
  });

  // Covered: nothing left to recheck.
  const before = fetched.length;
  await tick();
  expect(fetched.length).toBe(before);
  expect(errors).toEqual([]);
});

test("C-1067: with the host GitHub proxy the patrol's App API requests go through it", async () => {
  await writeBootstrapState(dataDir, {
    version: 1,
    project: "demo",
    repo: "IndieMiao/demo",
    created_repo: "IndieMiao/demo",
    app: {
      app_id: 1234,
      private_key_file: "app.pem",
      status: "missing",
      install_url: "https://github.com/apps/cardigan-checks/installations/new",
    },
    steps: {},
  });
  const connects: string[] = [];
  const proxy = createServer();
  proxy.on("connect", (request, socket) => {
    connects.push(request.url ?? "");
    socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  try {
    const errors: string[] = [];
    await recheckGithubApps({
      store,
      dataDir,
      clock,
      proxy: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`,
      onError: (p) => errors.push(p),
    });
    expect(connects).toEqual(["api.github.com:443"]);
    expect(errors).toEqual(["demo"]);
    // Nothing was decided on a request that never reached GitHub.
    expect((await readBootstrapState(dataDir, "demo"))?.app?.status).toBe(
      "missing",
    );
  } finally {
    proxy.close();
  }
});
