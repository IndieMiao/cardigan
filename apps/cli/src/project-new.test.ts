import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireProjectNewLock,
  BLANK_CHECK_COMMANDS,
  bootstrapPaths,
  CHECK_WORKFLOW_PATH,
  type GithubBootstrapInput,
  type GithubBootstrapResult,
  type GithubBootstrapState,
  PROJECT_NEW_STEPS,
  readProjectNewState,
  recordProjectNewStep,
  renderCheckWorkflow,
  writeBootstrapState,
  writeProjectNewState,
} from "@cardigan/host";
import { loadCommandState } from "@cardigan/mcp-server";
import { DEFAULT_ROLE_KINDS } from "@cardigan/roles";
import { listRoleVersions, Store } from "@cardigan/store";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { parse as parseYaml } from "yaml";
import { roleConfig } from "../../../test-support/launch-fixture.js";
import type { StartById } from "./assignment.js";
import { CLI_TOOLS } from "./command-access.js";
import { main } from "./index.js";
import type { CliIo } from "./io.js";
import { projectDoctor } from "./project-doctor.js";
import { type ProjectNewDeps, runProjectNew } from "./project-new.js";

const root = new URL("../../../", import.meta.url);
const executorSnippet = readFileSync(
  new URL("docs/templates/merge-gate-github-executor.yaml", root),
  "utf8",
);

let dataDir: string;
let out: string[];
let err: string[];
let io: CliIo;

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "cardigan-cli-project-new-"));
  out = [];
  err = [];
  io = {
    env: {
      CARDIGAN_CONFIG_DIR: roleConfig(dataDir, "codex-astra", "claude-opus"),
      CARDIGAN_DATA_DIR: dataDir,
      PATH: process.env.PATH,
      HOME: process.env.HOME,
    },
    cwd: dataDir,
    platform: "linux",
    stdout: (text) => out.push(text),
    stderr: (text) => err.push(text),
    signals: { on: () => undefined, off: () => undefined },
    spawnInherit: () => {
      throw new Error("project new must not spawn a terminal");
    },
    captureCommand: async (command, args) => {
      if (command !== "git") throw new Error(`unexpected ${command}`);
      const result = spawnSync(command, args, { encoding: "utf8" });
      return {
        code: result.status,
        stdout: result.stdout,
        stderr: result.stderr,
      };
    },
  };
  await existingHost();
});
afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

async function cli(argv: string[]) {
  const code = await main(argv, io);
  expect(code, `${argv.join(" ")}\n${err.join("\n")}`).toBe(0);
}

/**
 * The host before `project new`: one onboarded project with its GitHub
 * executor (the App identity to share) and staff serving only that project.
 */
async function existingHost() {
  await cli(["project", "create", "alpha", "--code", "ALP"]);
  const credentials = join(dataDir, "credentials");
  mkdirSync(credentials, { mode: 0o700 });
  for (const file of ["app.pem", "deploy-key", "known_hosts"]) {
    writeFileSync(join(credentials, file), "fixture", { mode: 0o600 });
    chmodSync(join(credentials, file), 0o600);
  }
  writeFileSync(
    join(io.env.CARDIGAN_CONFIG_DIR as string, "merge-gate.yaml"),
    executorSnippet
      .replaceAll("<project_id>", "alpha")
      .replaceAll("<owner>/<repo>", "IndieMiao/alpha")
      .replace("<GitHub App 编号>", "1234")
      .replace("<安装编号>", "77")
      .replace("<App 私钥，相对数据目录的路径>", "credentials/app.pem")
      .replace("<App 名>[bot]", "cardigan-checks[bot]")
      .replace("<部署私钥，相对数据目录的路径>", "credentials/deploy-key")
      .replace("<known_hosts，相对数据目录的路径>", "credentials/known_hosts"),
    { mode: 0o600 },
  );
  for (const role of Object.keys(DEFAULT_ROLE_KINDS))
    await cli([
      "employee",
      "add",
      "--name",
      `员工-${role}`,
      "--title",
      role,
      "--role",
      role,
      "--projects",
      "alpha",
    ]);
}

/**
 * Stand-in for the GitHub bootstrap: a local bare repository with the same
 * initial commit (README and the blank check workflow), the credential files
 * at the real paths and the real progress file.
 */
