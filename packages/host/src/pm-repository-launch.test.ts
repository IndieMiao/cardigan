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

/**
 * C-892 through the host launch: a PM session without a worktree gets the
 * base clone and baseline ref of its project on this machine; it gets
 * nothing when the clone is missing, and other roles never get them.
 */
test("C-892 host launch hands a PM without a worktree the read-only base clone", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "cg-pm-repository-launch-"));
  const configDir = join(dataDir, "config");
  await mkdir(configDir, { mode: 0o700 });
  const store = Store.open({ dataDir });
  const project = "pm-repo";
  const clock = { now: () => "2026-12-06T00:00:00.000Z" };
  const actor = {
    kind: "human" as const,
    project_id: project,
    member_id: "M-1",
    project_role: "owner" as const,
    via: "cli" as const,
  };
  const roleFor = (role_id: "pm" | "coder"): Role => ({
    role_id,
    version: 1,
    display_name: role_id,
    kind: role_id === "pm" ? "standing" : "produce",
    harness: "claude-code",
    core_prompt: corePromptFor(role_id),
    launch_profile_ref: "fixture",
    allowed_tools: ["whoami", "get_updates", "finish_run"],
    capabilities: [],
    abilities: [],
    worktree: "none",
    required_machine_tags: [],
  });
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
  const gitDir = join(dataDir, "agent", "repos", project, ".git");
  try {
    store.createProject({ id: project, name: "PM repo", code: "PMR" });
    store.uow.run((tx) => {
      writeRole(tx, project, roleFor("pm"), { mode: "add" });
      writeRole(tx, project, roleFor("coder"), { mode: "add" });
      tx.cards.put(project, { ...card, project_id: project });
    });
    const launch = async (n: number, role_id: "pm" | "coder") => {
      const owner = {
        ...assignmentFixture(n),
        role_id,
        runtime_state: "not_provisioned" as const,
        session_ref: null,
      };
      store.uow.run((tx) => {
        tx.work_items.put(project, {
          ...item,
          id: owner.work_item_id,
          role_id,
          assignment_id: owner.id,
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
      return readFile(join(launched.run_dir, "launch.sh"), "utf8");
    };

    const missing = await launch(1, "pm");
    expect(missing).not.toContain("CARDIGAN_REPO_GIT_DIR");
    expect(missing).not.toContain("CARDIGAN_REPO_REF");

    await mkdir(join(gitDir, "refs", "remotes", "origin"), {
      recursive: true,
    });
    await writeFile(
      join(gitDir, "refs", "remotes", "origin", card.base_branch ?? "main"),
      `${"a".repeat(40)}\n`,
    );
    const pm = await launch(2, "pm");
    expect(pm).toContain(`export CARDIGAN_REPO_GIT_DIR='${gitDir}'`);
    expect(pm).toContain(
      `export CARDIGAN_REPO_REF='refs/remotes/origin/${card.base_branch}'`,
    );

    const coder = await launch(3, "coder");
    expect(coder).not.toContain("CARDIGAN_REPO_GIT_DIR");
    expect(coder).not.toContain("CARDIGAN_REPO_REF");
  } finally {
    store.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});
