import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { centralFixture, commit, git } from "../test-support/git.js";

/**
 * C-884: baseline commits touching a memory source's path since the commit
 * it cites, read in the center only.
 */
let f: Awaited<ReturnType<typeof centralFixture>>;
let repo: string;
let added: string;
let changed: string;
let head: string;
const LIMIT = 100;

async function write(path: string, text: string, message: string) {
  await mkdir(join(f.source, "docs"), { recursive: true });
  await writeFile(join(f.source, path), text);
  await git(f.source, "add", "-A");
  await git(f.source, "commit", "-m", message);
  return git(f.source, "rev-parse", "HEAD");
}

beforeEach(async () => {
  f = await centralFixture();
  added = await write("docs/style.md", "v1\n", "add style");
  changed = await write("docs/style.md", "v2\n", "change style");
  head = await commit(f.source, "unrelated");
  repo = await f.central.ensureCentral(f.project);
});
afterEach(() => f.close());

test("commits since the cited one that touch the path, newest first", async () => {
  expect(
    await f.transport.pathCommitsSince(
      repo,
      added,
      head,
      "docs/style.md",
      LIMIT,
    ),
  ).toEqual({ status: "checked", commits: [changed] });
  // Abbreviated, as memory sources write it.
  expect(
    await f.transport.pathCommitsSince(
      repo,
      added.slice(0, 8),
      head,
      "docs/style.md",
      LIMIT,
    ),
  ).toEqual({ status: "checked", commits: [changed] });
  // A directory covers its files.
  expect(
    await f.transport.pathCommitsSince(repo, added, head, "docs", LIMIT),
  ).toEqual({ status: "checked", commits: [changed] });
  // Nothing newer touches it.
  expect(
    await f.transport.pathCommitsSince(
      repo,
      changed,
      head,
      "docs/style.md",
      LIMIT,
    ),
  ).toEqual({ status: "checked", commits: [] });
  expect(
    await f.transport.pathCommitsSince(repo, added, head, "docs/style.md", 1),
  ).toEqual({ status: "checked", commits: [changed] });
});

test("a commit missing from the repository or not on the baseline cannot be compared", async () => {
  expect(
    await f.transport.pathCommitsSince(
      repo,
      "deadbeef",
      head,
      "docs/style.md",
      LIMIT,
    ),
  ).toEqual({ status: "unknown_commit" });
  expect(
    await f.transport.pathCommitsSince(
      repo,
      changed,
      added,
      "docs/style.md",
      LIMIT,
    ),
  ).toEqual({ status: "not_on_baseline" });
});

test("the path is literal and the inputs are checked", async () => {
  expect(
    await f.transport.pathCommitsSince(
      repo,
      added,
      head,
      ":(glob)docs/*",
      LIMIT,
    ),
  ).toEqual({ status: "checked", commits: [] });
  expect(
    await f.transport.pathCommitsSince(repo, added, head, "docs/*", LIMIT),
  ).toEqual({ status: "checked", commits: [] });
  for (const bad of ["../x", "/etc/passwd", "docs//style.md", ""])
    await expect(
      f.transport.pathCommitsSince(repo, added, head, bad, LIMIT),
    ).rejects.toThrow(/Invalid tree path/);
  for (const cited of ["main", "HEAD~1", "-n", "abc"])
    await expect(
      f.transport.pathCommitsSince(repo, cited, head, "docs/style.md", LIMIT),
    ).rejects.toThrow(/Invalid cited commit/);
  await expect(
    f.transport.pathCommitsSince(repo, added, "main", "docs/style.md", LIMIT),
  ).rejects.toThrow(/full commit SHA/);
});