function fakeGithub(app: "covered" | "missing" = "covered") {
  const calls: GithubBootstrapInput[] = [];
  const bootstrap = async (
    input: GithubBootstrapInput,
  ): Promise<GithubBootstrapResult> => {
    calls.push(input);
    const project = input.project;
    const bare = join(dataDir, "remotes", `${project}.git`);
    if (!existsSync(bare)) {
      mkdirSync(bare, { recursive: true });
      execFileSync("git", ["init", "-q", "--bare", "-b", "main", bare]);
      const work = mkdtempSync(join(dataDir, "seed-"));
      execFileSync("git", ["init", "-q", "-b", "main", work]);
      mkdirSync(join(work, ".github", "workflows"), { recursive: true });
      writeFileSync(join(work, "README.md"), `# ${project}\n`);
      writeFileSync(
        join(work, CHECK_WORKFLOW_PATH),
        renderCheckWorkflow(BLANK_CHECK_COMMANDS),
      );
      execFileSync("git", ["add", "-A"], { cwd: work });
      execFileSync(
        "git",
        ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"],
        { cwd: work },
      );
      execFileSync("git", ["push", "-q", bare, "HEAD:refs/heads/main"], {
        cwd: work,
      });
    }
    const paths = bootstrapPaths(project);
    mkdirSync(join(dataDir, "merge-gate"), { recursive: true, mode: 0o700 });
    chmodSync(join(dataDir, "merge-gate"), 0o700);
    for (const file of [paths.keyFile, paths.knownHostsFile]) {
      writeFileSync(join(dataDir, file), "fixture", { mode: 0o600 });
      chmodSync(join(dataDir, file), 0o600);
    }
    const state: GithubBootstrapState = {
      version: 1,
      project,
      created_repo: `IndieMiao/${project}`,
      repo: `IndieMiao/${project}`,
      base_branch: "main",
      workflow: "committed",
      checks: "blank",
      app: {
        app_id: input.app?.appId ?? 0,
        private_key_file: input.app?.privateKeyFile ?? "",
        slug: "cardigan-checks",
        status: app,
        ...(app === "covered"
          ? { installation_id: 77 }
          : {
              install_url: "https://github.com/settings/installations/77",
            }),
      },
      steps: {},
    };
    await writeBootstrapState(dataDir, state);
    return {
      repo: { owner: "IndieMiao", name: project },
      created: true,
      remote: bare,
      htmlUrl: `https://github.com/IndieMiao/${project}`,
      baseBranch: "main",
      keyFile: paths.keyFile,
      knownHostsFile: paths.knownHostsFile,
      workflow: "committed",
      checks: "blank",
      app:
        app === "covered"
          ? { status: "covered", slug: "cardigan-checks", installationId: 77 }
          : {
              status: "missing",
              slug: "cardigan-checks",
              installUrl: "https://github.com/settings/installations/77",
            },
      state,
    };
  };
  return { calls, bootstrap };
}

/** A session that comes up: the Assignment reports idle, like a real start. */
function fakeStart(fail: Set<string> = new Set()) {
  const started: string[] = [];
  const start: StartById = async ({ store, project_id, assignment_id }) => {
    if (fail.has(assignment_id)) return 1;
    started.push(assignment_id);
    store.uow.run((tx) => {
      const a = tx.assignments.get(project_id, assignment_id);
      if (a) tx.assignments.put(project_id, { ...a, runtime_state: "idle" });
    });
    return 0;
  };
  return { started, start };
}

async function run(args: string[], deps: ProjectNewDeps) {
  out = [];
  err = [];
  return runProjectNew(args, io, deps);
}

function snapshot(project: string) {
  const store = Store.open({ dataDir });
  try {
    return store.uow.read((tx) => {
      const state = loadCommandState(tx, project);
      return {
        project: store.getProject(project),
        roles: listRoleVersions(tx, project).length,
        standing: tx.assignments
          .list(project)
          .filter((a) => a.scope === "standing"),
        cards: tx.cards.list(project),
        timeline: state.timeline,
        actions: state.human_actions,
        employees: tx.employees.list(),
      };
    });
  } finally {
    store.close();
  }
}

async function doctor(project: string) {
  const store = Store.open({ dataDir, migrate: false });
  try {
    return await projectDoctor({
      store,
      project,
      io,
      dataDir,
      now: new Date().toISOString(),
    });
  } finally {
    store.close();
  }
}

