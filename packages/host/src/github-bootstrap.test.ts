import { execFileSync } from "node:child_process";
import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, test } from "vitest";
import {
  bootstrapGithubRepo,
  CHECK_WORKFLOW_PATH,
  CHECK_WORKFLOW_TEMPLATE,
  GithubBootstrapError,
  parseGithubRepoUrl,
  readBootstrapState,
  recheckBootstrapApp,
  renderCheckWorkflow,
  revokeDeployKey,
  runTool,
  type ToolRunner,
} from "./github-bootstrap.js";

const TOKEN = "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
const HOST_KEY =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl";

/**
 * In-memory GitHub behind a fake `gh`, plus a fake `ssh` that serves the
 * bare repositories and accepts a push only for a registered writable key.
 */
class FakeGithub {
  readonly repos = new Map<
    string,
    { admin: boolean; default_branch: string; keys: Key[] }
  >();
  readonly calls: string[] = [];
  readonly bodies: { path: string; body: unknown }[] = [];
  login = "IndieMiao";
  failNext?: { stderr: string };
  constructor(readonly root: string) {}
  bare(full: string) {
    return join(this.root, "remotes", `${full}.git`);
  }
  async addRepo(full: string, init?: (work: string) => void) {
    this.repos.set(full, { admin: true, default_branch: "main", keys: [] });
    const bare = this.bare(full);
    await mkdir(bare, { recursive: true });
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", bare]);
    if (init) {
      const work = await mkdtemp(join(this.root, "seed-"));
      execFileSync("git", ["init", "-q", "-b", "main", work]);
      init(work);
      execFileSync("git", ["add", "-A"], { cwd: work });
      execFileSync(
        "git",
        ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "seed"],
        { cwd: work },
      );
      execFileSync("git", ["push", "-q", bare, "HEAD:refs/heads/main"], {
        cwd: work,
      });
    }
  }
  async writeKeys() {
    const lines = [...this.repos.entries()].flatMap(([full, r]) =>
      r.keys.map((k) => `${full} ${k.read_only ? "ro" : "rw"} ${k.key}`),
    );
    await writeFile(join(this.root, "keys"), `${lines.join("\n")}\n`);
  }
  readonly run: ToolRunner = async (file, args, options) => {
    if (file !== "gh") return runTool(file, args, options);
    const method = args[args.indexOf("--method") + 1] as string;
    const path = args.find(
      (a, i) => i > 0 && !a.startsWith("-") && !args[i - 1]?.startsWith("-"),
    ) as string;
    this.calls.push(`${method} ${path}`);
    const body = options?.input ? JSON.parse(options.input) : undefined;
    if (body) this.bodies.push({ path, body });
    if (this.failNext) {
      const { stderr } = this.failNext;
      this.failNext = undefined;
      return { code: 1, stdout: "", stderr };
    }
    const ok = (data: unknown) => ({
      code: 0,
      stdout: JSON.stringify(data),
      stderr: "",
    });
    const status = (code: number, message: string) => ({
      code: 1,
      stdout: JSON.stringify({ message }),
      stderr: `gh: ${message} (HTTP ${code})`,
    });
    if (method === "GET" && path === "user")
      return ok({ login: this.login, id: 42 });
    if (method === "GET" && path === "meta")
      return ok({ ssh_keys: [HOST_KEY] });
    if (method === "POST" && path === "user/repos") {
      const full = `${this.login}/${body.name}`;
      if (this.repos.has(full))
        return status(422, "name already exists on this account");
      await this.addRepo(full);
      return ok({
        full_name: full,
        private: body.private,
        permissions: { admin: true },
        default_branch: "main",
      });
    }
    const match = /^repos\/([^/]+\/[^/]+)(\/keys)?(?:\/(\d+))?$/u.exec(path);
    const repo = match ? this.repos.get(match[1] as string) : undefined;
    if (!match || !repo) return status(404, "Not Found");
    if (match[2] && match[3]) {
      const index = repo.keys.findIndex((k) => k.id === Number(match[3]));
      if (method !== "DELETE" || index < 0) return status(404, "Not Found");
      repo.keys.splice(index, 1);
      await this.writeKeys();
      return { code: 0, stdout: "", stderr: "" };
    }
    if (match[2]) {
      if (method === "GET") return ok(repo.keys);
      const key = {
        id: repo.keys.length + 100,
        key: body.key,
        read_only: body.read_only,
      };
      repo.keys.push(key);
      await this.writeKeys();
      return ok(key);
    }
    if (method === "PATCH") {
      repo.default_branch = body.default_branch;
      return ok({});
    }
    return ok({
      full_name: match[1],
      permissions: { admin: repo.admin },
      default_branch: repo.default_branch,
    });
  };
}
interface Key {
  id: number;
  key: string;
  read_only: boolean;
}

