import type { Actor } from "../entities.js";
import { cardClosedStatus, closeCardWorkItems } from "./closed-card-work.js";
import { type CommandPorts, type CommandState, command } from "./core.js";

/**
 * C-1021: system-only, repeatable compensation for cards closed before their
 * work items were settled with them. Each such card gets its open items
 * cancelled and one timeline entry; settled items and every record stay.
 */
export function settleClosedCardWorkItems(
  state: CommandState,
  actor: Actor,
  ports: CommandPorts,
) {
  return command(state, actor, "settle_closed_card_work_items", ports, (d) =>
    d
      .list("cards")
      .filter((card) => cardClosedStatus(card.status))
      .flatMap((card) => closeCardWorkItems(d, card.id)),
  );
}
