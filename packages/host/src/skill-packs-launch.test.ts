import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { queueRun, type Role, type Runtime } from "@cardigan/domain";
import { corePromptFor, parseLaunchConfig } from "@cardigan/roles";
import { Store, writeRole } from "@cardigan/store";
import { expect, test, vi } from "vitest";
import {
  assignment as assignmentFixture,
  fixture,
} from "../../domain/src/commands/test-fixtures.js";
import { applyCommand } from "./commands.js";
import { launchRun } from "./launch.js";
import { SKILL_PACK_REJECTED, SKILL_PACKS_FILE } from "./skill-packs.js";

const VERSION = "03c0d295b3e7ed5e0b5d51a37b34d178cd4d3a31";
const SKILL_MD =
  "---\nname: sound-effects\ndescription: Design game sound effects.\n---\nRun scripts/sfx.py.\n";
const SCRIPT = "print('sfx')\n";
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
// The sha256sum listing of SKILL.md and scripts/sfx.py, hashed.
const DIGEST = sha(
  `${sha(SKILL_MD)}  SKILL.md\n${sha(SCRIPT)}  scripts/sfx.py\n`,
);

/**
 * C-968 through the host launch: a work item that requires `audio.sfx` gets
 * the verified pack as a session-only Claude Code plugin and one line in
 * core.md; a work item without it launches exactly as before; a digest
 * mismatch launches without the pack and leaves a notice on the card.
 */
test("C-968 host launch: install for the declared capability, nothing otherwise, no install on a digest mismatch", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "cg-skill-launch-"));
  const configDir = join(dataDir, "config");
  await mkdir(configDir, { mode: 0o700 });
  const pluginDir = join(dataDir, "skill-packs", VERSION, "sound-effects");
  const skillDir = join(pluginDir, "skills", "sound-effects");
  await mkdir(join(skillDir, "scripts"), { recursive: true });
  await writeFile(join(skillDir, "SKILL.md"), SKILL_MD);
  await writeFile(join(skillDir, "scripts", "sfx.py"), SCRIPT);
  const register = (digest: string) =>
    writeFile(
      join(configDir, SKILL_PACKS_FILE),
      `skill_packs:\n  - name: sound-effects\n    capability: audio.sfx\n    source: https://github.com/owoevan-dev/sfx-skill\n    path: skills/sound-effects\n    version: ${VERSION}\n    sha256: ${digest}\n`,
      { mode: 0o600 },
    );
  await register(DIGEST);
  const store = Store.open({ dataDir });
  const project = "skill-launch";
  const clock = { now: () => "2026-12-11T00:00:00.000Z" };
  const actor = {
    kind: "human" as const,
    project_id: project,
    member_id: "M-1",
    project_role: "owner" as const,
    via: "cli" as const,
  };
  const role: Role = {
    role_id: "coder",
    version: 1,
    display_name: "Coder",
    kind: "produce",
    harness: "claude-code",
    core_prompt: corePromptFor("coder"),
    launch_profile_ref: "fixture",
    allowed_tools: ["whoami", "get_updates", "finish_run"],
    capabilities: [],
    abilities: [],
    worktree: "none",
    required_machine_tags: [],
  };
  const runtime = {
    provision: vi.fn(async () => ({
      ok: true,
      value: {
        machine_id: "local",
        runtime_machine: "local",
        terminal_ref: "fixture",
        agent_name: "fixture",
      },
    })),
    release: vi.fn(async () => ({ ok: true, value: undefined })),
  } as unknown as Runtime;
  const state = fixture();
  const card = state.cards[0];
  const item = state.work_items[0];
  if (!card || !item) throw new Error("fixture missing");
  try {
    store.createProject({ id: project, name: "Skills", code: "SKL" });
    store.uow.run((tx) => {
      writeRole(tx, project, role, { mode: "add" });
      tx.cards.put(project, { ...card, project_id: project });
    });
    const launch = async (n: number, capabilities?: string[]) => {
      const owner = {
        ...assignmentFixture(n),
        runtime_state: "not_provisioned" as const,
        session_ref: null,
      };
      store.uow.run((tx) => {
        tx.work_items.put(project, {
          ...item,
          id: owner.work_item_id,
          assignment_id: owner.id,
          ...(capabilities ? { requirements: { capabilities } } : {}),
        });
        tx.assignments.put(project, owner);
      });
      const run = applyCommand(store, {
        project,
        actor,
        clock,
        reduce: (s, who, ports) =>
          queueRun(
            s,
            who,
            {
              assignment_id: owner.id,
              model: "fixture",
              agent_cli_version: "fixture",
            },
            ports,
          ),
      });
      const launched = await launchRun(
        {
          store,
          runtime,
          dataDir,
          configDir,
          execution: { mode: "local", dataDir },
          clock,
          mcpUrl: "http://localhost/mcp",
          launch: {
            config: parseLaunchConfig({
              profiles: {
                fixture: { harness: "claude-code", model: "fixture" },
              },
            }),
            secrets: {},
          },
        },
        { project, assignment_id: owner.id, actor, run },
      );
      return {
        core: await readFile(join(launched.run_dir, "core.md"), "utf8"),
        script: await readFile(join(launched.run_dir, "launch.sh"), "utf8"),
      };
    };
    const rejected = () =>
      store.uow.read((tx) =>
        tx.events
          .listAfter(project, card.id, 0)
          .filter((e) => e.type === SKILL_PACK_REJECTED),
      );

    // 不装: no capability, or another capability.
    const plain = await launch(1);
    expect(plain.script).not.toContain("--plugin-dir");
    expect(plain.core).not.toContain("sound-effects");
    const other = await launch(2, ["godot"]);
    expect(other.core).toBe(plain.core);
    expect(other.script).not.toContain("--plugin-dir");

    // 装: the declared capability loads the verified pack as a plugin.
    const installed = await launch(3, ["audio.sfx", "godot"]);
    expect(installed.script).toContain(
      `'--settings' '${join(dataDir, "runs", project, "A-3", "cardigan-assignment.fixture.claude-settings.json")}' '--model' 'fixture' '--plugin-dir' '${pluginDir}' '--strict-mcp-config'`,
    );
    expect(installed.core).toBe(
      `${plain.core.slice(0, -1)}\n\n本次 Run 按工作项声明的能力装好了下列技能，用到时用 Skill 工具调用；不要把技能包复制进项目仓库：\n- sound-effects:sound-effects（能力 audio.sfx，版本 03c0d295b3e7）\n`,
    );
    expect(rejected()).toEqual([]);

    // 摘要不符: the launch goes on without the pack and leaves a notice.
    await register("e".repeat(64));
    const mismatch = await launch(4, ["audio.sfx"]);
    expect(mismatch.script).not.toContain("--plugin-dir");
    expect(mismatch.core).toBe(plain.core);
    expect(rejected()).toMatchObject([
      {
        card_id: card.id,
        actor: { kind: "system" },
        payload: {
          skill_pack: "sound-effects",
          capability: "audio.sfx",
          notice: expect.stringContaining("摘要不符（登记 eeeeeeeeeeee，实际 "),
        },
      },
    ]);
  } finally {
    store.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});
