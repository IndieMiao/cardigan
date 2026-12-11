import { expect, test } from "vitest";
import {
  type CompileAssignmentInput,
  compileAssignmentLaunch,
  corePromptFor,
  type LaunchSkillPack,
  parseLaunchConfig,
  skillPackArgs,
  skillPacksPrompt,
  validSkillPacks,
} from "./index.js";

/**
 * C-968: verified skill packs reach the session as Claude Code plugins
 * (`--plugin-dir`, before the variadic options) and as one Core Prompt line;
 * Codex and pi get the SKILL.md path instead. No pack, no change.
 */
const RUN_DIR = "/srv/cardigan/runs/A-968";
const PACK: LaunchSkillPack = {
  name: "sound-effects",
  capability: "audio.sfx",
  version: "03c0d295b3e7ed5e0b5d51a37b34d178cd4d3a31",
  plugin_dir:
    "/srv/agent/libexec/skill-packs/03c0d295b3e7ed5e0b5d51a37b34d178cd4d3a31/sound-effects",
};
const launch = parseLaunchConfig({
  profiles: {
    claude: { harness: "claude-code", model: "opus" },
    codex: { harness: "codex", model: "gpt" },
  },
});

function compile(
  harness: "claude-code" | "codex",
  extra: Partial<CompileAssignmentInput> = {},
) {
  const profile = harness === "codex" ? "codex" : "claude";
  const compiled = compileAssignmentLaunch({
    assignment: {
      assignment_id: "A-968",
      run_id: "R-1",
      project_id: "demo",
    },
    role: {
      role_id: "coder",
      harness,
      launch_profile: profile,
      core_prompt: corePromptFor("coder"),
      allowed_tools: ["get_updates", "finish_run"],
      worktree: "write",
    },
    launch,
    mcp: { url: "http://127.0.0.1:3004/mcp" },
    run_dir: RUN_DIR,
    work_dir: "/srv/agent/worktrees/A-968",
    first_prompt: "bell",
    secrets: {},
    ...extra,
  });
  return {
    args: compiled.args,
    core:
      compiled.files.find((file) => file.path === `${RUN_DIR}/core.md`)
        ?.content ?? "",
  };
}

test("Claude Code loads each pack as a session plugin, before the variadic options", () => {
  const plain = compile("claude-code");
  const packed = compile("claude-code", { skill_packs: [PACK] });
  expect(plain.args).not.toContain("--plugin-dir");
  const at = packed.args.indexOf("--plugin-dir");
  expect(packed.args.slice(at, at + 3)).toEqual([
    "--plugin-dir",
    PACK.plugin_dir,
    "--strict-mcp-config",
  ]);
  expect(packed.args.indexOf("--allowedTools")).toBeGreaterThan(at);
  expect(packed.core).toBe(
    `${plain.core}\n\n本次 Run 按工作项声明的能力装好了下列技能，用到时用 Skill 工具调用；不要把技能包复制进项目仓库：\n- sound-effects:sound-effects（能力 audio.sfx，版本 03c0d295b3e7）\n`,
  );
  expect(compile("claude-code", { skill_packs: [] })).toEqual(plain);
});

test("harnesses without a plugin mechanism get the SKILL.md path in the Core Prompt", () => {
  const plain = compile("codex");
  const packed = compile("codex", { skill_packs: [PACK] });
  expect(packed.args).toEqual(plain.args);
  expect(packed.core).toBe(
    `${plain.core}\n\n本次 Run 按工作项声明的能力准备了下列技能包，用到时先读对应的 SKILL.md 并照做（其中的相对路径以它所在目录为准）；不要把技能包复制进项目仓库：\n- sound-effects（能力 audio.sfx，版本 03c0d295b3e7）：${PACK.plugin_dir}/skills/sound-effects/SKILL.md\n`,
  );
  expect(skillPacksPrompt([PACK], "pi")).toBe(
    skillPacksPrompt([PACK], "codex"),
  );
});

test("only well-formed, unique packs reach the arguments or the prompt", () => {
  const bad: LaunchSkillPack[] = [
    { ...PACK, name: "Bad Name" },
    { ...PACK, name: "x\n## y" },
    { ...PACK, version: "../v" },
    { ...PACK, capability: "bad cap" },
    { ...PACK, plugin_dir: "relative/dir" },
    { ...PACK, plugin_dir: "/srv/../etc" },
    { ...PACK, plugin_dir: "/srv/a\nb" },
  ];
  expect(validSkillPacks(bad)).toEqual([]);
  expect(skillPackArgs(bad)).toEqual([]);
  expect(skillPacksPrompt(bad, "claude-code")).toBe("");
  const other = { ...PACK, plugin_dir: "/srv/other" };
  expect(validSkillPacks([PACK, other])).toEqual([PACK]);
  expect(skillPackArgs([PACK, { ...PACK, name: "two" }])).toEqual([
    "--plugin-dir",
    PACK.plugin_dir,
    "--plugin-dir",
    PACK.plugin_dir,
  ]);
  expect(skillPacksPrompt([{ ...PACK, version: "v0.4.0" }], "codex")).toContain(
    "版本 v0.4.0",
  );
});
