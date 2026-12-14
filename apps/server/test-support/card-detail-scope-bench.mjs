// C-1005: card detail reads of a card whose closure spans most of a project
// (like SEN-C-741: 58 timeline entries, 330 cards in scope) next to a small
// card, on a copy of a synthetic `cards` fixture. No production data is read.
//
// After `pnpm exec tsc -b`:
//   node apps/server/test-support/synthetic-fixture.mjs --out <dir> --profile cards
//   node apps/server/test-support/card-detail-scope-bench.mjs <dir> <digests.json>
// Prints stage medians per card and writes every tab's payload digest to
// <digests.json>, so two builds can be compared field for field
// (`diff` the files, or pass the earlier file as a third argument).
import { createHash } from "node:crypto";
import {
  copyFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "@cardigan/store";
import { cardSectionPayload } from "../dist/web/card-sections.js";
import { readPagedCard } from "../dist/web/timeline-state.js";

const [fixture, digestsOut, compareWith] = process.argv.slice(2);
if (!fixture || !digestsOut)
  throw new Error("usage: card-detail-scope-bench.mjs <fixture> <digests>");
const manifest = JSON.parse(
  readFileSync(join(fixture, "manifest.json"), "utf8"),
);
if (manifest.format !== "cardigan-synthetic-v1" || manifest.profile !== "cards")
  throw new Error("cards fixture required");
const project = "synthetic";
const HEAVY = "C-380";
const LIGHT = "C-20";
const dir = mkdtempSync(join(tmpdir(), "card-detail-scope-bench-"));
const median = (xs) => {
  const sorted = [...xs].sort((a, b) => a - b);
  return +(sorted[Math.floor(sorted.length / 2)] ?? 0).toFixed(1);
};
const digest = (value) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

try {
  const dbPath = join(dir, "copy.db");
  copyFileSync(join(fixture, "cardigan.db"), dbPath);
  const setup = Store.open({ dbPath });
  setup.uow.run((tx) => {
    const decisions = tx.decisions.list(project);
    // A chain of decisions, each on one card naming the previous card: the
    // heavy card's scope pulls in C-50 .. C-380 (331 cards).
    for (let n = 51; n <= 380; n++) {
      const q = decisions.find((d) => d.card_id === `C-${n}`);
      const card = tx.cards.get(project, `C-${n}`);
      if (q)
        tx.decisions.put(project, {
          ...q,
          affected_cards: [...q.affected_cards, `C-${n - 1}`],
        });
      else
        tx.cards.put(project, {
          ...card,
          related_cards: [...card.related_cards, `C-${n - 1}`],
        });
    }
    // Related cards shown on the heavy card, and card dependencies in scope.
    const heavy = tx.cards.get(project, HEAVY);
    tx.cards.put(project, {
      ...heavy,
      related_cards: [
        ...new Set([
          ...heavy.related_cards,
          "C-100",
          "C-200",
          "C-300",
          "C-379",
          "C-21",
        ]),
      ],
      depends_on_cards: ["C-379"],
    });
    const light = tx.cards.get(project, LIGHT);
    tx.cards.put(project, {
      ...light,
      related_cards: [...new Set([...light.related_cards, "C-19"])],
    });
  });
  setup.close();

  const store = Store.open({ dbPath });
  const digests = {};
  const read = (id, query, recordTiming) =>
    readPagedCard(store, project, id, new URL(`http://fixture/?${query}`), {
      now: manifest.now,
      ...(recordTiming ? { recordTiming } : {}),
    });
  for (const id of [HEAVY, LIGHT]) {
    // Every tab, filters, a second page and anchors.
    const first = read(id, "limit=20");
    const older = first.timeline.at(-1);
    const anchorEntry = first.timeline.at(5);
    const queries = [
      ["full", "limit=20", null],
      ["overview", "limit=20&section=overview", "overview"],
      ["timeline", "limit=20&section=timeline", "timeline"],
      ["work", "section=work", "work"],
      ["records", "section=records", "records"],
      ["attachments", "section=attachments", "attachments"],
      ["type", "limit=20&type=comment", null],
      ["author", "limit=20&author=human", null],
      ...(first.timeline_next_cursor
        ? [
            [
              "page2",
              `limit=20&before=${encodeURIComponent(first.timeline_next_cursor)}`,
              null,
            ],
          ]
        : []),
      ...(anchorEntry
        ? [["anchor", `limit=5&at=entry-${anchorEntry.id}`, null]]
        : []),
      ...(older?.delivery_id
        ? [
            [
              "anchor-delivery",
              `limit=5&at=delivery-${older.delivery_id}`,
              null,
            ],
          ]
        : []),
    ];
    for (const [name, query, section] of queries) {
      const detail = read(id, query);
      digests[`${id} ${name}`] = digest(cardSectionPayload(detail, section));
    }
    const stages = {};
    const totals = [];
    let scope;
    for (let i = 0; i < 11; i++) {
      const started = performance.now();
      const detail = read(id, "limit=20&section=overview", (stage, ms) => {
        stages[stage] ??= [];
        stages[stage].push(ms);
      });
      totals.push(performance.now() - started);
      scope = detail.card.id;
    }
    console.log(
      JSON.stringify({
        card: scope,
        total_ms: median(totals),
        stages_ms: Object.fromEntries(
          Object.entries(stages).map(([k, v]) => [k, median(v)]),
        ),
      }),
    );
  }
  store.close();
  writeFileSync(digestsOut, `${JSON.stringify(digests, null, 2)}\n`);
  if (compareWith) {
    const before = JSON.parse(readFileSync(compareWith, "utf8"));
    const differ = Object.keys({ ...before, ...digests }).filter(
      (k) => before[k] !== digests[k],
    );
    console.log(
      JSON.stringify({ compared: Object.keys(digests).length, differ }),
    );
    if (differ.length) process.exitCode = 1;
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
