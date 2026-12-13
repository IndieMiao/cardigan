import type { IncomingMessage, ServerResponse } from "node:http";
import {
  type CardStatus,
  type Clock,
  deriveCardStatus,
  type ProjectId,
} from "@cardigan/domain";
import {
  type CardFavoriteState,
  listCardFavorites,
  type Store,
  setCardFavorite,
  type WebSession,
} from "@cardigan/store";
import {
  HttpRejection,
  methodNotAllowed,
  readJsonBody,
  sendJson,
} from "./http.js";
import { inIds } from "./sql-state.js";

/**
 * C-982: the favorites routes. An Agent's MCP Token is refused before this
 * (server.ts); here every request is a person's Workbench session.
 */
export const CARD_FAVORITES_ROUTE =
  /^\/api\/projects\/[^/]+\/(?:favorites|cards\/[^/]+\/favorite)$/;

const FAVORITE = /^\/cards\/([^/]+)\/favorite$/;

export interface FavoriteCardView {
  readonly id: string;
  readonly title: string;
  readonly status: CardStatus;
  readonly priority: number | null;
  readonly updated_at: string;
  readonly favorited_at: string;
}

/**
 * `GET /favorites`: this member's favorites in the project, the most recent
 * first. Finished and cancelled cards stay until the person unfavorites them.
 * The status is the one the card list shows (`deriveCardStatus`).
 */
export function readFavoriteCards(
  store: Store,
  project: ProjectId,
  member: string,
): FavoriteCardView[] {
  const db = store.database;
  return store.uow.read(() => {
    const favorites = listCardFavorites(db, member, project);
    if (!favorites.length) return [];
    const ids = JSON.stringify(favorites.map((f) => f.card_id));
    const cards = new Map(
      db
        .prepare(
          `SELECT c.id AS id, c.doc AS doc, COALESCE((SELECT MAX(json_extract(e.doc, '$.created_at')) FROM events e WHERE e.project_id = c.project_id AND e.card_id = c.id), json_extract(c.doc, '$.created_at')) AS updated_at FROM cards c WHERE c.project_id = ? AND ${inIds("c.id")}`,
        )
        .all(project, ids)
        .map((row) => [String(row.id), row]),
    );
    const items = new Map<
      string,
      { id: string; kind: string; status: string; required: boolean }[]
    >();
    const itemCard = new Map<string, string>();
    for (const row of db
      .prepare(
        `SELECT card_id, doc FROM work_items WHERE project_id = ? AND ${inIds("card_id")}`,
      )
      .all(project, ids)) {
      const item = JSON.parse(String(row.doc));
      const card = String(row.card_id);
      itemCard.set(item.id, card);
      items.set(card, [...(items.get(card) ?? []), item]);
    }
    const completions = new Map<
      string,
      { id: string; kind: "card_completion"; status: string }
    >();
    for (const row of db
      .prepare(
        `SELECT d.doc AS doc FROM deliveries d JOIN work_items w ON w.project_id = d.project_id AND w.id = d.work_item_id WHERE d.project_id = ? AND ${inIds("w.card_id")} AND json_extract(d.doc, '$.kind') = 'card_completion' AND json_extract(d.doc, '$.status') != 'superseded'`,
      )
      .all(project, ids)) {
      const delivery = JSON.parse(String(row.doc));
      const card = itemCard.get(delivery.work_item_id);
      if (card === undefined) continue;
      const latest = completions.get(card);
      if (!latest || Number(delivery.id.slice(2)) > Number(latest.id.slice(2)))
        completions.set(card, delivery);
    }
    return favorites.flatMap(({ card_id, favorited_at }) => {
      const row = cards.get(card_id);
      if (!row) return [];
      const card = JSON.parse(String(row.doc));
      return [
        {
          id: card_id,
          title: card.title,
          status: deriveCardStatus(
            card.status,
            (items.get(card_id) ?? []) as Parameters<
              typeof deriveCardStatus
            >[1],
            completions.get(card_id) as Parameters<typeof deriveCardStatus>[2],
          ),
          priority: typeof card.priority === "number" ? card.priority : null,
          updated_at: String(row.updated_at),
          favorited_at,
        },
      ];
    });
  });
}

function memberOf(session: WebSession): string {
  if (!session.member_id)
    throw new HttpRejection(403, "owner_required", "请重新登录");
  return session.member_id;
}

/**
 * `GET /favorites` and `POST /cards/<id>/favorite` with
 * `{"favorited": true|false}`. Setting either state again answers the same
 * state and writes nothing. Nothing here appends an event or a timeline entry.
 */
export async function serveCardFavorites(
  context: {
    readonly req: IncomingMessage;
    readonly res: ServerResponse;
    readonly store: Store;
    readonly clock: Clock;
    readonly project_id: ProjectId;
    readonly authorize: () => WebSession;
  },
  rest: string,
): Promise<boolean> {
  const { req, res, store, project_id } = context;
  if (rest === "/favorites") {
    if (req.method !== "GET") methodNotAllowed(["GET"]);
    const member = memberOf(context.authorize());
    sendJson(res, 200, {
      project_id,
      cards: readFavoriteCards(store, project_id, member),
    });
    return true;
  }
  const match = FAVORITE.exec(rest);
  if (!match) return false;
  if (req.method !== "POST") methodNotAllowed(["POST"]);
  memberOf(context.authorize());
  let card_id: string;
  try {
    card_id = decodeURIComponent(match[1] ?? "");
  } catch {
    throw new HttpRejection(400, "validation_failed", "卡片编号无效");
  }
  const body = await readJsonBody(req);
  const favorited = body.favorited;
  if (Object.keys(body).length !== 1 || typeof favorited !== "boolean")
    throw new HttpRejection(400, "validation_failed", "收藏请求无效");
  const state: CardFavoriteState = store.uow.run(() => {
    // Revalidated under the write lock, like the other Workbench writes.
    const member = memberOf(context.authorize());
    if (
      !store.database
        .prepare("SELECT 1 FROM cards WHERE project_id = ? AND id = ?")
        .get(project_id, card_id)
    )
      throw new HttpRejection(404, "not_found", `card ${card_id} not found`);
    return setCardFavorite(
      store.database,
      { member_id: member, project_id, card_id },
      favorited,
      context.clock.now(),
    );
  });
  sendJson(res, 200, { project_id, ...state });
  return true;
}
