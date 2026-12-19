import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import {
  acquireProjectNewLock,
  projectNewLockPath,
  readProjectNewLock,
} from "./project-new.js";

/**
 * C-1049: one `cardigan project new` per project. A second run finds the
 * lock held by a live process and is told who holds it; a lock left by a
 * process that is gone is taken over; releasing drops only one's own lock.
 */
let dataDir: string;
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "cardigan-project-new-lock-"));
});
afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

const at = () => new Date("2026-12-19T10:00:00.000Z");
const alive = (pids: number[]) => (pid: number) => pids.includes(pid);

test("a held lock refuses a second run and names its holder", async () => {
  const first = await acquireProjectNewLock(dataDir, "demo", {
    pid: 100,
    now: at,
    alive: alive([100]),
  });
  expect(first.ok).toBe(true);
  const second = await acquireProjectNewLock(dataDir, "demo", {
    pid: 200,
    alive: alive([100, 200]),
  });
  expect(second).toEqual({
    ok: false,
    holder: { pid: 100, since: "2026-12-19T10:00:00.000Z" },
    file: join(dataDir, projectNewLockPath("demo")),
  });
  expect(await readProjectNewLock(dataDir, "demo", alive([100]))).toEqual({
    pid: 100,
    since: "2026-12-19T10:00:00.000Z",
  });
  // Another project is not affected.
  expect(
    (await acquireProjectNewLock(dataDir, "shop", { alive: alive([]) })).ok,
  ).toBe(true);

  if (first.ok) await first.release();
  expect(await readProjectNewLock(dataDir, "demo", alive([100]))).toBe(
    undefined,
  );
  const third = await acquireProjectNewLock(dataDir, "demo", {
    pid: 200,
    alive: alive([200]),
  });
  expect(third.ok).toBe(true);
  // Only the lock file itself and the other project's are left: no temp files.
  expect(readdirSync(join(dataDir, "project-new")).sort()).toEqual([
    "demo.lock",
    "shop.lock",
  ]);
});

test("a lock whose process is gone, or that is unreadable, is taken over", async () => {
  const gone = await acquireProjectNewLock(dataDir, "demo", {
    pid: 100,
    alive: alive([]),
  });
  expect(gone.ok).toBe(true);
  // The process died without releasing: the next run takes it over.
  const next = await acquireProjectNewLock(dataDir, "demo", {
    pid: 200,
    alive: alive([200]),
  });
  expect(next.ok).toBe(true);
  expect(await readProjectNewLock(dataDir, "demo", alive([200]))).toMatchObject(
    { pid: 200 },
  );
  // The stale holder's release leaves the new holder's lock alone.
  if (gone.ok) await gone.release();
  expect(await readProjectNewLock(dataDir, "demo", alive([200]))).toMatchObject(
    { pid: 200 },
  );

  writeFileSync(join(dataDir, projectNewLockPath("shop")), "not json");
  expect(await readProjectNewLock(dataDir, "shop")).toBeUndefined();
  expect(
    (await acquireProjectNewLock(dataDir, "shop", { alive: alive([]) })).ok,
  ).toBe(true);
  expect(readdirSync(join(dataDir, "project-new")).sort()).toEqual([
    "demo.lock",
    "shop.lock",
  ]);
});

test("the default liveness check sees this process", async () => {
  const mine = await acquireProjectNewLock(dataDir, "demo");
  expect(mine.ok).toBe(true);
  const again = await acquireProjectNewLock(dataDir, "demo");
  expect(again).toMatchObject({ ok: false, holder: { pid: process.pid } });
  if (mine.ok) await mine.release();
  expect(await readProjectNewLock(dataDir, "demo")).toBeUndefined();
});
