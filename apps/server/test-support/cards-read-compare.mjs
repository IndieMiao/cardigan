/**
 * C-960: do two builds answer card pages byte for byte the same? Reads one
 * database (left untouched: query-only connections) with each build's own
 * Store and `readCardsPage`, over board and list pages, every sort, filters,
 * paging and both views, and prints one JSON line with the result.
 *
 *   node test-support/cards-read-compare.mjs --db BENCH.db \
 *     --base OTHER/apps/server/dist [--dist apps/server/dist]
 *
 * Use it on a database `cards-read-bench.mjs` shaped (its `--work` copy).
 * No configuration, credentials, production data or HTTP are involved.
 */
import { realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  args: process.argv.slice(2).filter((arg) => arg !== "--"),
  options: {
    db: { type: "string" },
    base: { type: "string" },
    dist: { type: "string" },
    project: { type: "string" },
  },
});
if (!values.db || !values.base)
  throw new Error("Expected --db BENCH.db and --base OTHER_DIST");
const project = values.project ?? "synthetic";

async function reader(dist) {
  const root = resolve(dist);
  const { Store } = await import(
    pathToFileURL(
      realpathSync(join(root, "../node_modules/@cardigan/store/dist/index.js")),
    ).href
  );
  const { readCardsPage } = await import(
    pathToFileURL(join(root, "web/cards-page.js")).href
  );
  const store = Store.open({ dbPath: values.db, migrate: false });
  store.database.exec("PRAGMA query_only = ON");
  return { store, read: (url) => readCardsPage(store, project, new URL(url)) };
}

const base = await reader(values.base);
const dist = await reader(
  values.dist ?? fileURLToPath(new URL("../dist", import.meta.url)),
);
const story = base.store.database
  .prepare(
    "SELECT id FROM cards WHERE project_id = ? AND json_type(doc, '$.story') = 'object' ORDER BY rowid DESC LIMIT 1",
  )
  .get(project)?.id;
const someIds = base.store.database
  .prepare(
    "SELECT group_concat(id) AS ids FROM (SELECT id FROM cards WHERE project_id = ? ORDER BY rowid DESC LIMIT 12)",
  )
  .get(project)?.ids;
const filters = [
  "",
  "q=合成",
  "q=工坊 9",
  "template=dev",
  "template=design",
  "overview=progress",
  "overview=human",
  "overview=review",
  "overview=blocked",
  "next=agent",
  "next=none",
  "filter=needs_me",
  "filter=agent",
  ...(story ? [`parent=${story}`] : []),
];
const urls = [];
for (const view of ["summary", "full"])
  for (const sort of ["updated", "id", "priority"])
    for (const filter of filters) {
      const q = `sort=${sort}${filter ? `&${filter}` : ""}${view === "summary" ? "&view=summary" : ""}`;
      urls.push(`http://compare/cards?mode=board&limit=10&${q}`);
      urls.push(`http://compare/cards?limit=20&${q}`);
      urls.push(`http://compare/cards?limit=20&page=2&${q}`);
    }
for (const lane of ["done", "cancelled", "in_progress", "story"])
  urls.push(`http://compare/cards?mode=board&limit=10&status=${lane}`);
if (someIds) urls.push(`http://compare/cards?ids=${someIds}`);

const different = [];
for (const url of urls) {
  const a = JSON.stringify(base.read(url));
  const b = JSON.stringify(dist.read(url));
  if (a !== b) different.push(url);
}
// Board pages also follow each lane's cursor once.
let cursors = 0;
for (const sort of ["updated", "id", "priority"]) {
  const page = base.read(
    `http://compare/cards?mode=board&limit=10&sort=${sort}`,
  );
  for (const [lane, info] of Object.entries(page.lanes)) {
    if (!info.next_cursor) continue;
    const url = `http://compare/cards?mode=board&limit=10&sort=${sort}&status=${lane}&cursor=${encodeURIComponent(info.next_cursor)}`;
    cursors++;
    if (JSON.stringify(base.read(url)) !== JSON.stringify(dist.read(url)))
      different.push(url);
  }
}
console.log(
  JSON.stringify({
    compared: urls.length + cursors,
    different: different.length,
    ...(different.length ? { urls: different.slice(0, 20) } : {}),
  }),
);
base.store.close();
dist.store.close();