const FAKE_SSH = `#!/bin/sh
# Fake github.com: serve <root>/remotes/<owner>/<repo>.git to a registered deploy key.
root="$(dirname "$0")"
key=""; known=""
while [ $# -gt 0 ]; do
  case "$1" in
    -i) key="$2"; shift 2;;
    -o) case "$2" in UserKnownHostsFile=*) known="\${2#UserKnownHostsFile=}";; esac; shift 2;;
    -F|-p) shift 2;;
    git@github.com) shift; break;;
    *) shift;;
  esac
done
echo "$*" >> "$root/ssh.log"
grep -q '^github.com ssh-ed25519 ' "$known" || { echo "Host key verification failed." >&2; exit 255; }
pub="$(ssh-keygen -y -f "$key" | cut -d' ' -f1-2)"
eval set -- $*
cmd="$1"; repo="\${2#/}"; repo="\${repo%.git}"
mode="$(grep -F " $pub" "$root/keys" 2>/dev/null | grep "^$repo " | cut -d' ' -f2)"
[ -n "$mode" ] || { echo "Permission denied (publickey)." >&2; exit 255; }
if [ "$cmd" = git-receive-pack ] && [ "$mode" != rw ]; then
  echo "ERROR: The key you are authenticating with has been marked as read only." >&2; exit 1
fi
exec "$cmd" "$root/remotes/$repo.git"
`;

let root: string, data: string, github: FakeGithub, ssh: string;
let appKey: ReturnType<typeof generateKeyPairSync<"pem", "pem">>;
const app = { appId: 1234, privateKeyFile: "github-app.pem" };
let installed: Record<string, number> = {};
let accountInstallation: number | undefined;
const fetched: string[] = [];

const appFetch: typeof fetch = async (url, init) => {
  const auth = new Headers(init?.headers).get("authorization") ?? "";
  const [header, payload, signature] = auth.replace("Bearer ", "").split(".");
  const valid = verify(
    "RSA-SHA256",
    Buffer.from(`${header}.${payload}`),
    createPublicKey(appKey.publicKey),
    Buffer.from(signature ?? "", "base64url"),
  );
  if (!valid) return new Response("{}", { status: 401 });
  expect(
    JSON.parse(Buffer.from(payload ?? "", "base64url").toString()),
  ).toMatchObject({ iss: "1234" });
  const path = String(url).replace("https://api.github.com/", "");
  fetched.push(path);
  const json = (data: unknown, status = 200) =>
    new Response(JSON.stringify(data), { status });
  if (path === "app") return json({ slug: "cardigan-checks" });
  const repo = /^repos\/(.+)\/installation$/u.exec(path)?.[1];
  if (repo)
    return installed[repo]
      ? json({ id: installed[repo] })
      : json({ message: "Not Found" }, 404);
  if (path === "users/IndieMiao/installation" && accountInstallation)
    return json({ id: accountInstallation });
  return json({ message: "Not Found" }, 404);
};

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "cg-gh-bootstrap-"));
  data = join(root, "data");
  await mkdir(data, { mode: 0o700 });
  await chmod(data, 0o700);
  github = new FakeGithub(root);
  ssh = join(root, "ssh");
  await writeFile(ssh, FAKE_SSH, { mode: 0o755 });
  appKey = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  await writeFile(join(data, app.privateKeyFile), appKey.privateKey, {
    mode: 0o600,
  });
  installed = {};
  accountInstallation = undefined;
  fetched.length = 0;
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const bootstrap = (
  extra: Partial<Parameters<typeof bootstrapGithubRepo>[0]> = {},
) => {
  const progress: string[] = [];
  return {
    progress,
    result: bootstrapGithubRepo({
      project: "demo",
      dataDir: data,
      run: github.run,
      fetch: appFetch,
      sshProgram: ssh,
      sleep: async () => undefined,
      app,
      progress: (step, message) => progress.push(`${step}: ${message}`),
      ...extra,
    }),
  };
};
const show = (full: string, spec: string) =>
  execFileSync("git", ["--git-dir", github.bare(full), "show", spec], {
    encoding: "utf8",
  });

