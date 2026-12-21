import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCard, projectPreferences } from "@cardigan/domain";
import {
  loadMergeGateConfig,
  loadRuntimeWorkers,
  runtimeTargetBinding,
  runtimeWorkersPath,
} from "@cardigan/host";
import { loadCommandState } from "@cardigan/mcp-server";
import { listRoleVersions, Store } from "@cardigan/store";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { roleConfig } from "../../../test-support/launch-fixture.js";
import { humanActor, runCommand } from "./host.js";
import { main } from "./index.js";
import type { CliIo } from "./io.js";
import { comparablePreferences, GATE_PREFERENCES } from "./project-copy.js";
import { checkWorkflowSource } from "./project-doctor.js";

const root = new URL("../../../", import.meta.url);
const template = readFileSync(
  new URL("docs/templates/cardigan-check.yml", root),
  "utf8",
);
const executorSnippet = readFileSync(
  new URL("docs/templates/merge-gate-github-executor.yaml", root),
  "utf8",
);
const ownWorkflow = readFileSync(
  new URL(".github/workflows/cardigan-check.yml", root),
  "utf8",
);

let dataDir: string;
let out: string[];
let err: string[];
let io: CliIo;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "cardigan-cli-doctor-"));
  out = [];
  err = [];
  io = {
    env: {
      CARDIGAN_CONFIG_DIR: roleConfig(dataDir, "codex-agent", "claude-opus"),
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
      throw new Error("project commands must not spawn");
    },
    // Real git for the repository checks; nothing else is spawned.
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
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

function fail(): never {
  throw new Error("Missing fixture worker");
}

async function run(argv: string[]): Promise<number> {
  out = [];
  return main(argv, io);
}

function gitRepo(dir: string, files: Record<string, string>): void {
  const git = (...args: string[]) => {
    const result = spawnSync("git", ["-C", dir, ...args], {
      encoding: "utf8",
    });
    if (result.status !== 0) throw new Error(result.stderr);
  };
  mkdirSync(dir, { recursive: true });
  git("init", "-q", "-b", "main");
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  git("add", ".");
  git(
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@example.invalid",
    "commit",
    "-q",
    "-m",
    "init",
  );
}

/** A fully onboarded source project, the way an existing project looks. */
async function sourceProject(): Promise<void> {
  const steps: string[][] = [
    ["project", "create", "alpha", "--code", "ALP"],
    [
      "role",
      "add",
      "alpha",
      "pm",
      "--allowed-tools",
      "record_decision,post_comment,get_card,whoami,finish_run",
    ],
    ["role", "add", "alpha", "coder", "--allowed-tools", "submit_delivery"],
    ["role", "add", "alpha", "reviewer", "--allowed-tools", "submit_review"],
    ["role", "add", "alpha", "host_ops", "--allowed-tools", "post_comment"],
    [
      "role",
      "copy",
      "independent_reviewer",
      "independent_reviewer",
      "--from-default",
      "--project",
      "alpha",
    ],
    ["role", "deactivate", "independent_reviewer", "--project", "alpha"],
    [
      "preference",
      "set",
      "system-merge-shadow-policy",
      '{"role_rule_paths":["roles/**"],"release_paths":[]}',
      "--project",
      "alpha",
    ],
    ["preference", "set", "flow-version", "5", "--project", "alpha"],
    ["preference", "set", "auto-merge", "on", "--project", "alpha"],
    [
      "preference",
      "set",
      "high-risk-paths",
      '["src/auth/**"]',
      "--project",
      "alpha",
    ],
    [
      "preference",
      "set",
      "auto-security-paths",
      '[".github/**","deploy/**"]',
      "--project",
      "alpha",
    ],
    [
      "preference",
      "set",
      "decision-delegation",
      "spending",
      "on",
      "--project",
      "alpha",
    ],
    [
      "preference",
      "set",
      "human-card-templates",
      "dev",
      "on",
      "--project",
      "alpha",
    ],
    ["preference", "set", "review-max-rounds", "6", "--project", "alpha"],
    [
      "employee",
      "add",
      "--name",
      "张良",
      "--title",
      "PM",
      "--role",
      "pm",
      "--avatar",
      "library:zhang-liang",
    ],
    [
      "employee",
      "add",
      "--name",
      "关羽",
      "--title",
      "运维",
      "--role",
      "host_ops",
      "--avatar",
      "library:guan-yu",
    ],
    ["employee", "add", "--name", "赵云", "--title", "开发", "--role", "coder"],
    [
      "employee",
      "add",
      "--name",
      "诸葛亮",
      "--title",
      "审核",
      "--role",
      "reviewer",
    ],
  ];
  for (const argv of steps) {
    const code = await run(argv);
    expect(code, `${argv.join(" ")}\n${err.join("\n")}`).toBe(0);
  }
}

function snapshot(project: string) {
  const store = Store.open({ dataDir });
  try {
    return store.uow.read((tx) => ({
      roles: [
        ...new Map(
          listRoleVersions(tx, project).map((r) => [r.role_id, r]),
        ).values(),
      ],
      preferences: projectPreferences(loadCommandState(tx, project)),
    }));
  } finally {
    store.close();
  }
}

describe("project copy-setup", () => {
  test("create --from copies every active role and the preferences", async () => {
    await sourceProject();
    const before = snapshot("alpha");
    expect(
      await run([
        "project",
        "create",
        "beta",
        "--code",
        "BET",
        "--from",
        "alpha",
      ]),
    ).toBe(0);
    const text = out.join("\n");
    expect(text).toContain("已从项目 alpha 复制到 beta");
    // PM decision C-794#8: authorizations and gates stay at the defaults.
    expect(text).toContain(
      "授权和门禁类不复制，保持本项目原值，需要时由人设置：flow-version、decision-delegation、auto-merge、high-risk-paths、auto-security-paths、system-merge-shadow-policy",
    );
    const alpha = snapshot("alpha");
    const beta = snapshot("beta");
    const active = (roles: typeof alpha.roles) =>
      roles
        .filter((r) => r.status !== "inactive")
        .map((r) => ({
          id: r.role_id,
          tools: r.allowed_tools,
          kind: r.kind,
          profile: r.launch_profile_ref,
          instructions: r.instructions,
        }));
    // Same number of active roles, same definitions; the inactive one stays behind.
    expect(active(beta.roles)).toEqual(active(alpha.roles));
    expect(active(beta.roles)).toHaveLength(4);
    expect(beta.roles.map((r) => r.role_id)).not.toContain(
      "independent_reviewer",
    );
    expect(comparablePreferences(beta.preferences)).toBe(
      comparablePreferences(alpha.preferences),
    );
    expect(beta.preferences).toMatchObject({
      review_max_rounds: 6,
      human_card_templates: ["story", "dev"],
    });
    for (const gate of [
      "flow_version",
      "decision_delegation",
      "auto_merge",
      "high_risk_paths",
      "auto_security_paths",
      "system_merge_shadow_policy",
    ] as const)
      expect(beta.preferences[gate]).toBeUndefined();
    expect(alpha.preferences.auto_merge).toBe("on");
    // The source is only read.
    expect(alpha).toEqual(before);
  });

  test("no authorization or gate preference is ever copied", async () => {
    await sourceProject();
    // Every gate set to a non-default value, written directly.
    const gates = {
      flow_version: 5,
      decision_delegation: { spending: true, publish: true },
      auto_merge: "on",
      auto_merge_after_minutes: 30,
      auto_merge_paused: true,
      pm_merge_confirmation: false,
      pm_confirm_role_rule_implementations: false,
      pm_confirm_human_decided_merges: false,
      enable_reviewer_browser: true,
      independent_review_limit_delegation: true,
      independent_review_limit_delegation_max: 3,
      system_review_limit_raise: true,
      system_review_limit_max_raises: 2,
      high_risk_paths: ["src/**"],
      auto_security_paths: [".github/**", "src/**"],
      role_rule_paths: ["roles/**"],
      system_merge_shadow_policy: { role_rule_paths: [], release_paths: [] },
      pm_owner_messages: true,
    } as const;
    expect(Object.keys(gates).sort()).toEqual(
      Object.keys(GATE_PREFERENCES).sort(),
    );
    const store = Store.open({ dataDir });
    try {
      store.uow.run((tx) =>
        tx.project_preferences.put("alpha", {
          ...snapshot("alpha").preferences,
          ...gates,
          tick_profile: true,
        }),
      );
    } finally {
      store.close();
    }
    expect(
      await run([
        "project",
        "create",
        "beta",
        "--code",
        "BET",
        "--from",
        "alpha",
      ]),
    ).toBe(0);
    const beta = snapshot("beta").preferences;
    // Absent, or null for auto_merge_after_minutes: the defaults.
    for (const key of Object.keys(gates))
      expect(beta[key as keyof typeof beta] ?? null, key).toBeNull();
    expect(beta.tick_profile).toBe(true);
    expect(out.join("\n")).toContain(
      `授权和门禁类不复制，保持本项目原值，需要时由人设置：${Object.values(GATE_PREFERENCES).join("、")}`,
    );
  });

  test("existing roles are kept and reported; a second copy changes nothing", async () => {
    await sourceProject();
    expect(await run(["project", "create", "beta", "--code", "BET"])).toBe(0);
    expect(
      await run([
        "role",
        "add",
        "beta",
        "coder",
        "--allowed-tools",
        "submit_delivery,post_comment",
      ]),
    ).toBe(0);
    expect(
      await run([
        "preference",
        "set",
        "review-max-rounds",
        "3",
        "--project",
        "beta",
      ]),
    ).toBe(0);
    expect(
      await run([
        "project",
        "copy-setup",
        "--from",
        "alpha",
        "--project",
        "beta",
      ]),
    ).toBe(0);
    expect(out.join("\n")).toContain("目标项目已有、未覆盖的角色：coder");
    // A value the target had set is named when the copy replaces it.
    expect(out.join("\n")).toContain(
      "目标项目原有值被源项目覆盖的偏好：review_max_rounds",
    );
    const coder = snapshot("beta").roles.find((r) => r.role_id === "coder");
    expect(coder?.allowed_tools).toEqual(["submit_delivery", "post_comment"]);
    expect(
      await run([
        "project",
        "copy-setup",
        "--from",
        "alpha",
        "--project",
        "beta",
      ]),
    ).toBe(0);
    expect(out.join("\n")).toContain("角色 0 个：无");
    expect(out.join("\n")).not.toContain("被源项目覆盖");
  });

  test("a role whose launch profile is missing on this host copies nothing", async () => {
    await sourceProject();
    io = {
      ...io,
      env: {
        ...io.env,
        CARDIGAN_CONFIG_DIR: roleConfig(join(dataDir, "other"), "claude-opus"),
      },
    };
    expect(await run(["project", "create", "beta", "--code", "BET"])).toBe(0);
    expect(
      await run([
        "project",
        "copy-setup",
        "--from",
        "alpha",
        "--project",
        "beta",
      ]),
    ).toBe(2);
    expect(err.join("\n")).toContain("未复制任何内容");
    expect(snapshot("beta").roles).toEqual([]);
    err = [];
    expect(
      await run([
        "project",
        "create",
        "gamma",
        "--code",
        "GAM",
        "--from",
        "alpha",
      ]),
    ).toBe(2);
    expect(err.join("\n")).toContain(
      "项目 gamma 已创建、未复制任何角色和偏好；处理后运行 cardigan project copy-setup --from alpha --project gamma",
    );
  });

  test("the source must exist and differ from the target", async () => {
    await sourceProject();
    expect(
      await run([
        "project",
        "copy-setup",
        "--from",
        "nope",
        "--project",
        "alpha",
      ]),
    ).toBe(2);
    expect(
      await run([
        "project",
        "copy-setup",
        "--from",
        "alpha",
        "--project",
        "alpha",
      ]),
    ).toBe(2);
  });

  test("Token mode cannot run either command", async () => {
    io = { ...io, env: { ...io.env, CARDIGAN_TOKEN: "x" } };
    expect(await run(["project", "doctor"])).toBe(2);
    expect(await run(["project", "copy-setup", "--from", "alpha"])).toBe(2);
    expect(err.join("\n")).toContain("仅限人类");
  });
});

describe("project doctor", () => {
  test("is read-only: the database is unchanged and never created", async () => {
    await sourceProject();
    // WAL mode: a write may land in the -wal file, so hash both.
    const files = () =>
      ["cardigan.db", "cardigan.db-wal"]
        .map((name) => join(dataDir, name))
        .filter((file) => existsSync(file))
        .map((file) =>
          createHash("sha256").update(readFileSync(file)).digest("hex"),
        );
    const before = files();
    expect(await run(["project", "doctor", "--project", "alpha"])).toBe(1);
    expect(files()).toEqual(before);
    const absent = join(dataDir, "absent");
    expect(
      await run([
        "project",
        "doctor",
        "--project",
        "alpha",
        "--data-dir",
        absent,
      ]),
    ).toBe(2);
    expect(existsSync(absent)).toBe(false);
  });

  test("a bare project lists the missing onboarding steps", async () => {
    expect(await run(["project", "create", "beta", "--code", "BET"])).toBe(0);
    expect(await run(["project", "doctor", "--project", "beta"])).toBe(1);
    const text = out.join("\n");
    for (const line of [
      "✗ 1 仓库克隆到主机",
      "✓ 2 建项目并登记代号：代号 BET",
      "✗ 3 登记仓库和基线：未登记",
      "✗ 4 角色：0 个启用角色；缺 pm、host_ops",
      "! 6 项目偏好",
      "✗ 7 merge-gate.yaml 项目段和执行器：没有本项目段",
      "- 8 GitHub App 和部署密钥：未用 GitHub 执行器，不需要",
      "✗ 10 常驻 PM Office、PM Ops、主机运维：未建：PM Office、PM Ops、主机运维",
      "? 11 给常驻 PM 发开工指令：项目还没有卡",
      "- 12-18 远程机器：项目只用本机（local）",
      "- 19 run-capacity.yaml 项目上限和资源名额：未设（可选），共用机器名额",
    ])
      expect(text).toContain(line);
    // C-1040: the merge gate section is added without a restart.
    expect(text).toContain("cardigan config merge-gate add beta --repo");
    expect(text).not.toContain("（改后重启 server）");
  });

  test("C-1067: 7a reports whether the host GitHub proxy covers the project", async () => {
    const repo = join(dataDir, "repos", "beta");
    gitRepo(repo, { ".github/workflows/cardigan-check.yml": template });
    const credentials = join(dataDir, "credentials");
    mkdirSync(credentials, { mode: 0o700 });
    for (const file of ["app.pem", "deploy-key", "known_hosts"])
      writeFileSync(join(credentials, file), "fixture", { mode: 0o600 });
    for (const argv of [
      ["project", "create", "beta", "--code", "BET"],
      ["project", "set-repo", "--path", repo, "--project", "beta"],
    ])
      expect(await run(argv), err.join("\n")).toBe(0);
    const gate = executorSnippet
      .replaceAll("<project_id>", "beta")
      .replaceAll("<owner>/<repo>", "acme/beta")
      .replace("<GitHub App 编号>", "1")
      .replace("<安装编号>", "2")
      .replace("<App 私钥，相对数据目录的路径>", "credentials/app.pem")
      .replace("<App 名>[bot]", "beta-checks[bot]")
      .replace("<部署私钥，相对数据目录的路径>", "credentials/deploy-key")
      .replace("<known_hosts，相对数据目录的路径>", "credentials/known_hosts");
    const writeGate = (top: string) =>
      writeFileSync(
        join(io.env.CARDIGAN_CONFIG_DIR as string, "merge-gate.yaml"),
        `${top}${gate}`,
        { mode: 0o600 },
      );
    const central = join(dataDir, "central", "beta.git");
    mkdirSync(central, { recursive: true });
    spawnSync("git", ["init", "-q", "--bare", central]);
    const setManual = (key: string, value: string) =>
      spawnSync("git", ["-C", central, "config", "--local", key, value]);
    const line = async () => {
      await run(["project", "doctor", "--project", "beta"]);
      return out
        .join("\n")
        .split("\n")
        .find((l) => l.includes(" 7a "));
    };

    writeGate("");
    expect(await line()).toBe(
      "- 7a GitHub 代理：主机没配 GitHub 代理，直连 GitHub",
    );
    setManual("http.https://github.com/.proxy", "http://127.0.0.1:7890");
    expect(await line()).toBe(
      "! 7a GitHub 代理：主机没配 GitHub 代理；中心仓库手工配了 http.https://github.com/.proxy=http://127.0.0.1:7890，只对候选推送生效，合并推送和 GitHub API 仍直连",
    );
    writeGate("github:\n  proxy: http://127.0.0.1:7890\n");
    expect(await line()).toBe(
      "! 7a GitHub 代理：主机代理 http://127.0.0.1:7890：候选推送和 GitHub API、1 条 GitHub 推送路线经代理；中心仓库遗留手工配置 http.https://github.com/.proxy=http://127.0.0.1:7890，已被主机代理覆盖，可删掉",
    );
    setManual(
      "http.https://github.com/acme/beta.git.proxy",
      "http://u:pw@10.0.0.1:1",
    );
    const overridden = await line();
    expect(overridden).toMatch(
      /^✗ 7a GitHub 代理：中心仓库的 http\.https:\/\/github\.com\/acme\/beta\.git\.proxy=http:\/\/\*\*\*@10\.0\.0\.1:1 比主机代理更具体，候选推送仍走它/u,
    );
    expect(out.join("\n")).not.toContain("pw@");
    spawnSync("git", [
      "-C",
      central,
      "config",
      "--local",
      "--remove-section",
      "http.https://github.com/acme/beta.git",
    ]);
    spawnSync("git", [
      "-C",
      central,
      "config",
      "--local",
      "--remove-section",
      "http.https://github.com/",
    ]);
    expect(await line()).toBe(
      "✓ 7a GitHub 代理：主机代理 http://127.0.0.1:7890：候选推送和 GitHub API、1 条 GitHub 推送路线经代理",
    );
  });

  test("C-1073: 7b reports whether host merges read the baseline's .gitattributes", async () => {
    expect(
      await run(["project", "create", "beta", "--code", "BET"]),
      err.join("\n"),
    ).toBe(0);
    const line = async () => {
      await run(["project", "doctor", "--project", "beta"]);
      return out
        .join("\n")
        .split("\n")
        .find((l) => l.includes(" 7b "));
    };
    expect(await line()).toMatch(
      /^✓ 7b 合并规则（\.gitattributes）：主机 git version \S+：合并按基线上的 \.gitattributes 取规则$/u,
    );
    const central = join(dataDir, "central", "beta.git");
    spawnSync("git", ["init", "-q", "--bare", central]);
    writeFileSync(
      join(central, "info", "attributes"),
      "# hand-written\n/STATUS.md merge=union\n",
    );
    expect(await line()).toMatch(
      /^! 7b 合并规则（\.gitattributes）：主机 git version \S+：合并按基线上的 \.gitattributes 取规则；中心仓库 info\/attributes 还有 1 条手工规则，优先于 \.gitattributes$/u,
    );
    const real = io.captureCommand;
    io = {
      ...io,
      captureCommand: async (command, args, options) =>
        args.includes("--version")
          ? { code: 0, stdout: "git version 2.39.5\n", stderr: "" }
          : real(command, args, options),
    };
    expect(await line()).toBe(
      "! 7b 合并规则（.gitattributes）：主机 git version 2.39.5 低于 2.40：主机合并不读基线上的 .gitattributes，merge=union 等规则不生效",
    );
  });

  test("simulated onboarding of a new project from an existing one", async () => {
    await sourceProject();
    // Hand edits counted here: one merge-gate.yaml section, one workflow file.
    const repo = join(dataDir, "repos", "beta");
    gitRepo(repo, { ".github/workflows/cardigan-check.yml": template });
    const credentials = join(dataDir, "credentials");
    mkdirSync(credentials, { mode: 0o700 });
    for (const file of ["app.pem", "deploy-key", "known_hosts"]) {
      writeFileSync(join(credentials, file), "fixture", { mode: 0o600 });
      chmodSync(join(credentials, file), 0o600);
    }
    writeFileSync(
      join(io.env.CARDIGAN_CONFIG_DIR as string, "merge-gate.yaml"),
      executorSnippet
        .replaceAll("<project_id>", "beta")
        .replaceAll("<owner>/<repo>", "acme/beta")
        .replace("<GitHub App 编号>", "1")
        .replace("<安装编号>", "2")
        .replace("<App 私钥，相对数据目录的路径>", "credentials/app.pem")
        .replace("<App 名>[bot]", "beta-checks[bot]")
        .replace("<部署私钥，相对数据目录的路径>", "credentials/deploy-key")
        .replace(
          "<known_hosts，相对数据目录的路径>",
          "credentials/known_hosts",
        ),
      { mode: 0o600 },
    );
    const steps: string[][] = [
      ["project", "create", "beta", "--code", "BET", "--from", "alpha"],
      ["project", "set-repo", "--path", repo, "--project", "beta"],
      // Gates the copy leaves to the human.
      [
        "preference",
        "set",
        "system-merge-shadow-policy",
        '{"role_rule_paths":[],"release_paths":[]}',
        "--project",
        "beta",
      ],
      ["preference", "set", "flow-version", "5", "--project", "beta"],
      ["preference", "set", "auto-merge", "on", "--project", "beta"],
      [
        "preference",
        "set",
        "high-risk-paths",
        '["lib/**"]',
        "--project",
        "beta",
      ],
      [
        "preference",
        "set",
        "auto-security-paths",
        '[".github/**"]',
        "--project",
        "beta",
      ],
      ["pm", "create", "--office", "--project", "beta"],
      ["pm", "create", "--ops", "--project", "beta"],
      ["host-ops", "create", "--project", "beta"],
    ];
    for (const argv of steps) {
      const code = await run(argv);
      expect(code, `${argv.join(" ")}\n${err.join("\n")}`).toBe(0);
    }
    const code = await run(["project", "doctor", "--project", "beta"]);
    const text = out.join("\n");
    expect(code, text).toBe(0);
    for (const line of [
      `✓ 1 仓库克隆到主机：${repo}（main）`,
      "✓ 3 登记仓库和基线",
      "✓ 4 角色：4 个启用角色",
      "✓ 5 员工",
      "✓ 6 项目偏好：流程版本 5，自动合并 on，高危路径 1 条",
      "✓ 7 merge-gate.yaml 项目段和执行器：执行器 github-actions-beta（GitHub acme/beta，已配步骤合同）",
      "? 8 GitHub App 和部署密钥",
      "✓ 9 基线上的检查工作流：main 的 .github/workflows/cardigan-check.yml 与步骤合同一致",
      "! 10 常驻 PM Office、PM Ops、主机运维：未启动：PM Office、PM Ops、主机运维",
      "缺 0 项",
    ])
      expect(text).toContain(line);

    // V-3489: a card baseline is Agent input and must never reach git as an
    // option (`git show --output=<path>` would overwrite a symlink target).
    const victim = join(dataDir, "victim.txt");
    writeFileSync(victim, "ORIGINAL");
    const trap = join(dataDir, "agentdir", "evil:.github", "workflows");
    mkdirSync(trap, { recursive: true });
    symlinkSync(victim, join(trap, "cardigan-check.yml"));
    const store = Store.open({ dataDir });
    try {
      runCommand(store, {
        project_id: "beta",
        actor: humanActor("beta", store),
        reduce: (state, actor, ports) =>
          createCard(
            state,
            actor,
            {
              template_id: "general",
              title: "x",
              goal: "x",
              acceptance_criteria: ["x"],
              source: { kind: "quote", text: "x" },
              repo: "example/repo",
              base_branch: `--output=${join(dataDir, "agentdir", "evil")}`,
            },
            ports,
          ),
      });
    } finally {
      store.close();
    }
    expect(await run(["project", "doctor", "--project", "beta"])).toBe(1);
    expect(readFileSync(victim, "utf8")).toBe("ORIGINAL");
    expect(out.join("\n")).toContain("不是合法的分支名，未核对");
  });

  test("a registered remote machine without a binding is reported", async () => {
    expect(await run(["project", "create", "beta", "--code", "BET"])).toBe(0);
    expect(
      await run([
        "machine",
        "register",
        "mini",
        "--label",
        "Mini",
        "--os",
        "darwin",
        "--arch",
        "arm64",
        "--status",
        "offline",
        "--project",
        "beta",
      ]),
    ).toBe(0);
    expect(await run(["project", "doctor", "--project", "beta"])).toBe(1);
    const text = out.join("\n");
    expect(text).toContain(
      "✗ 12-15 mini 接入向导、上线、开启远程派发：登记状态 offline；runtime-workers.yaml 没有本项目绑定",
    );
    expect(text).toContain(
      "cardigan machine update mini --project beta --status online",
    );
  });

  // C-1060: a bound worker without evidence is no longer a dead end.
  test("step 17 reports the automatic first launch, then its failure", async () => {
    expect(await run(["project", "create", "beta", "--code", "BET"])).toBe(0);
    expect(
      await run([
        "machine",
        "register",
        "mini",
        "--label",
        "Mini",
        "--os",
        "darwin",
        "--arch",
        "arm64",
        "--status",
        "online",
        "--project",
        "beta",
      ]),
    ).toBe(0);
    writeFileSync(
      join(io.env.CARDIGAN_CONFIG_DIR as string, "runtime-workers.yaml"),
      JSON.stringify({
        version: 1,
        machines: [
          {
            id: "mini",
            os: "darwin",
            arch: "arm64",
            host: "mini.invalid",
            port: 22,
            identity_file: "/private/identity",
            known_hosts_file: "/private/known_hosts",
            host_key_alias: "mini",
            projects: [
              {
                project_id: "beta",
                user: "beta",
                gid: 2001,
                alias: "beta-mini",
                session: "beta-mini",
                root: "/workers/beta",
                path: "/usr/bin:/bin",
                generation: "one",
                mcp_url: "https://control.example-tailnet.ts.net/mcp",
                allow_remote_launch: true,
                publication: {
                  header_max_bytes: 4096,
                  file_max_bytes: 2048,
                  batch_max_bytes: 8192,
                  timeout_ms: 2000,
                },
                python: "/usr/bin/python3",
                git_helper: "/opt/worker/worker-git.py",
                file_helper: "/opt/worker/worker-files.py",
              },
            ],
          },
        ],
      }),
      { mode: 0o600 },
    );
    await run(["project", "doctor", "--project", "beta"]);
    expect(out.join("\n")).toContain(
      "! 17 mini worktree-preparation.yaml 准备证据：还没有登记：machine check 通过后自动选机会让一张卡在这台首发，成功后自动登记",
    );
    const store = Store.open({ dataDir });
    try {
      const binding = runtimeTargetBinding(
        loadRuntimeWorkers(dataDir, runtimeWorkersPath(io.env)).find(
          (w) => w.project_id === "beta",
        ) ?? fail(),
      ).fingerprint;
      store.database
        .prepare("INSERT INTO worker_preparation_health VALUES (?,?,?,?,?)")
        .run("beta", "mini", binding, 1, null);
    } finally {
      store.close();
    }
    expect(await run(["project", "doctor", "--project", "beta"])).toBe(1);
    const text = out.join("\n");
    expect(text).toContain(
      "✗ 17 mini worktree-preparation.yaml 准备证据：没有登记：首发启动准备失败过，自动选机不再选它首发",
    );
    expect(text).toContain(
      "修复远程环境后用 --machine mini 显式指派一张小卡，成功后自动登记",
    );
  });
});

describe("check workflow source", () => {
  test("the template matches its step contract", async () => {
    const configDir = mkdtempSync(join(tmpdir(), "cardigan-doctor-gate-"));
    try {
      const credentials = join(dataDir, "keys");
      mkdirSync(credentials, { mode: 0o700 });
      writeFileSync(join(credentials, "app.pem"), "x", { mode: 0o600 });
      writeFileSync(
        join(configDir, "merge-gate.yaml"),
        executorSnippet
          .replaceAll("<project_id>", "p")
          .replaceAll("<owner>/<repo>", "acme/p")
          .replace("<GitHub App 编号>", "1")
          .replace("<安装编号>", "2")
          .replace("<App 私钥，相对数据目录的路径>", "keys/app.pem")
          .replace("<App 名>[bot]", "p[bot]")
          .replace(/ {4}push:\n(?: {6}.*\n)+/u, ""),
        { mode: 0o600 },
      );
      const gate = (
        await loadMergeGateConfig({ projectIds: ["p"], configDir, dataDir })
      ).forProject("p");
      expect(gate).toMatchObject({ status: "enabled" });
      const executor = gate.status === "enabled" ? gate.executor : undefined;
      if (executor?.type !== "github") throw new Error("github executor");
      expect(executor.stepContract).toBeDefined();
      expect(
        checkWorkflowSource(template, {
          branch: "main",
          scopedChecks: true,
          ...(executor.stepContract ? { contract: executor.stepContract } : {}),
        }),
      ).toEqual([]);
      // Without the contract the host expects Cardigan's own workflow.
      expect(checkWorkflowSource(template, { branch: "main" })).toHaveLength(1);
    } finally {
      rmSync(configDir, { recursive: true, force: true });
    }
  });

  test("Cardigan's own workflow passes without a contract", () => {
    expect(
      checkWorkflowSource(ownWorkflow, { branch: "main", scopedChecks: true }),
    ).toEqual([]);
  });

  test("C-916: the test shard job is only accepted in Cardigan's exact shape", () => {
    const options = { branch: "main", scopedChecks: true };
    expect(ownWorkflow).toContain("  test-shard:\n");
    // A shard job renamed, or a shard step removed, is not Cardigan's shape.
    expect(
      checkWorkflowSource(
        ownWorkflow.replace("  test-shard:\n", "  shards:\n"),
        options,
      ),
    ).toContain("须只有一个名为 check 的 job");
    expect(
      checkWorkflowSource(
        ownWorkflow.replace(
          "      - name: Build for tests\n        run: pnpm build\n",
          "",
        ),
        options,
      ),
    ).toEqual([
      expect.stringContaining("步骤须与 Cardigan 自己的工作流完全一致"),
    ]);
    // The marker without shards, or shards with a configured contract, fail.
    expect(
      checkWorkflowSource(
        ownWorkflow.slice(
          0,
          ownWorkflow.indexOf("  # C-916: the full Vitest run"),
        ),
        options,
      ),
    ).toEqual([
      expect.stringContaining("步骤须与 Cardigan 自己的工作流完全一致"),
    ]);
    expect(
      checkWorkflowSource(ownWorkflow, {
        ...options,
        contract: { steps: [], postSteps: [] },
      }),
    ).toContain("须只有一个名为 check 的 job");
  });

  test("broken workflows name what is wrong", () => {
    expect(
      checkWorkflowSource(
        template.replace("run-name: cardigan/", "run-name: x/"),
        {
          branch: "main",
        },
      )[0],
    ).toContain("run-name");
    expect(
      checkWorkflowSource(template.replace("      kind:\n", "      kinds:\n"), {
        branch: "main",
        contract: { steps: [], postSteps: [] },
      }),
    ).toContain("缺输入 kind");
    expect(
      checkWorkflowSource(template.replace("  check:\n", "  verify:\n"), {
        branch: "main",
      }),
    ).toContain("须只有一个名为 check 的 job");
    const renamed = checkWorkflowSource(
      template.replace("- name: lint\n", "- name: Lint\n"),
      {
        branch: "main",
        contract: {
          steps: [
            "Checkout candidate",
            "Verify candidate identity",
            "Setup Node",
            "install",
            "build",
            "test",
            "lint",
            "deps",
            "e2e",
          ].map((name) => ({ name })),
          postSteps: [],
        },
      },
    );
    expect(renamed).toContain("检查步骤 lint 须各出现一次");
    expect(renamed.join("\n")).toContain("第 7 步应为 lint，实际 Lint");
    expect(checkWorkflowSource("a: [", { branch: "main" })).toEqual([
      "不是合法的 YAML",
    ]);
  });
});
