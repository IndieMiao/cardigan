import { readFileSync } from "node:fs";
import { relative } from "node:path";
import { BaseSequencer, type TestSpecification } from "vitest/node";

/**
 * C-916: split the full Vitest run into shards balanced by historical file
 * durations. The partition depends only on the resolved file list, the
 * committed duration table and the fixed constants below, never on the
 * machine, so every shard computes the same partition and their union is the
 * full run.
 */
export interface ShardItem {
  /** Repository-relative path with forward slashes. */
  readonly file: string;
  /** Vitest project name. */
  readonly project: string;
}

/**
 * Files of this project share one shard: they run one at a time (process
 * contracts) and must not compete with each other across a split.
 */
export const SERIAL_PROJECT = "process-contract";
/**
 * Fixed parallelism per project used only to weigh a file's share of a
 * shard's wall clock (GitHub's standard Linux runner has 4 vCPUs; web runs
 * with 2 workers; process contracts run one file at a time). Not read from
 * the runner, so all shards agree.
 */
export const PROJECT_PARALLELISM: Readonly<Record<string, number>> = {
  node: 4,
  web: 2,
  [SERIAL_PROJECT]: 1,
};
/** Weight of a file when no duration is known for it or its project. */
export const FALLBACK_DURATION_MS = 1000;

export type Durations = Readonly<Record<string, number>>;

const key = (item: ShardItem) => `${item.project}\0${item.file}`;

function median(values: readonly number[]): number | undefined {
  if (!values.length) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[middle]
    : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

/**
 * Partition `items` into `count` shards. Each item lands in exactly one
 * shard; all items of {@link SERIAL_PROJECT} land in the same shard. Larger
 * costs are placed first on the currently lightest shard (ties: lower path,
 * lower shard index).
 */
export function partitionTestFiles(
  items: readonly ShardItem[],
  count: number,
  durations: Durations,
): ShardItem[][] {
  if (!Number.isSafeInteger(count) || count < 1)
    throw new Error("shard count must be a positive integer");
  const unique = new Map(items.map((item) => [key(item), item]));
  if (unique.size !== items.length)
    throw new Error("duplicate test file in shard input");
  const known = (project: string) =>
    [...unique.values()].flatMap((item) => {
      const ms = durations[item.file];
      return item.project === project && ms !== undefined ? [ms] : [];
    });
  const fallback = new Map<string, number>();
  const all = Object.values(durations);
  const duration = (item: ShardItem) => {
    const ms = durations[item.file];
    if (ms !== undefined) return ms;
    let guess = fallback.get(item.project);
    if (guess === undefined) {
      guess =
        median(known(item.project)) ?? median(all) ?? FALLBACK_DURATION_MS;
      fallback.set(item.project, guess);
    }
    return guess;
  };
  const cost = (item: ShardItem) =>
    duration(item) / (PROJECT_PARALLELISM[item.project] ?? 1);
  type Unit = { items: ShardItem[]; cost: number; order: string };
  const serial = [...unique.values()].filter(
    (item) => item.project === SERIAL_PROJECT,
  );
  const units: Unit[] = [...unique.values()]
    .filter((item) => item.project !== SERIAL_PROJECT)
    .map((item) => ({ items: [item], cost: cost(item), order: key(item) }));
  if (serial.length)
    units.push({
      items: serial,
      cost: serial.reduce((sum, item) => sum + cost(item), 0),
      order: key(serial[0] as ShardItem),
    });
  units.sort((a, b) =>
    b.cost !== a.cost ? b.cost - a.cost : a.order < b.order ? -1 : 1,
  );
  const shards = Array.from({ length: count }, () => ({
    load: 0,
    items: [] as ShardItem[],
  }));
  for (const unit of units) {
    let target = shards[0] as (typeof shards)[number];
    for (const shard of shards) if (shard.load < target.load) target = shard;
    target.load += unit.cost;
    target.items.push(...unit.items);
  }
  return shards.map((shard) =>
    shard.items.sort((a, b) => (key(a) < key(b) ? -1 : 1)),
  );
}

/** Read `test-support/test-durations.json`: `{ files: { path: ms } }`. */
export function readDurations(url: URL): Durations {
  return parseDurations(JSON.parse(readFileSync(url, "utf8")));
}
export function parseDurations(parsed: unknown): Durations {
  const files =
    typeof parsed === "object" && parsed !== null && "files" in parsed
      ? (parsed as { files: unknown }).files
      : undefined;
  if (typeof files !== "object" || files === null || Array.isArray(files))
    throw new Error("test-durations.json needs a files object");
  const out: Record<string, number> = {};
  for (const [file, ms] of Object.entries(files)) {
    if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0)
      throw new Error(`invalid duration for ${file}`);
    out[file] = ms;
  }
  return out;
}

const durations = readDurations(
  new URL("./test-durations.json", import.meta.url),
);

/** Vitest sequencer: `--shard=i/n` uses the duration partition. */
export default class DurationShardSequencer extends BaseSequencer {
  override async shard(files: TestSpecification[]) {
    const shard = this.ctx.config.shard;
    if (!shard) return files;
    const item = (spec: TestSpecification): ShardItem => ({
      file: relative(this.ctx.config.root, spec.moduleId).replaceAll("\\", "/"),
      project: spec.project.name,
    });
    // One entry per project and file; a file listed twice stays together.
    const items = [
      ...new Map(files.map((spec) => [key(item(spec)), item(spec)])).values(),
    ];
    const mine = new Set(
      (
        partitionTestFiles(items, shard.count, durations)[shard.index - 1] ?? []
      ).map(key),
    );
    return files.filter((spec) => mine.has(key(item(spec))));
  }
}