test("without an address: a private repository with README and check workflow, pushed with the new deploy key", async () => {
  const { result, progress } = bootstrap();
  const out = await result;
  expect(out).toMatchObject({
    repo: { owner: "IndieMiao", name: "demo" },
    created: true,
    remote: "git@github.com:IndieMiao/demo.git",
    baseBranch: "main",
    keyFile: "merge-gate/demo.deploy-key",
    knownHostsFile: "merge-gate/demo.known_hosts",
    workflow: "committed",
    app: {
      status: "missing",
      slug: "cardigan-checks",
      installUrl: "https://github.com/apps/cardigan-checks/installations/new",
    },
  });
  expect(github.bodies).toContainEqual({
    path: "user/repos",
    body: { name: "demo", private: true, auto_init: false },
  });
  // Initial commit on main, made with the deploy key (the fake ssh only
  // accepts a key registered as writable on this repository).
  expect(show("IndieMiao/demo", "main:README.md")).toBe("# demo\n");
  const workflow = show("IndieMiao/demo", `main:${CHECK_WORKFLOW_PATH}`);
  expect(workflow).toBe(renderCheckWorkflow());
  expect(workflow).toContain("        run: 'true'");
  const log = await readFile(join(root, "ssh.log"), "utf8");
  expect(log).toContain("git-receive-pack 'IndieMiao/demo.git'");
  const [key] = github.repos.get("IndieMiao/demo")?.keys ?? [];
  expect(key).toMatchObject({ read_only: false });
  expect(key?.key).toMatch(/^ssh-ed25519 /u);
  expect(key?.key).not.toContain("cardigan-demo");
  // Host-only credential files the merge-gate push route can use.
  expect((await stat(join(data, out.keyFile))).mode & 0o777).toBe(0o600);
  expect((await stat(join(data, "merge-gate"))).mode & 0o777).toBe(0o700);
  expect(await readFile(join(data, out.knownHostsFile), "utf8")).toBe(
    `github.com ${HOST_KEY}\n`,
  );
  expect(progress.map((p) => p.split(":")[0])).toEqual([
    "account",
    "repo",
    "deploy_key",
    "known_hosts",
    "workflow",
    "app",
  ]);
  const state = await readBootstrapState(data, "demo");
  expect(state).toMatchObject({
    created_repo: "IndieMiao/demo",
    repo: "IndieMiao/demo",
    workflow: "committed",
    deploy_key_id: 100,
    app: { status: "missing", app_id: 1234, slug: "cardigan-checks" },
  });
});

test("a rerun continues its own repository without recreating it, and sees the App once installed", async () => {
  await bootstrap().result;
  const calls = github.calls.length;
  installed["IndieMiao/demo"] = 99;
  const again = await bootstrap().result;
  const rerun = github.calls.slice(calls);
  expect(rerun).not.toContain("POST user/repos");
  expect(rerun).not.toContain("POST repos/IndieMiao/demo/keys");
  expect(github.repos.get("IndieMiao/demo")?.keys).toHaveLength(1);
  expect(again).toMatchObject({
    created: true,
    workflow: "present",
    app: { status: "covered", installationId: 99 },
  });
  // The dry-run push proved the key is still writable.
  expect(
    (await readFile(join(root, "ssh.log"), "utf8")).match(/receive-pack/gu),
  ).toHaveLength(2);
});

test("a repository that already exists is reported and left untouched", async () => {
  await github.addRepo("IndieMiao/demo", (work) =>
    execFileSync("sh", ["-c", "echo mine > README.md"], { cwd: work }),
  );
  const { result } = bootstrap();
  await expect(result).rejects.toThrow(
    "GitHub 上 IndieMiao/demo 已经存在，没有改动它",
  );
  await expect(result).rejects.toMatchObject({ step: "repo" });
  expect(github.calls).not.toContain("POST user/repos");
  expect(github.repos.get("IndieMiao/demo")?.keys).toEqual([]);
  expect(show("IndieMiao/demo", "main:README.md")).toBe("mine\n");
});

