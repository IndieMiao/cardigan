import type { DatabaseSync } from "node:sqlite";
import {
  type Card,
  type CardId,
  type CrossProjectCardFacts,
  type CrossProjectLink,
  type CrossProjectTarget,
  crossProjectLinkKey,
  type Delivery,
  type Event,
  observeCrossProjectCard,
  type ProjectId,
  type WorkItem,
} from "@cardigan/domain";
import { decodeEntity } from "./decode-entity.js";
import { projectGroupOf } from "./project-groups.js";
import { prepare } from "./statements.js";

/**
 * C-1107: read-only lookups behind cross-project links. Nothing here writes
 * any project; the callers (the `update_card` port, the system notice pass
 * and the Workbench read) decide who may see what.
 */

const idNumber = (id: string) => Number(/(\d+)$/u.exec(id)?.[1] ?? 0);

/** The rows of one card a link reads; undefined when it does not exist. */
export function crossProjectCardFacts(
  db: DatabaseSync,
  project: ProjectId,
  card_id: CardId,
): CrossProjectCardFacts | undefined {
  const row = prepare(
    db,
    "SELECT doc FROM cards WHERE project_id = ? AND id = ?",
  ).get(project, card_id);
  if (row === undefined) return undefined;
  const card = decodeEntity("cards", String(row.doc)) as Card;
  const work_items = prepare(
    db,
    "SELECT doc FROM work_items WHERE project_id = ? AND card_id = ?",
  )
    .all(project, card_id)
    .map((r) => JSON.parse(String(r.doc)) as WorkItem);
  const completion = work_items.length
    ? prepare(
        db,
        "SELECT doc FROM deliveries WHERE project_id = ? AND work_item_id IN (SELECT value FROM json_each(?))",
      )
        .all(project, JSON.stringify(work_items.map((w) => w.id)))
        .map((r) => JSON.parse(String(r.doc)) as Delivery)
        .filter((v) => v.kind === "card_completion")
        .sort((a, b) => idNumber(b.id) - idNumber(a.id))[0]
    : undefined;
  const merged = prepare(
    db,
    "SELECT doc FROM events WHERE project_id = ? AND type = 'card_merged' AND card_id = ?",
  )
    .all(project, card_id)
    .some((r) => {
      const event = JSON.parse(String(r.doc)) as Event;
      return (
        event.actor.kind === "system" && event.actor.project_id === project
      );
    });
  return {
    card,
    work_items,
    ...(completion ? { completion } : {}),
    merged,
  };
}

/**
 * Where each linked card stands for the notice pass: whether its project
 * is in `own`'s group now, and its observation (absent when it is gone).
 * Other projects are read only for links whose projects share the group.
 */
export function crossProjectTargets(
  db: DatabaseSync,
  own: ProjectId,
  links: readonly Pick<CrossProjectLink, "project_id" | "card_id">[],
): Map<string, CrossProjectTarget> {
  const group = projectGroupOf(db, own);
  const targets = new Map<string, CrossProjectTarget>();
  for (const link of links) {
    const key = crossProjectLinkKey(link);
    if (targets.has(key)) continue;
    const same_group =
      group !== undefined &&
      link.project_id !== own &&
      group.projects.includes(link.project_id);
    if (!same_group) {
      targets.set(key, { same_group });
      continue;
    }
    const facts = crossProjectCardFacts(db, link.project_id, link.card_id);
    targets.set(key, {
      same_group,
      ...(facts ? { observed: observeCrossProjectCard(facts) } : {}),
    });
  }
  return targets;
}

/** A card of another project that links to the given card. */
export interface CrossProjectBacklink {
  readonly project_id: ProjectId;
  /** The linking project's current code (null before one is registered). */
  readonly project_code: string | null;
  readonly card_id: CardId;
  readonly linked_at: string;
}

/**
 * Cards of other projects that link to `project`'s `card_id`, in any project
 * (a link stays after its project leaves the group). The text filter keeps
 * the JSON walk to cards that carry links at all.
 */
export function crossProjectBacklinks(
  db: DatabaseSync,
  project: ProjectId,
  card_id: CardId,
): CrossProjectBacklink[] {
  return crossProjectBacklinksInto(db, project, card_id).get(card_id) ?? [];
}

/**
 * C-1110: every card of other projects that links to a card of `project`,
 * by the linked card's id, in one pass (a card page reads all of them at
 * once). With `card_id`, only the links to that card.
 */
export function crossProjectBacklinksInto(
  db: DatabaseSync,
  project: ProjectId,
  card_id?: CardId,
): Map<CardId, CrossProjectBacklink[]> {
  const rows = prepare(
    db,
    `SELECT c.project_id AS project_id, c.id AS card_id, p.code AS code,
            json_extract(l.value, '$.card_id') AS target,
            json_extract(l.value, '$.linked_at') AS linked_at
       FROM cards c
       JOIN json_each(c.doc, '$.cross_project_links') l
       LEFT JOIN projects p ON p.id = c.project_id
      WHERE c.project_id <> ?
        AND instr(c.doc, '"cross_project_links"') > 0
        AND json_extract(l.value, '$.project_id') = ?
        AND (? IS NULL OR json_extract(l.value, '$.card_id') = ?)
      ORDER BY c.project_id, c.id`,
  ).all(project, project, card_id ?? null, card_id ?? null);
  const byTarget = new Map<CardId, CrossProjectBacklink[]>();
  for (const r of rows) {
    const target = String(r.target) as CardId;
    const list = byTarget.get(target) ?? [];
    list.push({
      project_id: String(r.project_id) as ProjectId,
      project_code: r.code === null ? null : String(r.code),
      card_id: String(r.card_id) as CardId,
      linked_at: String(r.linked_at),
    });
    byTarget.set(target, list);
  }
  for (const list of byTarget.values())
    list.sort(
      (a, b) =>
        a.project_id.localeCompare(b.project_id) ||
        idNumber(a.card_id) - idNumber(b.card_id),
    );
  return byTarget;
}
