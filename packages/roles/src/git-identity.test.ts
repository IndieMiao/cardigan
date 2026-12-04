import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, test } from "vitest";
import {
  assignmentGitIdentityEnv,
  type CompileAssignmentInput,
  compileAssignmentLaunch,
  parseLaunchConfig,
} from "./index.js";

// C-888: the system names the commit author of every Assignment session.

const input = (
  overrides: Partial<CompileAssignmentInput> = {},
): CompileAssignmentInput => ({
  assignment: { assignment_id: "A-2687", run_id: "R-1" },
  employee: {
    launch_profile_ref: null,
    identity: { name: "赵云", title: "开发工程师", bio: "" },
  },
  role: {
    role_id: "coder",
    harness: "claude-code",
    launch_profile: "fixture",
    core_prompt: "Fixture",
    allowed_tools: [],
    worktree: "write",
  },
  launch: parseLaunchConfig({
    profiles: { fixture: { harness: "claude-code" } },
  }),
  mcp: { url: "http://localhost/mcp" },
  run_dir: "/fixture/runs/A-2687",
  work_dir: "/fixture/worktrees/project/A-2687",
  repository_root: "/fixture/repos/project",
  first_prompt: "hello",
  secrets: {},
  ...overrides,
});

const expected = {
  GIT_AUTHOR_NAME: "赵云",
  GIT_AUTHOR_EMAIL: "A-2687@cardigan.invalid",
  GIT_COMMITTER_NAME: "赵云",
  GIT_COMMITTER_EMAIL: "A-2687@cardigan.invalid",
};

test("every harness gets the Assignment's author and committer, local and worker launches alike", () => {
  for (const harness of ["claude-code", "codex", "pi"] as const) {
    const launch = parseLaunchConfig({ profiles: { fixture: { harness } } });
    const role = { ...input().role, harness };
    const local = compileAssignmentLaunch(input({ launch, role }));
    expect(local.env).toMatchObject(expected);
    const script = local.files.find((f) => f.path === local.launch_script);
    expect(script?.content).toContain("export GIT_AUTHOR_NAME='赵云'");
    expect(script?.content).toContain(
      "export GIT_COMMITTER_EMAIL='A-2687@cardigan.invalid'",
    );
    // The worker helper starts the CLI with launch.json's env (worker-files.py).
    const worker = compileAssignmentLaunch(
      input({
        launch,
        role,
        worker_launch: { command: ["fixture-worker"], session_dir: "/s" },
        worker_env: { PROJECT_TOOL: "1" },
      }),
    );
    const descriptor = worker.files.find((f) => f.path.endsWith("launch.json"));
    const env = JSON.parse(descriptor?.content ?? "{}").env;
    expect(env).toMatchObject({ ...expected, PROJECT_TOOL: "1" });
    // A machine binding cannot rename the author (all GIT_* are reserved).
    expect(() =>
      compileAssignmentLaunch(
        input({
          launch,
          role,
          worker_launch: { command: ["fixture-worker"], session_dir: "/s" },
          worker_env: { GIT_AUTHOR_NAME: "后裔·森" },
        }),
      ),
    ).toThrow("Invalid worker environment");
  }
});

test("without an employee the Assignment names itself; ident-breaking characters are dropped", () => {
  const { employee: _, ...anonymous } = input();
  expect(compileAssignmentLaunch(anonymous).env).toMatchObject({
    GIT_AUTHOR_NAME: "A-2687",
    GIT_AUTHOR_EMAIL: "A-2687@cardigan.invalid",
    GIT_COMMITTER_NAME: "A-2687",
    GIT_COMMITTER_EMAIL: "A-2687@cardigan.invalid",
  });
  expect(assignmentGitIdentityEnv("A-7", "　<后裔>　")).toMatchObject({
    GIT_AUTHOR_NAME: "后裔",
    GIT_AUTHOR_EMAIL: "A-7@cardigan.invalid",
  });
  expect(assignmentGitIdentityEnv("A-7", "<>").GIT_AUTHOR_NAME).toBe("A-7");
  expect(() => assignmentGitIdentityEnv("A-7@x", "赵云")).toThrow();
});

test("a commit in a worktree names the current Assignment despite another's user.* in the shared config", () => {
  const root = mkdtempSync(join(tmpdir(), "cardigan-git-identity-"));
  try {
    const repo = join(root, "repos", "project"),
      work = join(root, "worktrees", "project", "A-2687"),
      run = join(root, "runs", "A-2687"),
      bin = join(root, "bin");
    const git = (...args: string[]) =>
      execFileSync("git", args, {
        stdio: ["ignore", "pipe", "pipe"],
        encoding: "utf8",
        env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" },
      }).trim();
    mkdirSync(dirname(repo), { recursive: true });
    git("init", "-qb", "main", repo);
    // What an earlier Agent's `git config user.*` in its worktree leaves behind.
    git("-C", repo, "config", "user.name", "后裔·森");
    git("-C", repo, "config", "user.email", "A-806@cardigan.invalid");
    git("-C", repo, "config", "author.name", "刘邦·森");
    git("-C", repo, "commit", "-q", "--allow-empty", "-m", "initial");
    git("-C", repo, "worktree", "add", "-qb", "agent/C-888/W-1", work);
    const compiled = compileAssignmentLaunch(
      input({ run_dir: run, work_dir: work, repository_root: repo }),
    );
    for (const file of compiled.files) {
      mkdirSync(dirname(file.path), { recursive: true });
      writeFileSync(file.path, file.content, { mode: file.mode });
    }
    writeFileSync(compiled.token_file, "fixture-token");
    writeFileSync(join(run, "start"), "");
    mkdirSync(bin);
    writeFileSync(
      join(bin, compiled.command),
      `#!${process.execPath}
const {execFileSync}=require('node:child_process');
execFileSync('git',['commit','-q','--allow-empty','-m','work']);
process.stdout.write(execFileSync('git',['log','-1','--format=%an|%ae|%cn|%ce'],{encoding:'utf8'}));
`,
      { mode: 0o700 },
    );
    const observed = execFileSync(compiled.launch_script, {
      cwd: work,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        // The host's own identity does not leak into the session either.
        GIT_AUTHOR_NAME: "Host",
        GIT_COMMITTER_EMAIL: "host@example.invalid",
      },
    }).trim();
    expect(observed).toBe(
      "赵云|A-2687@cardigan.invalid|赵云|A-2687@cardigan.invalid",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
