import { existsSync, readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import DurationShardSequencer, {
  FALLBACK_DURATION_MS,
  parseDurations,
  partitionTestFiles,
  readDurations,
  SERIAL_PROJECT,
  type ShardItem,
} from "../../../test-support/test-shards.js";

// C-916: the duration partition behind `vitest run --shard=i/2`.
const root = new URL("../../../", import.meta.url);
const key = (item: ShardItem) => `${item.project} ${item.file}`;
const items = (count: number, project = "node"): ShardItem[] =>
  Array.from({ length: count }, (_, index) => ({
    file: `${project}/f${String(index).padStart(3, "0")}.test.ts`,
    project,
  }));
const serial = items(6, SERIAL_PROJECT);
const all = [...items(120), ...items(40, "web"), ...serial];
const durations = Object.fromEntries(
  all.map((item, index) => [item.file, ((index * 7919) % 5000) + 10]),
);

describe("partitionTestFiles", () => {
  test.each([1, 2, 3])("%i shards cover every file exactly once", (count) => {
    const shards = partitionTestFiles(all, count, durations);
    expect(shards).toHaveLength(count);
    const listed = shards.flat().map(key);
    expect(new Set(listed).size).toBe(listed.length);
    expect(listed.sort()).toEqual(all.map(key).sort());
  });

  test("process contracts stay together in one shard", () => {
    const shards = partitionTestFiles(all, 2, durations);
    const owners = shards.filter((shard) =>
      shard.some((item) => item.project === SERIAL_PROJECT),
    );
    expect(owners).toHaveLength(1);
    expect(
      owners[0]?.filter((item) => item.project === SERIAL_PROJECT),
    ).toHaveLength(serial.length);
  });

  test("does not depend on input order", () => {
    const shards = partitionTestFiles(all, 2, durations);
    expect(partitionTestFiles([...all].reverse(), 2, durations)).toEqual(
      shards,
    );
  });

  test("balances weighted durations and fills unknown files with the project median", () => {
    const heavy: ShardItem[] = [
      { file: "a.test.ts", project: "node" },
      { file: "b.test.ts", project: "node" },
      { file: "c.test.ts", project: "node" },
      { file: "d.test.ts", project: "node" },
      { file: "unknown.test.ts", project: "node" },
    ];
    const known = {
      "a.test.ts": 8000,
      "b.test.ts": 5000,
      "c.test.ts": 4000,
      "d.test.ts": 3000,
    };
    // The unknown file counts as the median 4500; largest first onto the
    // lighter shard: 8000 | 5000, 4500 | +4000 | +3000.
    expect(
      partitionTestFiles(heavy, 2, known).map((shard) =>
        shard.map((item) => item.file),
      ),
    ).toEqual([
      ["a.test.ts", "c.test.ts"],
      ["b.test.ts", "d.test.ts", "unknown.test.ts"],
    ]);
    // Web runs with half the parallelism of node, so it weighs double.
    expect(
      partitionTestFiles(
        [
          { file: "n1.test.ts", project: "node" },
          { file: "n2.test.ts", project: "node" },
          { file: "w.test.tsx", project: "web" },
        ],
        2,
        { "n1.test.ts": 4000, "n2.test.ts": 4000, "w.test.tsx": 4000 },
      ).map((shard) => shard.map((item) => item.file)),
    ).toEqual([["w.test.tsx"], ["n1.test.ts", "n2.test.ts"]]);
    expect(
      partitionTestFiles([{ file: "x.test.ts", project: "node" }], 1, {}),
    ).toEqual([[{ file: "x.test.ts", project: "node" }]]);
    expect(FALLBACK_DURATION_MS).toBeGreaterThan(0);
  });

  test("rejects invalid counts and duplicate files", () => {
    for (const count of [0, -1, 1.5, Number.NaN])
      expect(() => partitionTestFiles(all, count, durations)).toThrow();
    expect(() =>
      partitionTestFiles([...serial, serial[0] as ShardItem], 2, durations),
    ).toThrow("duplicate");
    // An empty shard is still a shard.
    expect(partitionTestFiles([], 2, durations)).toEqual([[], []]);
  });
});

describe("DurationShardSequencer", () => {
  const specs = all.map((item) => ({
    moduleId: `/repo/${item.file}`,
    project: { name: item.project },
  }));
  const sequencer = (shard?: { index: number; count: number }) =>
    new DurationShardSequencer({
      config: { root: "/repo", shard },
      cache: { getTestSpecificationResult: () => undefined },
    } as never);

  test("each shard keeps its part; together they are the full run", async () => {
    const first = await sequencer({ index: 1, count: 2 }).shard(specs as never);
    const second = await sequencer({ index: 2, count: 2 }).shard(
      specs as never,
    );
    expect(first.length + second.length).toBe(specs.length);
    expect(new Set([...first, ...second]).size).toBe(specs.length);
    expect(first.length).toBeGreaterThan(0);
    expect(second.length).toBeGreaterThan(0);
    // Without --shard nothing is dropped.
    expect(await sequencer().shard(specs as never)).toEqual(specs);
  });

  test("the same file listed twice in one project stays in one shard", async () => {
    const twice = [...specs, specs[0]];
    const parts = await Promise.all(
      [1, 2].map((index) =>
        sequencer({ index, count: 2 }).shard(twice as never),
      ),
    );
    expect((parts[0]?.length ?? 0) + (parts[1]?.length ?? 0)).toBe(
      twice.length,
    );
    expect(
      parts.filter((part) => part.filter((spec) => spec === specs[0]).length)
        .length,
    ).toBe(1);
  });
});

test("the committed duration table names existing test files only", () => {
  const table = readDurations(
    new URL("test-support/test-durations.json", root),
  );
  const files = Object.keys(table);
  expect(files.length).toBeGreaterThan(100);
  for (const file of files) {
    expect(file).toMatch(/^(apps|packages)\/[^/]+\/src\/.+\.test\.tsx?$/u);
    expect(existsSync(new URL(file, root))).toBe(true);
  }
  expect(
    Object.keys(
      JSON.parse(
        readFileSync(new URL("test-support/test-durations.json", root), "utf8"),
      ),
    ),
  ).toEqual(["files"]);
  for (const bad of [
    null,
    [],
    {},
    { files: [] },
    { files: { "a.test.ts": -1 } },
    { files: { "a.test.ts": "1" } },
    { files: { "a.test.ts": Number.POSITIVE_INFINITY } },
  ])
    expect(() => parseDurations(bad)).toThrow();
  expect(parseDurations({ files: { "a.test.ts": 0 } })).toEqual({
    "a.test.ts": 0,
  });
});
