import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_AUTO_SECURITY_PATHS,
  DEFAULT_HIGH_RISK_PATHS,
  developmentCardTemplate,
  latestCardTemplate,
  PROJECT_TEMPLATE_AUTHORIZATION_KEYS,
  PROJECT_TEMPLATE_CHECK_STEPS,
  PROJECT_TEMPLATE_PREFERENCE_KEYS,
  projectPreferences,
} from "@cardigan/domain";
import {
  BUILTIN_PROJECT_TEMPLATE_ID,
  builtinProjectTemplateContent,
  projectTemplateDetail,
} from "@cardigan/host";
import { loadCommandState } from "@cardigan/mcp-server";
import { DEFAULT_ROLE_KINDS, defaultRoleDefinition } from "@cardigan/roles";
import { listRoleVersions, Store } from "@cardigan/store";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { roleConfig } from "../../../test-support/launch-fixture.js";
import { main } from "./index.js";
import type { CliIo } from "./io.js";
import { projectDoctor } from "./project-doctor.js";

const root = new URL("../../../", import.meta.url);
const workflowTemplate = parseYaml(
  readFileSync(new URL("docs/templates/cardigan-check.yml", root), "utf8"),
) as { jobs: { check: { steps: { name: string; run?: string }[] } } };

let dataDir: string;
let out: string[];
let err: string[];
let io: CliIo;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "cardigan-cli-project-template-"));
  out = [];
  err = [];
  io = {
    env: {
      // The built-in template's launch profiles.
      CARDIGAN_CONFIG_DIR: roleConfig(
        dataDir,
        "codex-astra",
        "claude-opus",
        // `role add`'s default.
        "codex-agent",
      ),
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
      throw new Error("project template commands must not spawn");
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
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

async function run(argv: string[]): Promise<number> {
  out = [];
  err = [];
  return main(argv, io);
}
async function ok(argv: string[]): Promise<string> {
  const code = await run(argv);
  expect(code, `${argv.join(" ")}\n${err.join("\n")}`).toBe(0);
  return out.join("\n");
}

function snapshot(project: string) {
  const store = Store.open({ dataDir });
  try {
    return store.uow.read((tx) => {
      const state = loadCommandState(tx, project);
      return {
        roles: [
          ...new Map(
            listRoleVersions(tx, project).map((r) => [r.role_id, r]),
          ).values(),
        ].filter((r) => r.status !== "inactive"),
        preferences: projectPreferences(state),
        cardTemplates: state.card_templates ?? [],
      };
    });
  } finally {
    store.close();
  }
}
/** Role definitions without the per-project version. */
const definitions = (roles: ReturnType<typeof snapshot>["roles"]) =>
  roles
    .map(({ version: _v, status: _s, ...role }) => role)
    .sort((a, b) => a.role_id.localeCompare(b.role_id));
const templatePreferences = (p: ReturnType<typeof snapshot>["preferences"]) =>
  Object.fromEntries(
    PROJECT_TEMPLATE_PREFERENCE_KEYS.flatMap((key) =>
      p[key] === undefined ? [] : [[key, p[key]]],
    ),
  );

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

describe("built-in general template", () => {
  test("its values are the generic ones, with nothing from sensen or Cardigan", () => {
    const content = builtinProjectTemplateContent();
    // Roles: the default pack as is, no project rules on top.
    expect(content.roles.map((r) => r.role_id).sort()).toEqual(
      Object.keys(DEFAULT_ROLE_KINDS).sort(),
    );
    for (const role of content.roles)
      expect(role, role.role_id).toMatchObject({ source: "default_pack" });
    // Paths: none of Cardigan's own defaults beyond the mandatory CI path.
    const paths = [
      ...(content.preferences.high_risk_paths ?? []),
      ...(content.preferences.auto_security_paths ?? []),
      ...(content.preferences.system_merge_shadow_policy?.role_rule_paths ??
        []),
      ...(content.preferences.system_merge_shadow_policy?.release_paths ?? []),
    ];
    expect(paths.length).toBeGreaterThan(0);
    for (const path of paths) {
      expect(path).not.toMatch(/^(packages|apps|e2e|test-support)\//);
      if (path !== ".github/**") {
        expect(DEFAULT_HIGH_RISK_PATHS).not.toContain(path);
        expect(DEFAULT_AUTO_SECURITY_PATHS).not.toContain(path);
      }
    }
    expect(content.preferences.role_rule_paths).toBeUndefined();
    // No machine preference, only this host; no custom card templates.
    expect(content.preferences.machine_preference).toBeUndefined();
    expect(content.machines).toEqual(["local"]);
    expect(content.card_templates).toEqual({ custom: [], human: ["story"] });
    // The check commands are the documented generic workflow's.
    const steps = workflowTemplate.jobs.check.steps;
    for (const step of PROJECT_TEMPLATE_CHECK_STEPS)
      expect(content.check_commands[step], step).toBe(
        steps.find((s) => s.name === step)?.run,
      );
    // Every setting, checked as text: no game, device or Cardigan specifics.
    const settings = JSON.stringify({
      name: content.name,
      description: content.description,
      preferences: content.preferences,
      card_templates: content.card_templates,
      check_commands: content.check_commands,
      machines: content.machines,
      roles: content.roles,
    });
    for (const word of [
      "sensen",
      "godot",
      "cardigan",
      "android",
      "emulator",
      "mac-mini",
      "@cardigan",
    ])
      expect(settings.toLowerCase(), word).not.toContain(word);
    // No authorization preference at all.
    for (const key of PROJECT_TEMPLATE_AUTHORIZATION_KEYS)
      expect(content.preferences, key).not.toHaveProperty(key);
  });

  test("a project created from it passes doctor steps 4 and 6 and keeps the authorization defaults", async () => {
    expect(await ok(["project-template", "list"])).toContain(
      "general  通用  内置  第 1 版  启用  0 个",
    );
    const text = await ok([
      "project",
      "create",
      "gamma",
      "--code",
      "GAM",
      "--template",
      "general",
    ]);
    expect(text).toContain("已按项目模板 general 第 1 版设置项目 gamma");
    const items = await doctor("gamma");
    for (const step of ["4", "6"])
      expect(
        items.find((item) => item.step === step),
        JSON.stringify(items.find((item) => item.step === step)),
      ).toMatchObject({ status: "ok" });
    const gamma = snapshot("gamma");
    // Roles are the default pack, nothing added on top.
    expect(definitions(gamma.roles)).toEqual(
      builtinProjectTemplateContent()
        .roles.map((role) =>
          role.source === "default_pack"
            ? defaultRoleDefinition(
                role.role_id as keyof typeof DEFAULT_ROLE_KINDS,
                {
                  harness: role.harness,
                  launch_profile_ref: role.launch_profile_ref,
                },
              )
            : role.definition,
        )
        .map((role) => ({ ...role, core_prompt: "" }))
        .sort((a, b) => a.role_id.localeCompare(b.role_id)),
    );
    expect(gamma.roles.some((r) => r.default_overlay)).toBe(false);
    expect(templatePreferences(gamma.preferences)).toEqual(
      builtinProjectTemplateContent().preferences,
    );
    for (const key of PROJECT_TEMPLATE_AUTHORIZATION_KEYS)
      expect(gamma.preferences[key] ?? null, key).toBeNull();
    expect(await ok(["project-template", "list"])).toContain(
      "general  通用  内置  第 1 版  启用  1 个",
    );
  });

  test("it cannot be edited or switched off, only copied", async () => {
    const file = join(dataDir, "general.yaml");
    writeFileSync(file, stringifyYaml(builtinProjectTemplateContent()));
    expect(
      await run(["project-template", "update", "general", "--file", file]),
    ).toBe(2);
    expect(err.join("\n")).toContain("内置模板不能修改");
    expect(await run(["project-template", "deactivate", "general"])).toBe(2);
    expect(await run(["project-template", "create", "general"])).toBe(2);
    expect(err.join("\n")).toContain("已存在");
  });
});

/** A project set up the way sensen-godot is: own roles, paths and gates. */
async function sensenLike(): Promise<void> {
  const repo = join(dataDir, "repos", "sensen-godot");
  gitRepo(repo, {
    "README.md": "game\n",
    ".github/workflows/cardigan-check.yml": stringifyYaml({
      name: "Cardigan check",
      jobs: {
        check: {
          steps: [
            { name: "Checkout candidate", uses: "actions/checkout@v4" },
            { name: "install", run: "./tools/setup-godot.sh" },
            { name: "build", run: "godot --headless --export-release" },
            { name: "test", run: "godot --headless -s tests/run.gd" },
            { name: "lint", run: "gdlint ." },
            { name: "deps", run: "true" },
            { name: "e2e", run: "./tools/e2e.sh" },
          ],
        },
      },
    }),
  });
  for (const argv of [
    ["project", "create", "sensen-godot", "--code", "SEN", "--name", "森森"],
    [
      "project",
      "set-repo",
      "--path",
      repo,
      "--base-branch",
      "main",
      "--project",
      "sensen-godot",
    ],
    [
      "role",
      "copy",
      "pm",
      "pm",
      "--from-default",
      "--harness",
      "claude-code",
      "--launch-profile",
      "claude-opus",
      "--project",
      "sensen-godot",
    ],
    [
      "role",
      "copy",
      "host_ops",
      "host_ops",
      "--from-default",
      "--harness",
      "claude-code",
      "--launch-profile",
      "claude-opus",
      "--project",
      "sensen-godot",
    ],
    [
      "role",
      "add",
      "sensen-godot",
      "coder",
      "--allowed-tools",
      "submit_delivery,post_comment",
    ],
    [
      "role",
      "add",
      "sensen-godot",
      "reviewer",
      "--allowed-tools",
      "submit_review",
    ],
    [
      "role",
      "add",
      "sensen-godot",
      "tester",
      "--allowed-tools",
      "submit_review",
    ],
    ["role", "deactivate", "tester", "--project", "sensen-godot"],
  ])
    await ok(argv);
  const card = join(dataDir, "game-dev.yaml");
  writeFileSync(
    card,
    stringifyYaml({
      ...developmentCardTemplate,
      id: "game-dev",
      title: "游戏开发",
      builtin: undefined,
      version: undefined,
      status: undefined,
    }),
  );
  await ok(["template", "add", "--file", card, "--project", "sensen-godot"]);
  for (const [name, ...value] of [
    [
      "system-merge-shadow-policy",
      '{"role_rule_paths":["docs/roles/**"],"release_paths":["export_presets.cfg"]}',
    ],
    ["flow-version", "5"],
    ["high-risk-paths", '["project.godot","addons/**"]'],
    ["auto-security-paths", '[".github/**","export_presets.cfg"]'],
    ["review-max-rounds", "7"],
    ["human-card-templates", "game-dev", "on"],
    ["human-card-templates", "dev", "on"],
    ["auto-merge", "on"],
    ["decision-delegation", "spending", "on"],
    ["pm-merge-confirmation", "off"],
  ])
    await ok([
      "preference",
      "set",
      name as string,
      ...value,
      "--project",
      "sensen-godot",
    ]);
  // Every other preference written directly with a non-default value.
  const store = Store.open({ dataDir });
  try {
    store.uow.run((tx) => {
      const current = projectPreferences(loadCommandState(tx, "sensen-godot"));
      tx.project_preferences.put("sensen-godot", {
        ...current,
        machine_preference: ["mac-mini", "local"],
        cross_card_read: false,
        shared_files_access: { "*": "read" },
        system_merge_shadow: true,
        system_auto_assign_verifiers: true,
        system_reminders: true,
        system_reminder_policy: {
          min_minutes: 10,
          max_minutes: 120,
          min_count: 1,
          max_count: 5,
          unassigned_ready_after_minutes: 30,
          pre_merge_check_pending_after_minutes: null,
          repeat: true,
          repeat_interval_minutes: 60,
          max_reminders: 3,
        },
        merge_confirm_stall_after_minutes: 90,
        merge_confirm_snooze_default_minutes: 120,
        merge_confirm_snooze_max_minutes: 600,
        independent_review_max_rounds: 4,
        role_rule_paths: ["docs/roles/**"],
        tick_profile: true,
        context_handoff_remaining_pct: 30,
        context_restart_remaining_pct: 10,
        auto_merge_after_minutes: 30,
        auto_merge_paused: true,
        pm_confirm_role_rule_implementations: false,
        pm_confirm_human_decided_merges: false,
        enable_reviewer_browser: true,
        independent_review_limit_delegation: true,
        independent_review_limit_delegation_max: 3,
        system_review_limit_raise: true,
        system_review_limit_max_raises: 2,
        pm_owner_messages: true,
      });
    });
  } finally {
    store.close();
  }
}

describe("saving a project as a template", () => {
  test("a project created from sensen-godot's template has its roles and non-authorization preferences, never its authorizations", async () => {
    await sensenLike();
    const text = await ok([
      "project-template",
      "create",
      "sensen",
      "--from-project",
      "sensen-godot",
    ]);
    expect(text).toContain(
      "已建项目模板 sensen（森森），第 1 版：从项目 sensen-godot 另存",
    );
    expect(text).not.toContain("沿用通用命令");
    const shown = await ok(["project-template", "show", "sensen"]);
    expect(shown).toContain("高危路径：project.godot、addons/**");
    expect(shown).toContain("  build: godot --headless --export-release");
    expect(shown).toContain(
      "卡片模板：自定义 game-dev；人可开 story、game-dev、dev",
    );
    expect(shown).not.toMatch(/auto_merge|decision_delegation/);

    await ok([
      "project",
      "create",
      "delta",
      "--code",
      "DEL",
      "--template",
      "sensen",
    ]);
    const source = snapshot("sensen-godot");
    const delta = snapshot("delta");
    expect(definitions(delta.roles)).toEqual(definitions(source.roles));
    expect(delta.roles.map((r) => r.role_id)).not.toContain("tester");
    expect(templatePreferences(delta.preferences)).toEqual(
      templatePreferences(source.preferences),
    );
    // The source sets every template preference, so all of them carried over.
    expect(Object.keys(templatePreferences(delta.preferences)).sort()).toEqual(
      [...PROJECT_TEMPLATE_PREFERENCE_KEYS].sort(),
    );
    expect(delta.preferences.human_card_templates).toEqual(
      source.preferences.human_card_templates,
    );
    // Every authorization the source set stayed behind.
    for (const key of PROJECT_TEMPLATE_AUTHORIZATION_KEYS) {
      expect(source.preferences[key] ?? null, key).not.toBeNull();
      expect(delta.preferences[key] ?? null, key).toBeNull();
    }
    const custom = latestCardTemplate(delta.cardTemplates, "game-dev");
    expect(custom).toMatchObject({ title: "游戏开发", status: "active" });
    // The source is only read.
    expect(snapshot("sensen-godot")).toEqual(source);
  });

  test("an authorization preference never enters a template file", async () => {
    await ok([
      "project-template",
      "create",
      "mine",
      "--from-template",
      "general",
    ]);
    const file = join(dataDir, "mine.yaml");
    await ok(["project-template", "show", "mine", "--yaml"]);
    const content = parseYaml(out.join("\n"));
    for (const [key, value] of [
      ["auto_merge", "on"],
      ["decision_delegation", { spending: true }],
      ["pm_merge_confirmation", false],
    ] as const) {
      writeFileSync(
        file,
        stringifyYaml({
          ...content,
          preferences: { ...content.preferences, [key]: value },
        }),
      );
      expect(
        await run(["project-template", "update", "mine", "--file", file]),
      ).toBe(2);
      expect(err.join("\n")).toContain(`授权类偏好不进项目模板：${key}`);
    }
    writeFileSync(file, stringifyYaml({ ...content, owner: "x" }));
    expect(
      await run(["project-template", "update", "mine", "--file", file]),
    ).toBe(2);
    expect(err.join("\n")).toContain("项目模板不认识这些字段：owner");
    expect(await ok(["project-template", "show", "mine"])).toContain(
      "第 1 版，启用",
    );
  });
});

describe("versions", () => {
  test("every edit is a new version; projects keep the version they were created from", async () => {
    await ok([
      "project-template",
      "create",
      "web",
      "--from-template",
      "general",
      "--name",
      "网站",
    ]);
    await ok([
      "project",
      "create",
      "one",
      "--code",
      "ONE",
      "--template",
      "web",
    ]);
    const before = snapshot("one");
    expect(before.preferences.review_max_rounds).toBe(5);

    await ok(["project-template", "show", "web", "--yaml"]);
    const content = parseYaml(out.join("\n"));
    const file = join(dataDir, "web.yaml");
    writeFileSync(
      file,
      stringifyYaml({
        ...content,
        roles: content.roles.filter(
          (role: { role_id: string }) => role.role_id !== "designer",
        ),
        preferences: {
          ...content.preferences,
          review_max_rounds: 8,
          high_risk_paths: ["src/payments/**"],
        },
      }),
    );
    expect(
      await ok(["project-template", "update", "web", "--file", file]),
    ).toContain("项目模板 web 已保存为第 2 版");
    // The same content again is no edit.
    expect(
      await run(["project-template", "update", "web", "--file", file]),
    ).toBe(2);
    expect(err.join("\n")).toContain("内容没有变化");

    // The project created from version 1 is unchanged.
    expect(snapshot("one")).toEqual(before);
    await ok([
      "project",
      "create",
      "two",
      "--code",
      "TWO",
      "--template",
      "web",
    ]);
    const two = snapshot("two");
    expect(two.preferences).toMatchObject({
      review_max_rounds: 8,
      high_risk_paths: ["src/payments/**"],
    });
    expect(two.roles.map((r) => r.role_id)).not.toContain("designer");
    expect(before.roles.map((r) => r.role_id)).toContain("designer");

    const store = Store.open({ dataDir });
    try {
      const detail = projectTemplateDetail(store, "web");
      expect(detail?.versions.map((v) => v.version)).toEqual([1, 2]);
      expect(detail?.versions[0]?.origin).toEqual({
        kind: "template",
        template_id: BUILTIN_PROJECT_TEMPLATE_ID,
        version: 1,
      });
      expect(detail?.versions[0]?.content.preferences.review_max_rounds).toBe(
        5,
      );
      expect(detail?.projects).toEqual(["one", "two"]);
    } finally {
      store.close();
    }
    const history = await ok([
      "project-template",
      "show",
      "web",
      "--version",
      "1",
    ]);
    expect(history).toContain("第 1 版（当前第 2 版）");
    expect(history).toContain("复制自项目模板 general 第 1 版");
    expect(history).toContain("  第 2 版");
    expect(await ok(["project-template", "list"])).toContain(
      "web  网站  自建  第 2 版  启用  2 个",
    );
  });

  test("a deactivated template is not used for new projects until it is activated again", async () => {
    await ok(["project-template", "create", "blank"]);
    expect(await ok(["project-template", "show", "blank"])).toContain(
      "角色 0 个：无",
    );
    await ok(["project-template", "deactivate", "blank"]);
    expect(await ok(["project-template", "list"])).toContain(
      "blank  blank  自建  第 1 版  停用  0 个",
    );
    expect(
      await run([
        "project",
        "create",
        "three",
        "--code",
        "THR",
        "--template",
        "blank",
      ]),
    ).toBe(2);
    expect(err.join("\n")).toContain("项目模板 blank 已停用");
    expect(err.join("\n")).toContain(
      "cardigan project-template apply blank --project three",
    );
    await ok(["project-template", "activate", "blank"]);
    expect(
      await ok(["project-template", "apply", "blank", "--project", "three"]),
    ).toContain("已按项目模板 blank 第 1 版设置项目 three");
  });

  test("a role whose launch profile is not on this host applies nothing", async () => {
    io = {
      ...io,
      env: {
        ...io.env,
        CARDIGAN_CONFIG_DIR: roleConfig(join(dataDir, "other"), "claude-opus"),
      },
    };
    expect(
      await run([
        "project",
        "create",
        "four",
        "--code",
        "FOU",
        "--template",
        "general",
      ]),
    ).toBe(2);
    expect(err.join("\n")).toContain("coder→codex-astra");
    const four = snapshot("four");
    expect(four.roles).toEqual([]);
    expect(four.preferences.flow_version).toBeUndefined();
  });
});

test("project template commands are refused in Token mode", async () => {
  io = { ...io, env: { ...io.env, CARDIGAN_TOKEN: "token" } };
  expect(await run(["project-template", "list"])).toBe(2);
  expect(err.join("\n")).toContain("仅限人类操作");
});