test("GitHub refusing the name (422) is reported, nothing is changed", async () => {
  github.repos.set("IndieMiao/demo", {
    admin: true,
    default_branch: "main",
    keys: [],
  });
  // Seen as absent by the read, then refused on create.
  const run: ToolRunner = async (file, args, options) =>
    file === "gh" && args.includes("repos/IndieMiao/demo")
      ? { code: 1, stdout: "{}", stderr: "gh: Not Found (HTTP 404)" }
      : github.run(file, args, options);
  await expect(bootstrap({ run }).result).rejects.toThrow(
    /GitHub 拒绝建仓库 IndieMiao\/demo：name already exists on this account/u,
  );
  expect(await readBootstrapState(data, "demo")).toBeUndefined();
});

test("with an address: adds only the missing workflow; an existing workflow is never overwritten", async () => {
  await github.addRepo("acme/app", (work) =>
    execFileSync(
      "sh",
      [
        "-c",
        "echo app > README.md && echo {} > package.json && touch pnpm-lock.yaml",
      ],
      { cwd: work },
    ),
  );
  const out = await bootstrap({
    repoUrl: "https://github.com/acme/app.git",
    checks: { test: "npm test" },
  }).result;
  expect(out).toMatchObject({
    created: false,
    repo: { owner: "acme", name: "app" },
    workflow: "committed",
    checks: "given",
  });
  expect(github.calls).not.toContain("POST user/repos");
  expect(show("acme/app", "main:README.md")).toBe("app\n");
  expect(show("acme/app", `main:${CHECK_WORKFLOW_PATH}`)).toContain(
    "        run: 'npm test'",
  );

  await github.addRepo("acme/kept", (work) =>
    execFileSync(
      "sh",
      [
        "-c",
        `mkdir -p .github/workflows && echo custom > ${CHECK_WORKFLOW_PATH}`,
      ],
      { cwd: work },
    ),
  );
  const head = show("acme/kept", "main").split("\n")[0];
  const kept = await bootstrap({
    project: "kept",
    repoUrl: "git@github.com:acme/kept.git",
  }).result;
  expect(kept.workflow).toBe("present");
  expect(show("acme/kept", `main:${CHECK_WORKFLOW_PATH}`)).toBe("custom\n");
  expect(show("acme/kept", "main").split("\n")[0]).toBe(head);
});

test("C-1041#12: a new repository gets blank checks, and its first merge check passes", async () => {
  // The generic template's pnpm commands, as C-1042 would pass them.
  const pnpm = {
    install: "pnpm install --frozen-lockfile",
    build: "pnpm build",
    test: "pnpm test",
    lint: "pnpm lint",
  };
  const out = await bootstrap({ checks: pnpm }).result;
  expect(out).toMatchObject({ workflow: "committed", checks: "blank" });
  const workflow = show("IndieMiao/demo", `main:${CHECK_WORKFLOW_PATH}`);
  expect(workflow).toBe(renderCheckWorkflow());
  // Run the six check steps on a checkout of the initial commit.
  const checkout = join(root, "checkout");
  execFileSync("git", ["clone", "-q", github.bare("IndieMiao/demo"), checkout]);
  const commands = [
    ...workflow.matchAll(
      /- name: (install|build|test|lint|deps|e2e)\n {8}run: '([^']*)'/gu,
    ),
  ].map((m) => [m[1], m[2]]);
  expect(commands.map(([name]) => name)).toEqual([
    "install",
    "build",
    "test",
    "lint",
    "deps",
    "e2e",
  ]);
  for (const [, command] of commands)
    execFileSync("bash", ["-ec", command as string], { cwd: checkout });

  // An existing repository without a pnpm project: blank as well.
  await github.addRepo("acme/plain", (work) =>
    execFileSync("sh", ["-c", "echo plain > README.md"], { cwd: work }),
  );
  const plain = await bootstrap({
    project: "plain",
    repoUrl: "git@github.com:acme/plain.git",
    checks: pnpm,
  }).result;
  expect(plain.checks).toBe("blank");
  expect(show("acme/plain", `main:${CHECK_WORKFLOW_PATH}`)).toBe(
    renderCheckWorkflow(),
  );
});

