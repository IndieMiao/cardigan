import type { DatabaseSync } from "node:sqlite";
import { prepare } from "./statements.js";

/**
 * C-982: a person's card favorites (member × project × card). A personal
 * Workbench marker, outside the domain state: no event, no timeline entry,
 * and Agents have no tool that reads or writes it.
 */
export interface CardFavoriteKey {
  readonly member_id: string;
  readonly project_id: string;
  readonly card_id: string;
}

export interface CardFavoriteState {
  readonly card_id: string;
  readonly favorited: boolean;
  /** When the card was first favorited; null when it is not a favorite. */
  readonly favorited_at: string | null;
}

/** The card's favorite row for this member, if any. */
export function cardFavorite(
  db: DatabaseSync,
  key: CardFavoriteKey,
): CardFavoriteState {
  const row = prepare(
    db,
    "SELECT favorited_at FROM card_favorites WHERE member_id = ? AND project_id = ? AND card_id = ?",
  ).get(key.member_id, key.project_id, key.card_id);
  return {
    card_id: key.card_id,
    favorited: row !== undefined,
    favorited_at: row === undefined ? null : String(row.favorited_at),
  };
}

/**
 * Favorite or unfavorite a card; both are idempotent. Favoriting an already
 * favorited card keeps its original time, unfavoriting a card that is not a
 * favorite changes nothing, and neither advances any version. The caller owns
 * the write transaction and has checked that the card exists.
 */
export function setCardFavorite(
  db: DatabaseSync,
  key: CardFavoriteKey,
  favorited: boolean,
  at: string,
): CardFavoriteState {
  if (favorited)
    prepare(
      db,
      "INSERT INTO card_favorites (member_id, project_id, card_id, favorited_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING",
    ).run(key.member_id, key.project_id, key.card_id, at);
  else
    prepare(
      db,
      "DELETE FROM card_favorites WHERE member_id = ? AND project_id = ? AND card_id = ?",
    ).run(key.member_id, key.project_id, key.card_id);
  return cardFavorite(db, key);
}

/** This member's favorites in one project, the most recent first. */
export function listCardFavorites(
  db: DatabaseSync,
  member_id: string,
  project_id: string,
): { card_id: string; favorited_at: string }[] {
  return prepare(
    db,
    "SELECT card_id, favorited_at FROM card_favorites WHERE member_id = ? AND project_id = ? ORDER BY favorited_at DESC, rowid DESC",
  )
    .all(member_id, project_id)
    .map((row) => ({
      card_id: String(row.card_id),
      favorited_at: String(row.favorited_at),
    }));
}

/** The favorited ones among `card_ids` (all of them when omitted). */
export function favoritedCardIds(
  db: DatabaseSync,
  member_id: string | undefined,
  project_id: string,
  card_ids?: readonly string[],
): Set<string> {
  if (!member_id) return new Set();
  const rows =
    card_ids === undefined
      ? prepare(
          db,
          "SELECT card_id FROM card_favorites WHERE member_id = ? AND project_id = ?",
        ).all(member_id, project_id)
      : prepare(
          db,
          "SELECT card_id FROM card_favorites WHERE member_id = ? AND project_id = ? AND card_id IN (SELECT value FROM json_each(?))",
        ).all(member_id, project_id, JSON.stringify(card_ids));
  return new Set(rows.map((row) => String(row.card_id)));
}
