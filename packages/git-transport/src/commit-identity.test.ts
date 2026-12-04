import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { LocalGitTransport } from "./index.js";

// C-888: an Agent's `git config user.*` in a worktree lands in the shared
// clone's config; preparation removes the identity keys and reports them.

const git = (...args: string[]) =>
  execFileSync("git", args, {
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
    },
  }).trimEnd();

test("identity keys leave the shared config; other keys and worktree configs stay", async () => {
  const root = mkdtempSync(join(tmpdir(), "cardigan-identity-"));
  try {
    const repo = join(root, "repo"),
      work = join(root, "work");
    git("init", "-qb", "main", repo);
    git("-C", repo, "config", "user.name", "后裔·森");
    git("-C", repo, "config", "user.email", "A-806@cardigan.invalid");
    git("-C", repo, "config", "--add", "user.email", "second\nline");
    git("-C", repo, "config", "Author.Name", "刘邦·森");
    git("-C", repo, "config", "committer.email", "A-982@cardigan.invalid");
    git("-C", repo, "config", "user.signingkey", "KEEP");
    git("-C", repo, "config", "fixture.name", "keep");
    git("-C", repo, "commit", "-q", "--allow-empty", "-m", "initial");
    git("-C", repo, "worktree", "add", "-qb", "agent/x", work);
    const transport = new LocalGitTransport();
    expect(await transport.clearCommitIdentity(repo)).toEqual([
      { key: "user.name", value: "后裔·森" },
      { key: "user.email", value: "A-806@cardigan.invalid" },
      { key: "user.email", value: "second\nline" },
      { key: "author.name", value: "刘邦·森" },
      { key: "committer.email", value: "A-982@cardigan.invalid" },
    ]);
    const left = git("-C", repo, "config", "--local", "--list");
    expect(left).not.toMatch(/^(?:user|author|committer)\.(?:name|email)=/mu);
    expect(left).toContain("user.signingkey=KEEP");
    expect(left).toContain("fixture.name=keep");
    expect(
      spawnSync("git", ["-C", work, "config", "--get", "user.name"], {
        env: {
          ...process.env,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
        },
      }).status,
    ).toBe(1);
    // Nothing left: nothing reported, nothing changed.
    expect(await transport.clearCommitIdentity(repo)).toEqual([]);
    expect(git("-C", repo, "config", "--local", "--list")).toBe(left);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