test("with an address of an empty repository: the initial commit is made there", async () => {
  await github.addRepo("acme/empty");
  const out = await bootstrap({
    repoUrl: "git@github.com:acme/empty.git",
  }).result;
  expect(out.workflow).toBe("committed");
  expect(show("acme/empty", "main:README.md")).toBe("# empty\n");
});

test("a missing base branch, a read-only key or a non-admin login stops with the reason", async () => {
  await github.addRepo("acme/app", (work) =>
    execFileSync("sh", ["-c", "echo app > README.md"], { cwd: work }),
  );
  await expect(
    bootstrap({ repoUrl: "git@github.com:acme/app.git", baseBranch: "dev" })
      .result,
  ).rejects.toThrow("仓库 acme/app 没有基线分支 dev");

  // The same key, registered read-only: refused before any push.
  const repo = github.repos.get("acme/app");
  if (!repo) throw new Error("missing repo");
  const pub = (
    await readFile(join(data, "merge-gate/demo.deploy-key.pub"), "utf8")
  )
    .split(" ")
    .slice(0, 2)
    .join(" ");
  repo.keys = [{ id: 1, key: pub, read_only: true }];
  await expect(
    bootstrap({ repoUrl: "git@github.com:acme/app.git" }).result,
  ).rejects.toThrow("已有这把部署密钥但是只读");

  repo.admin = false;
  await expect(
    bootstrap({ repoUrl: "git@github.com:acme/app.git" }).result,
  ).rejects.toThrow("不是 acme/app 的管理员");

  await expect(
    bootstrap({ repoUrl: "git@github.com:acme/nothing.git" }).result,
  ).rejects.toThrow("仓库 acme/nothing 不存在");
});

test("the App link points at the existing account installation when there is one", async () => {
  accountInstallation = 77;
  const out = await bootstrap().result;
  expect(out.app).toEqual({
    status: "missing",
    slug: "cardigan-checks",
    installUrl: "https://github.com/settings/installations/77",
  });
});

test("recheck records the installation once the owner adds the repository", async () => {
  await bootstrap().result;
  expect(
    (
      await recheckBootstrapApp({
        dataDir: data,
        project: "demo",
        fetch: appFetch,
      })
    )?.coverage.status,
  ).toBe("missing");
  installed["IndieMiao/demo"] = 99;
  const after = await recheckBootstrapApp({
    dataDir: data,
    project: "demo",
    fetch: appFetch,
  });
  expect(after?.coverage).toEqual({
    status: "covered",
    slug: "cardigan-checks",
    installationId: 99,
  });
  const state = await readBootstrapState(data, "demo");
  expect(state?.app).toMatchObject({ status: "covered", installation_id: 99 });
  expect(state?.app?.install_url).toBeUndefined();
  // Nothing left to wait for.
  expect(
    await recheckBootstrapApp({
      dataDir: data,
      project: "demo",
      fetch: appFetch,
    }),
  ).toBeUndefined();
});

test("no token, JWT or private key reaches errors, progress or the state file", async () => {
  github.failNext = {
    stderr: `HTTP 401: Bad credentials\nAuthorization: token ${TOKEN}\nhttps://x:${TOKEN}@github.com`,
  };
  const failed = bootstrap();
  const error = await failed.result.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(GithubBootstrapError);
  expect(String((error as Error).message)).not.toContain(TOKEN);
  expect(String((error as Error).message)).toContain("gh 调用失败");

  const ok = bootstrap();
  await ok.result;
  const state = await readFile(
    join(data, "github-bootstrap/demo.json"),
    "utf8",
  );
  const pem = await readFile(join(data, "merge-gate/demo.deploy-key"), "utf8");
  const material = [state, ...ok.progress, ...failed.progress].join("\n");
  expect(material).not.toMatch(/ghp_|eyJ|PRIVATE KEY/u);
  expect(material).not.toContain(pem.split("\n")[1]);
  // Only the public half went to GitHub.
  expect(JSON.stringify(github.bodies)).not.toContain("PRIVATE KEY");
});

