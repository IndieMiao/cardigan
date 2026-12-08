#!/usr/bin/env node
// C-916: refresh test-support/test-durations.json from Vitest output.
//
//   node test-support/test-durations.mjs < check.log
//
// Reads the default reporter's per-file lines from stdin, e.g.
//   " ✓  node  apps/server/src/git.test.ts (16 tests) 11151ms"
// and merges them into the table (a file seen again takes the new value).
// Files no longer in the repository are dropped. Only shard balance depends
// on this table; a missing or stale entry never drops a file from the run.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const table = fileURLToPath(new URL("./test-durations.json", import.meta.url));
const root = fileURLToPath(new URL("../", import.meta.url));
const line =
  /^ \S+\s+(?:node|web|process-contract)\s+(\S+\.test\.tsx?) \([^)]*\)\s+(\d+(?:\.\d+)?)(ms|s)\s*$/u;

const input = readFileSync(0, "utf8");
const previous = existsSync(table)
  ? JSON.parse(readFileSync(table, "utf8")).files
  : {};
const files = { ...previous };
let read = 0;
for (const raw of input.split(/\r?\n/u)) {
  // GitHub log lines may carry a timestamp prefix.
  const text = raw.replace(/^\d{4}-\d\d-\d\dT\S+Z /u, "");
  const match = line.exec(text);
  if (!match) continue;
  const [, file, value, unit] = match;
  files[file] = Math.round(Number(value) * (unit === "s" ? 1000 : 1));
  read++;
}
const kept = Object.fromEntries(
  Object.entries(files)
    .filter(([file]) => existsSync(`${root}${file}`))
    .sort(([a], [b]) => (a < b ? -1 : 1)),
);
writeFileSync(table, `${JSON.stringify({ files: kept }, null, 2)}\n`);
console.log(
  `read ${read} file durations; table has ${Object.keys(kept).length} files`,
);
