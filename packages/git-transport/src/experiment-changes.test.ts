import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { centralFixture, git } from "../test-support/git.js";

/** C-1111: the files an experiment changed, with binary files flagged. */
let f: Awaited<ReturnType<typeof centralFixture>>;
beforeEach(async () => {
  f = await centralFixture();
});
afterEach(() => f.close());

test("experimentChanges lists added, modified and deleted files and flags binary ones", async () => {
  await mkdir(join(f.source, "assets"), { recursive: true });
  await writeFile(join(f.source, "file"), "changed\n");
  await writeFile(
    join(f.source, "assets", "jungle bgm.res"),
    Buffer.from([0, 1, 2, 0, 255, 0]),
  );
  await writeFile(join(f.source, "notes.md"), "x\n");
  await git(f.source, "add", "-A");
  await git(f.source, "commit", "-m", "experiment");
  const first = await git(f.source, "rev-parse", "HEAD");
  await rm(join(f.source, "notes.md"));
  await writeFile(
    join(f.source, "assets", "jungle bgm.res"),
    Buffer.from([0, 9, 9, 0]),
  );
  await git(f.source, "add", "-A");
  await git(f.source, "commit", "-m", "second");
  const second = await git(f.source, "rev-parse", "HEAD");
  const repo = await f.central.ensureCentral(f.project);
  expect(await f.transport.experimentChanges(repo, f.initial, first)).toEqual([
    { path: "assets/jungle bgm.res", status: "A", binary: true },
    { path: "file", status: "M", binary: false },
    { path: "notes.md", status: "A", binary: false },
  ]);
  expect(await f.transport.experimentChanges(repo, first, second)).toEqual([
    { path: "assets/jungle bgm.res", status: "M", binary: true },
    { path: "notes.md", status: "D", binary: false },
  ]);
  expect(await f.transport.experimentChanges(repo, second, second)).toEqual([]);
  await expect(
    f.transport.experimentChanges(repo, "main", second),
  ).rejects.toThrow(/full commit ids/);
});