test("gh missing or logged out is a clear account error", async () => {
  const missing: ToolRunner = async (file, args, options) => {
    if (file === "gh")
      throw Object.assign(new Error("spawn gh ENOENT"), { code: "ENOENT" });
    return runTool(file, args, options);
  };
  await expect(bootstrap({ run: missing }).result).rejects.toThrow(
    "主机上没有 gh 命令",
  );
  github.failNext = {
    stderr: "To get started with GitHub CLI, please run:  gh auth login",
  };
  await expect(bootstrap().result).rejects.toThrow("主机上的 gh 没有登录");
});

test("repository addresses", () => {
  for (const url of [
    "git@github.com:acme/app.git",
    "git@github.com:acme/app",
    "ssh://git@github.com/acme/app.git",
    "https://github.com/acme/app",
    "https://github.com/acme/app.git/",
  ])
    expect(parseGithubRepoUrl(url)).toEqual({ owner: "acme", name: "app" });
  for (const url of [
    "https://gitlab.com/acme/app",
    "https://user:pw@github.com/acme/app",
    "git@github.com:acme/app/extra",
    "git@github.com:-bad/app",
    "file:///tmp/app",
  ])
    expect(() => parseGithubRepoUrl(url)).toThrow("仓库地址必须是 GitHub 仓库");
});

test("the generated workflow is the docs template with only the six commands replaced", async () => {
  const docs = await readFile(
    join(
      dirname(fileURLToPath(import.meta.url)),
      "../../../docs/templates/cardigan-check.yml",
    ),
    "utf8",
  );
  expect(docs.slice(docs.indexOf("name: Cardigan check"))).toBe(
    CHECK_WORKFLOW_TEMPLATE,
  );
  const rendered = renderCheckWorkflow({
    install: "npm ci",
    test: "echo 'it''s'",
  });
  const body = rendered.slice(rendered.indexOf("name: Cardigan check"));
  const changed = body
    .split("\n")
    .filter((line, i) => line !== CHECK_WORKFLOW_TEMPLATE.split("\n")[i]);
  expect(changed).toEqual([
    "        run: 'npm ci'",
    "        run: 'true'",
    "        run: 'echo ''it''''s'''",
    "        run: 'true'",
  ]);
  expect(() => renderCheckWorkflow({ build: "a\nb" })).toThrow(
    "检查命令 build 必须是非空的一行",
  );
});

test("revoking takes the project's deploy key off the repository and leaves the repository", async () => {
  await bootstrap().result;
  github.repos.get("IndieMiao/demo")?.keys.push({
    id: 7,
    key: "ssh-ed25519 AAAAother",
    read_only: true,
  });
  expect(
    await revokeDeployKey({ project: "demo", dataDir: data, run: github.run }),
  ).toEqual({ status: "revoked", repo: "IndieMiao/demo", id: 100 });
  expect(github.calls.at(-1)).toBe("DELETE repos/IndieMiao/demo/keys/100");
  expect(github.repos.get("IndieMiao/demo")?.keys.map((k) => k.id)).toEqual([
    7,
  ]);
  expect(
    await revokeDeployKey({ project: "demo", dataDir: data, run: github.run }),
  ).toEqual({ status: "absent", repo: "IndieMiao/demo" });
  expect(
    await revokeDeployKey({ project: "other", dataDir: data, run: github.run }),
  ).toEqual({ status: "absent" });
});

test("without a recorded key id the key is found by its public half", async () => {
  await bootstrap().result;
  const file = join(data, "github-bootstrap", "demo.json");
  const state = JSON.parse(await readFile(file, "utf8"));
  delete state.deploy_key_id;
  await writeFile(file, JSON.stringify(state), { mode: 0o600 });
  expect(
    await revokeDeployKey({ project: "demo", dataDir: data, run: github.run }),
  ).toEqual({ status: "revoked", repo: "IndieMiao/demo", id: 100 });
  github.failNext = { stderr: "error connecting to api.github.com" };
  await expect(
    revokeDeployKey({ project: "demo", dataDir: data, run: github.run }),
  ).rejects.toThrow(GithubBootstrapError);
});
