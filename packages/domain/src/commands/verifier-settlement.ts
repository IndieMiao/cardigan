import { isReviewStale, reviewPassed } from "../derived.js";
import type { Actor, Delivery } from "../entities.js";
import type { WorkItemId } from "../ids.js";
import { transition } from "../transitions.js";
import {
  type CommandDraft,
  type CommandPorts,
  type CommandState,
  command,
  unwrap,
} from "./core.js";

const CLOSED = ["done", "cancelled", "awaiting_merge"];

/**
 * C-864: the current product delivery of `producerId` once every remaining
 * required verifier has a valid passing review — the rule `submit_review`
 * applies when the last required review arrives. Cancelled verifiers do not
 * count; a required verifier that targets
 * the producer but is not bound to the delivery keeps it waiting.
 */
function settleable(
  d: CommandDraft,
  producerId: WorkItemId,
): Delivery | undefined {
  const producer = d.work(producerId);
  if (producer.kind !== "produce" || producer.status !== "delivered") return;
  const card = d.card(producer.card_id);
  if (card.hold || CLOSED.includes(card.status)) return;
  const target = d
    .list("deliveries")
    .filter(
      (v) => v.work_item_id === producer.id && v.kind !== "card_completion",
    )
    .sort((a, b) => Number(b.id.slice(2)) - Number(a.id.slice(2)))[0];
  if (target?.status !== "submitted") return;
  const active = target.requested_verifiers
    .map((id) => d.work(id))
    .filter((w) => w.status !== "cancelled");
  const required = active.filter((w) => w.required);
  // Without a remaining required item, the optional ones still reviewing keep
  // their turn, as `submit_review` would accept only on their pass. Nothing
  // left at all: accepted like a delivery that nothing verifies (§4.4).
  const gate = required.length ? required : active;
  if (!gate.every((w) => w.status === "passed")) return;
  const unbound = d
    .list("work_items")
    .some(
      (w) =>
        w.kind === "verify" &&
        w.required &&
        w.status !== "cancelled" &&
        !w.replaced_by_work_item_id &&
        w.target_work_item_id === producer.id &&
        !target.requested_verifiers.includes(w.id),
    );
  if (unbound) return;
  const reviews = d.list("reviews");
  const passed = gate.every((w) =>
    reviewPassed(
      reviews
        .filter((r) => r.work_item_id === w.id && !isReviewStale(r, target))
        .sort((a, b) => Number(b.id.slice(2)) - Number(a.id.slice(2)))[0],
    ),
  );
  return passed ? target : undefined;
}

/**
 * C-864: accept the producer's current delivery when its remaining required
 * verifiers have all passed. Leaves everything unchanged otherwise.
 */
export function settleVerifiedDelivery(
  d: CommandDraft,
  producerId: WorkItemId,
  cause: { readonly cancelled_work_item_id: WorkItemId } | { repair: true },
): Delivery | undefined {
  const target = settleable(d, producerId);
  if (!target) return;
  const producer = d.work(producerId);
  const accepted: Delivery = {
    ...target,
    status: unwrap(transition("delivery", target.status, "accept")),
  };
  d.put("deliveries", accepted);
  d.put("work_items", d.move(producer, "verifiers_passed"));
  const cancelled =
    "cancelled_work_item_id" in cause ? cause.cancelled_work_item_id : null;
  d.emit(
    "delivery_accepted",
    producer.card_id,
    {
      delivery_id: target.id,
      work_item_id: producer.id,
      ...(cancelled
        ? { cancelled_work_item_id: cancelled }
        : { settled_by_repair: true }),
    },
    {
      type: "system",
      author: "system",
      body: cancelled
        ? `验证项 ${cancelled} 已取消，其余必需验证项均已通过，交付 ${target.id} 接受。`
        : `交付 ${target.id} 的必需验证项均已通过（已取消的验证项不计入），系统补判接受。`,
      delivery_id: target.id,
      work_item_id: producer.id,
      ...(cancelled
        ? { refs: [{ kind: "work_item" as const, id: cancelled }] }
        : {}),
    },
  );
  return accepted;
}

/**
 * C-864 repair, run by the system-rule scan: deliveries left submitted after a
 * verifier was cancelled (before C-864) or made optional are accepted once
 * every remaining required verifier has passed. Idempotent.
 */
export function settleVerifiedDeliveries(
  state: CommandState,
  actor: Actor,
  ports: CommandPorts,
) {
  return command(state, actor, "settle_verified_deliveries", ports, (d) => {
    const producers = new Set(
      d
        .list("deliveries")
        .filter((v) => v.status === "submitted" && v.kind !== "card_completion")
        .map((v) => v.work_item_id),
    );
    const settled: Delivery[] = [];
    for (const id of producers) {
      const accepted = settleVerifiedDelivery(d, id, { repair: true });
      if (accepted) settled.push(accepted);
    }
    return settled;
  });
}