describe("project new", () => {
  test("from only a name to a running project: doctor clean, PM online, kickoff card names PM Office", async () => {
    const github = fakeGithub();
    const session = fakeStart();
    const code = await run(["My Game"], {
      bootstrap: github.bootstrap,
      start: session.start,
    });
    expect(code, [...out, ...err].join("\n")).toBe(0);
    const text = out.join("\n");
    expect(text).toContain("新建项目 My Game：编号 my-game，代号 MYG");
    for (const step of PROJECT_NEW_STEPS)
      expect(text).toContain(`✓ ${step.label}`);

    // GitHub: a private repository named after the project, App shared from
    // the existing executor, the general template's commands offered.
    expect(github.calls).toHaveLength(1);
    expect(github.calls[0]).toMatchObject({
      project: "my-game",
      baseBranch: "main",
      app: { appId: 1234, privateKeyFile: "credentials/app.pem" },
    });
    expect(github.calls[0]?.repoUrl).toBeUndefined();

    // Merge gate written from the template, no hand edit, no restart.
    const gate = parseYaml(
      readFileSync(
        join(io.env.CARDIGAN_CONFIG_DIR as string, "merge-gate.yaml"),
        "utf8",
      ),
    );
    expect(gate.projects["my-game"]).toMatchObject({
      executor: "github-actions-my-game",
      push: {
        remote: "git@github.com:IndieMiao/my-game.git",
        key_file: "merge-gate/my-game.deploy-key",
        known_hosts_file: "merge-gate/my-game.known_hosts",
      },
    });
    expect(gate.executors["github-actions-my-game"]).toMatchObject({
      repo: "IndieMiao/my-game",
      app_id: 1234,
      installation_id: 77,
      private_key_file: "credentials/app.pem",
      bot_login: "cardigan-checks[bot]",
    });
    // The existing project's section is untouched.
    expect(gate.projects.alpha.executor).toBe("github-actions-alpha");

    // Doctor: every step a ✓ except those it cannot observe and remote machines.
    const items = await doctor("my-game");
    const status = Object.fromEntries(items.map((i) => [i.step, i.status]));
    expect(status).toEqual({
      "1": "ok",
      "2": "ok",
      "3": "ok",
      "4": "ok",
      "5": "ok",
      "6": "ok",
      "7": "ok",
      "8": "manual",
      "9": "ok",
      "10": "ok",
      "11": "ok",
      "12-18": "skip",
      "19": "skip",
    });

    const after = snapshot("my-game");
    expect(after.project).toMatchObject({
      name: "My Game",
      code: "MYG",
      repo_path: join(dataDir, "repos", "my-game"),
      base_branch: "main",
    });
    // Every existing employee whose role the project has now serves it too.
    for (const employee of after.employees)
      expect(employee.projects).toEqual(["alpha", "my-game"]);
    expect(
      after.standing.map((a) => `${a.role_id}:${a.standing_mode ?? ""}`).sort(),
    ).toEqual(["host_ops:", "pm:office", "pm:ops"]);
    expect(session.started).toHaveLength(3);

    // Kickoff: one story card, one comment naming PM Office, with the blank
    // check commands called out.
    expect(after.cards).toHaveLength(1);
    const card = after.cards[0];
    expect(card).toMatchObject({ template: "story", title: "开工：My Game" });
    const office = after.standing.find((a) => a.standing_mode === "office");
    const comment = after.timeline.find(
      (e) => e.card_id === card?.id && e.type === "comment",
    );
    expect(comment?.mentions).toEqual([office?.id]);
    expect(comment?.body).toContain(
      "检查命令现在是空命令（六步都是 true），代码搭起来后请按实际技术栈改 .github/workflows/cardigan-check.yml 和合并闸门的步骤命令",
    );
    // The App was already there: no install to-do left open.
    expect(after.actions.filter((a) => a.status === "open")).toEqual([]);

    const state = await readProjectNewState(dataDir, "my-game");
    expect(state?.finished_at).toBeDefined();
    expect(JSON.stringify(state)).not.toMatch(/BEGIN|PRIVATE KEY|ghp_/u);
  });

  test("an empty repository's first merge check passes: every committed check command succeeds", async () => {
    const github = fakeGithub();
    expect(
      await run(["demo"], {
        bootstrap: github.bootstrap,
        start: fakeStart().start,
      }),
    ).toBe(0);
    const clone = join(dataDir, "repos", "demo");
    const workflow = parseYaml(
      readFileSync(join(clone, CHECK_WORKFLOW_PATH), "utf8"),
    ) as { jobs: { check: { steps: { name: string; run?: string }[] } } };
    const steps = workflow.jobs.check.steps.filter((step) =>
      Object.hasOwn(BLANK_CHECK_COMMANDS, step.name),
    );
    expect(steps.map((s) => s.name)).toEqual(Object.keys(BLANK_CHECK_COMMANDS));
    for (const step of steps) {
      const result = spawnSync("bash", ["-e", "-c", step.run ?? ""], {
        cwd: clone,
        encoding: "utf8",
      });
      expect(result.status, `${step.name}: ${result.stderr}`).toBe(0);
    }
    // The six steps the merge gate runs locally are blank too.
    const gate = parseYaml(
      readFileSync(
        join(io.env.CARDIGAN_CONFIG_DIR as string, "merge-gate.yaml"),
        "utf8",
      ),
    );
    expect(
      gate.projects.demo.checks.map((c: { run: string }) => c.run),
    ).toEqual(Object.values(BLANK_CHECK_COMMANDS));
  });

  test("a failed step stops with its reason; the rerun continues there and creates nothing twice", async () => {
    const github = fakeGithub();
    // The first PM session cannot start.
    const broken = fakeStart(new Set(["A-1"]));
    expect(
      await run(["demo"], { bootstrap: github.bootstrap, start: broken.start }),
    ).toBe(1);
    expect(err.join("\n")).toContain(
      "✗ 启动常驻会话：启动 PM Office（A-1）失败，退出码 1",
    );
    expect(err.join("\n")).toContain(
      "修好后重跑 cardigan project new demo，从这一步接着做",
    );
    let state = await readProjectNewState(dataDir, "demo");
    expect(state?.steps.start?.status).toBe("failed");
    expect(state?.steps.standing?.status).toBe("done");
    expect(state?.steps.doctor).toBeUndefined();
    const before = snapshot("demo");
    expect(before.cards).toHaveLength(0);

    // Fixed: the same command picks up at the failed step, and the record
    // no longer carries its old failure while it runs (C-1049).
    const fixed = fakeStart();
    let during: unknown = "unread";
    expect(
      await run(["demo"], {
        bootstrap: github.bootstrap,
        start: async (input) => {
          during = (await readProjectNewState(dataDir, "demo"))?.steps.start;
          return fixed.start(input);
        },
      }),
    ).toBe(0);
    expect(during).toBeUndefined();
    const text = out.join("\n");
    expect(text).toContain(
      "✓ GitHub 仓库、部署密钥和检查工作流：私有仓库 https://github.com/IndieMiao/demo（基线 main），检查工作流已提交，六步命令都是 true（已完成）",
    );
    expect(text).toContain(
      "✓ 启动常驻会话：已启动 PM Office、PM Ops、主机运维",
    );
    // Nothing recreated: one repository bootstrap, same roles, three standing
    // Assignments, one project, one card.
    expect(github.calls).toHaveLength(1);
    const after = snapshot("demo");
    expect(after.roles).toBe(before.roles);
    expect(after.standing.map((a) => a.id)).toEqual(
      before.standing.map((a) => a.id),
    );
    expect(after.standing).toHaveLength(3);
    expect(after.cards).toHaveLength(1);
    state = await readProjectNewState(dataDir, "demo");
    expect(state?.finished_at).toBeDefined();

    // A third run does nothing new.
    expect(
      await run(["demo"], { bootstrap: github.bootstrap, start: fixed.start }),
    ).toBe(0);
    expect(github.calls).toHaveLength(1);
    expect(snapshot("demo").cards).toHaveLength(1);
    expect(
      snapshot("demo").timeline.filter((e) => e.type === "comment"),
    ).toHaveLength(1);
  });

  test("C-1049: while one run holds the project, another stops at once and runs no step", async () => {
    const github = fakeGithub();
    const broken = fakeStart(new Set(["A-1"]));
    expect(
      await run(["demo"], { bootstrap: github.bootstrap, start: broken.start }),
    ).toBe(1);
    const before = readFileSync(
      join(dataDir, "project-new", "demo.json"),
      "utf8",
    );

    // Another run (a terminal, or the page's 重试) is still going.
    const other = await acquireProjectNewLock(dataDir, "demo");
    expect(other.ok).toBe(true);
    const fixed = fakeStart();
    for (const args of [["demo"], ["--id", "demo", "demo"]]) {
      out = [];
      err = [];
      expect(await main(["project", "new", ...args], io)).toBe(1);
      expect(err.join("\n")).toContain(
        `项目 demo 正在由另一个 cardigan project new（进程 ${process.pid}`,
      );
      expect(err.join("\n")).toContain("这次没有执行任何步骤");
    }
    await expect(
      runProjectNew(["demo"], io, {
        bootstrap: github.bootstrap,
        start: fixed.start,
      }),
    ).rejects.toThrow("这次没有执行任何步骤");
    expect(fixed.started).toEqual([]);
    expect(github.calls).toHaveLength(1);
    expect(
      readFileSync(join(dataDir, "project-new", "demo.json"), "utf8"),
    ).toBe(before);
    // A new project's number is held the same way before its record exists.
    const shop = await acquireProjectNewLock(dataDir, "shop");
    expect(await main(["project", "new", "shop"], io)).toBe(1);
    expect(await readProjectNewState(dataDir, "shop")).toBeUndefined();
    if (shop.ok) await shop.release();

    // Once it ends, the rerun continues and leaves no lock behind.
    if (other.ok) await other.release();
    expect(
      await run(["demo"], { bootstrap: github.bootstrap, start: fixed.start }),
    ).toBe(0);
    expect(existsSync(join(dataDir, "project-new", "demo.lock"))).toBe(false);
  });

  test("a merge gate that cannot be written stops before anything after it; fixed, the rerun finishes", async () => {
    const github = fakeGithub();
    const file = join(io.env.CARDIGAN_CONFIG_DIR as string, "merge-gate.yaml");
    const original = readFileSync(file, "utf8");
    // Someone already wrote a section for the project by hand.
    writeFileSync(
      file,
      `${original}\n`.replace(
        "projects:\n",
        "projects:\n  demo:\n    executor: missing-executor\n",
      ),
      { mode: 0o600 },
    );
    expect(
      await run(["demo"], {
        bootstrap: github.bootstrap,
        start: fakeStart().start,
      }),
    ).toBe(1);
    expect(err.join("\n")).toContain("✗ 合并闸门：merge-gate.yaml 未改动");
    expect(snapshot("demo").standing).toHaveLength(0);
    writeFileSync(file, original, { mode: 0o600 });
    expect(
      await run(["demo"], {
        bootstrap: github.bootstrap,
        start: fakeStart().start,
      }),
    ).toBe(0);
    expect(github.calls).toHaveLength(1);
  });

  test("waits for the App: --no-wait stops with the install link in Needs You, the rerun continues once installed", async () => {
    const github = fakeGithub("missing");
    let installed = false;
    const recheck: ProjectNewDeps["recheck"] = async ({ project }) => {
      if (!installed) return undefined;
      const state: GithubBootstrapState = {
        version: 1,
        project,
        repo: `IndieMiao/${project}`,
        app: {
          app_id: 1234,
          private_key_file: "credentials/app.pem",
          slug: "cardigan-checks",
          status: "covered",
          installation_id: 77,
        },
        steps: {},
      };
      await writeBootstrapState(dataDir, state);
      return {
        state,
        coverage: {
          status: "covered",
          slug: "cardigan-checks",
          installationId: 77,
        },
      };
    };
    const deps = {
      bootstrap: github.bootstrap,
      start: fakeStart().start,
      recheck,
    };
    expect(await run(["demo", "--no-wait"], deps)).toBe(1);
    expect(out.join("\n")).toContain(
      "… GitHub App 覆盖仓库：等所有者把 GitHub App cardigan-checks 装到 IndieMiao/demo：https://github.com/settings/installations/77",
    );
    const open = snapshot("demo").actions.filter((a) => a.status === "open");
    expect(open).toHaveLength(1);
    expect(JSON.stringify(open[0])).toContain(
      "https://github.com/settings/installations/77",
    );
    expect(
      (await readProjectNewState(dataDir, "demo"))?.steps.app?.status,
    ).toBe("waiting");

    // C-1049: had the step failed instead, the rerun clears that failure and
    // still rechecks the installation first (no waiting needed).
    const stopped = (await readProjectNewState(dataDir, "demo")) as NonNullable<
      Awaited<ReturnType<typeof readProjectNewState>>
    >;
    recordProjectNewStep(
      stopped,
      "app",
      "failed",
      "查询安装失败",
      new Date().toISOString(),
    );
    await writeProjectNewState(dataDir, stopped);
    installed = true;
    expect(await run(["demo", "--no-wait"], deps)).toBe(0);
    expect(snapshot("demo").actions.filter((a) => a.status === "open")).toEqual(
      [],
    );
    expect(github.calls).toHaveLength(1);
  });

  test("a taken project number or a changed flag on a rerun is refused without touching anything", async () => {
    expect(await main(["project", "new", "alpha"], io)).toBe(2);
    expect(err.join("\n")).toContain(
      "项目编号 alpha 已被现有项目占用，没有改动它",
    );
    expect(await readProjectNewState(dataDir, "alpha")).toBeUndefined();

    const broken = fakeStart(new Set(["A-1"]));
    const github = fakeGithub();
    expect(
      await run(["demo"], { bootstrap: github.bootstrap, start: broken.start }),
    ).toBe(1);
    await expect(
      runProjectNew(["demo", "--repo", "git@github.com:other/demo.git"], io, {
        bootstrap: github.bootstrap,
      }),
    ).rejects.toThrow("上次用的 --repo 是 （未给），续做时不能改");
  });

  /**
   * C-1045: the real host — general staff on alpha and sensen, a second PM,
   * sensen's own “·森” staff, and alpha's standing seats held by named PMs.
   */
  async function sharedHost() {
    await cli(["project", "create", "sensen", "--code", "SEN"]);
    for (const e of snapshot("alpha").employees)
      await cli(["employee", "update", e.id, "--projects", "alpha,sensen"]);
    const add = async (name: string, role: string, projects: string) => {
      await cli([
        "employee",
        "add",
        "--name",
        name,
        "--title",
        role,
        "--role",
        role,
        "--projects",
        projects,
      ]);
      const found = snapshot("alpha").employees.find((e) => e.name === name);
      return found?.id as string;
    };
    const pm = snapshot("alpha").employees.find((e) => e.role_id === "pm")
      ?.id as string;
    const xiao = await add("萧何", "pm", "alpha,sensen");
    const sen = await add("萧何·森", "pm", "sensen");
    const painter = await add("王希孟·森", "coder", "sensen");
    // alpha: 萧何 is the Office, the first PM the Ops.
    await cli(["project-template", "apply", "general", "--project", "alpha"]);
    await cli([
      "pm",
      "create",
      "--office",
      "--employee",
      xiao,
      "--project",
      "alpha",
    ]);
    await cli([
      "pm",
      "create",
      "--ops",
      "--employee",
      pm,
      "--project",
      "alpha",
    ]);
    return { pm, xiao, sen, painter };
  }

  const seatHolders = (project: string) =>
    Object.fromEntries(
      snapshot(project).standing.map((a) => [
        a.standing_mode ?? a.role_id,
        a.employee_id,
      ]),
    );

  test("several PM employees: no flags, the default rule picks alpha's Office and Ops holders and finishes; sensen's own staff stay out", async () => {
    const { pm, xiao, sen, painter } = await sharedHost();
    const code = await run(["demo"], {
      bootstrap: fakeGithub().bootstrap,
      start: fakeStart().start,
    });
    expect(code, [...out, ...err].join("\n")).toBe(0);
    expect(seatHolders("demo")).toMatchObject({ office: xiao, ops: pm });
    const text = out.join("\n");
    expect(text).toContain(
      `PM Office ${xiao} 萧何（在主项目 alpha 当PM Office）`,
    );
    expect(text).toContain(
      `专属员工、没加的：${sen} 萧何·森、${painter} 王希孟·森`,
    );
    const employees = snapshot("demo").employees;
    for (const id of [sen, painter])
      expect(employees.find((e) => e.id === id)?.projects).toEqual(["sensen"]);
    expect(employees.find((e) => e.id === xiao)?.projects).toEqual([
      "alpha",
      "sensen",
      "demo",
    ]);
    const state = await readProjectNewState(dataDir, "demo");
    expect(state?.outputs.staff).toMatchObject({ pm_office: xiao, pm_ops: pm });
  });

  test("--pm-office/--pm-ops/--employees are used; a wrong employee is refused with its reason before anything is created", async () => {
    const { pm, xiao, sen, painter } = await sharedHost();
    await expect(
      runProjectNew(["demo", "--pm-office", painter], io, {}),
    ).rejects.toThrow(
      `--pm-office ${painter}：${painter} 王希孟·森 的角色是 coder，PM Office要 pm 角色的员工`,
    );
    await expect(
      runProjectNew(["demo", "--pm-ops", "E-999"], io, {}),
    ).rejects.toThrow("--pm-ops E-999：没有这个员工");
    expect(snapshot("demo").project).toBeUndefined();

    const host = snapshot("alpha").employees.find(
      (e) => e.role_id === "host_ops",
    )?.id as string;
    const code = await run(
      [
        "demo",
        "--employees",
        `${sen},${painter}`,
        "--pm-office",
        sen,
        "--pm-ops",
        xiao,
        "--host-ops",
        host,
      ],
      { bootstrap: fakeGithub().bootstrap, start: fakeStart().start },
    );
    expect(code, [...out, ...err].join("\n")).toBe(0);
    expect(seatHolders("demo")).toMatchObject({
      office: sen,
      ops: xiao,
      host_ops: host,
    });
    const serving = snapshot("demo")
      .employees.filter((e) => e.projects?.includes("demo"))
      .map((e) => e.id)
      .sort();
    expect(serving).toEqual([sen, painter, xiao, host].sort());
    expect(serving).not.toContain(pm);
  });

  test("C-1048: alpha's Office is external and nobody else held it — the PM without another seat gets it; the choice then stays on reruns", async () => {
    // Like production: alpha's Office is an external employee, its Ops a
    // named PM, and a third PM holds nothing.
    await cli(["project", "create", "sensen", "--code", "SEN"]);
    for (const e of snapshot("alpha").employees)
      await cli(["employee", "update", e.id, "--projects", "alpha,sensen"]);
    for (const name of ["萧何", "张良"])
      await cli([
        "employee",
        "add",
        "--name",
        name,
        "--title",
        "pm",
        "--role",
        "pm",
        "--projects",
        "alpha,sensen",
      ]);
    const pms = snapshot("alpha")
      .employees.filter((e) => e.role_id === "pm")
      .map((e) => e.id);
    expect(pms).toHaveLength(3);
    const [free, ops, outside] = pms as [string, string, string];
    await cli(["project-template", "apply", "general", "--project", "alpha"]);
    await cli([
      "pm",
      "create",
      "--ops",
      "--employee",
      ops,
      "--project",
      "alpha",
    ]);
    await cli([
      "pm",
      "create",
      "--office",
      "--employee",
      outside,
      "--project",
      "alpha",
    ]);
    await cli([
      "pm",
      "rotate",
      "--office",
      "--external",
      "--employee",
      outside,
      "--project",
      "alpha",
    ]);
    expect(seatHolders("alpha")).toMatchObject({ office: outside, ops });

    // The first run fails late; the seats are settled already.
    const github = fakeGithub();
    expect(
      await run(["demo"], {
        bootstrap: github.bootstrap,
        start: fakeStart(new Set(["A-1"])).start,
      }),
    ).toBe(1);
    const first = (await readProjectNewState(dataDir, "demo"))?.outputs.staff;
    expect(first).toMatchObject({ pm_office: free, pm_ops: ops });
    expect(first?.reasons?.pm_office).toBe(
      `候选 ${free} 员工-pm、${ops} 萧何 都没在其它项目当PM Office，选没有其它常驻身份的 ${free} 员工-pm`,
    );
    expect(out.join("\n")).toContain("选没有其它常驻身份的");
    // The external employee still joins as general staff, but holds no seat.
    expect(first?.add).toContain(outside);
    expect(Object.values(first?.reasons ?? {}).join()).not.toContain(outside);
    expect([first?.pm_office, first?.pm_ops]).not.toContain(outside);

    // Now settled: a different choice is refused, the plain rerun keeps it.
    await expect(
      runProjectNew(["demo", "--pm-office", ops], io, {}),
    ).rejects.toThrow("员工和常驻 PM 已经定了，上次的 --pm-office 是");
    expect(
      await run(["demo"], {
        bootstrap: github.bootstrap,
        start: fakeStart().start,
      }),
    ).toBe(0);
    expect((await readProjectNewState(dataDir, "demo"))?.outputs.staff).toEqual(
      first,
    );
    expect(seatHolders("demo")).toMatchObject({ office: free, ops });
  });

  test("human-only: Token mode is refused", async () => {
    expect(CLI_TOOLS["project new"]).toBeNull();
    await expect(
      runProjectNew(["demo"], {
        ...io,
        env: { ...io.env, CARDIGAN_TOKEN: "x" },
      }),
    ).rejects.toThrow("仅限人类");
  });
});
