import { expect, test } from "vitest";
import type {
  CommandEffect,
  CommandState,
  CreateWorkItemParams,
  Delivery,
  Result,
  WorkItemId,
} from "../index.js";
import {
  createWorkItem,
  prepareDelivery,
  settleVerifiedDeliveries,
  submitDelivery,
  submitReview,
  updateWorkItem,
} from "../index.js";
import {
  actor,
  apply,
  fixture,
  human,
  id,
  ports,
  subject,
  value,
} from "./test-fixtures.js";

const system = { kind: "system" as const, project_id: human.project_id };
const productId = id("work_item", 1);
const reviewId = id("work_item", 2);
const cardId = id("card", 1);

function setup() {
  let state: CommandState = {
    ...fixture(),
    cards: fixture().cards.map((c) => ({ ...c, flow_version: 5 })),
  };
  const io = ports();
  const commit = <T>(result: Result<CommandEffect<T>>) => {
    const effect = value(result);
    state = apply(state, effect);
    return effect;
  };
  return {
    get state() {
      return state;
    },
    set state(v: CommandState) {
      state = v;
    },
    io,
    commit,
    async deliver() {
      const p = {
        work_item_id: productId,
        kind: "code" as const,
        summary: "Ready",
        subject,
        requested_verifiers: [reviewId],
        plain_summary: {
          changed: "修正流程",
          impact: "交付可验收",
          risk: "无",
        },
      };
      const proof = value(
        await prepareDelivery(state, actor(), p, {
          verify: async () => ({ ok: true, value: [] }),
        }),
      );
      return commit(submitDelivery(state, actor(), p, proof, io)).data;
    },
    /** A further verifier on the product; required ones join the delivery. */
    add(required: boolean, title: string) {
      const p: CreateWorkItemParams = {
        card_id: cardId,
        title,
        kind: "verify",
        role_id: "reviewer",
        required,
        target_work_item_id: productId,
        completion_criteria: ["Check the current product"],
      };
      return commit(createWorkItem(state, actor(4, "pm"), p, io)).data;
    },
    passCodeReview(delivery: Delivery) {
      commit(
        submitReview(
          state,
          actor(2, "reviewer"),
          {
            delivery_id: delivery.id,
            target_sha: subject.value,
            kind: "code",
            issues: [],
          },
          io,
        ),
      );
    },
    cancel(item: WorkItemId) {
      return commit(
        updateWorkItem(
          state,
          human,
          { work_item_id: item, status: "cancelled", reason: "不再需要" },
          io,
        ),
      );
    },
    delivery: (d: Delivery) => state.deliveries.find((v) => v.id === d.id),
    item: (w: WorkItemId) => state.work_items.find((x) => x.id === w),
  };
}

test("C-864: cancelling the last unfinished required verifier accepts the delivery", async () => {
  const f = setup();
  const delivery = await f.deliver();
  const extra = f.add(true, "Extra review");
  expect(f.delivery(delivery)?.requested_verifiers).toEqual([
    reviewId,
    extra.id,
  ]);
  f.passCodeReview(delivery);
  expect(f.delivery(delivery)?.status).toBe("submitted");
  expect(f.item(productId)?.status).toBe("delivered");

  const effect = f.cancel(extra.id);
  expect(f.item(extra.id)).toMatchObject({
    status: "cancelled",
    required: false,
  });
  expect(f.delivery(delivery)?.status).toBe("accepted");
  expect(f.item(productId)?.status).toBe("accepted");
  expect(
    effect.events.find((e) => e.type === "delivery_accepted")?.payload,
  ).toEqual({
    delivery_id: delivery.id,
    work_item_id: productId,
    cancelled_work_item_id: extra.id,
  });
  expect(effect.timeline.at(-1)?.body).toContain(`验证项 ${extra.id} 已取消`);
});

test("C-864: another required review still pending keeps the delivery waiting", async () => {
  const f = setup();
  const delivery = await f.deliver();
  const first = f.add(true, "First extra review");
  const second = f.add(true, "Second extra review");
  f.passCodeReview(delivery);

  const effect = f.cancel(first.id);
  expect(f.delivery(delivery)?.status).toBe("submitted");
  expect(f.item(productId)?.status).toBe("delivered");
  expect(effect.events.some((e) => e.type === "delivery_accepted")).toBe(false);
  expect(f.item(second.id)?.required).toBe(true);
  // Neither the scan accepts it while the other required item has not passed.
  expect(
    value(settleVerifiedDeliveries(f.state, system, f.io)).changes,
  ).toEqual([]);
});

test("C-864: cancelling the code review's peer does not skip an unfinished code review", async () => {
  const f = setup();
  const delivery = await f.deliver();
  const extra = f.add(true, "Extra review");
  const effect = f.cancel(extra.id);
  expect(effect.events.some((e) => e.type === "delivery_accepted")).toBe(false);
  expect(f.delivery(delivery)?.status).toBe("submitted");
  expect(f.item(reviewId)?.status).not.toBe("passed");
});

test("C-864: cancelling an optional verifier leaves the result unchanged", async () => {
  const f = setup();
  const delivery = await f.deliver();
  const required = f.add(true, "Required extra review");
  const optional = f.add(false, "Optional review");
  expect(f.delivery(delivery)?.requested_verifiers).not.toContain(optional.id);
  f.passCodeReview(delivery);

  const effect = f.cancel(optional.id);
  expect(f.item(optional.id)?.status).toBe("cancelled");
  expect(effect.events.some((e) => e.type === "delivery_accepted")).toBe(false);
  expect(f.delivery(delivery)?.status).toBe("submitted");
  expect(f.item(required.id)).toMatchObject({ required: true });
});

test("C-864: the system scan accepts a delivery left waiting by an earlier cancellation, once", async () => {
  const f = setup();
  const delivery = await f.deliver();
  const extra = f.add(true, "Extra review");
  f.passCodeReview(delivery);
  // SEN-C-257 shape: the extra verifier was cancelled before C-864, so the
  // delivery stayed submitted although every remaining review had passed.
  f.state = {
    ...f.state,
    work_items: f.state.work_items.map((w) =>
      w.id === extra.id ? { ...w, status: "cancelled", required: false } : w,
    ),
  };
  expect(f.delivery(delivery)?.status).toBe("submitted");

  const effect = f.commit(settleVerifiedDeliveries(f.state, system, f.io));
  expect(effect.data.map((v) => v.id)).toEqual([delivery.id]);
  expect(f.delivery(delivery)?.status).toBe("accepted");
  expect(f.item(productId)?.status).toBe("accepted");
  expect(
    effect.events.find((e) => e.type === "delivery_accepted")?.payload,
  ).toEqual({
    delivery_id: delivery.id,
    work_item_id: productId,
    settled_by_repair: true,
  });
  expect(
    value(settleVerifiedDeliveries(f.state, system, f.io)).changes,
  ).toEqual([]);
});

test("C-864: the scan never treats a pending required or optional verifier as done", async () => {
  const f = setup();
  const delivery = await f.deliver();
  const extra = f.add(true, "Extra review");
  f.passCodeReview(delivery);
  // Required and unpassed: waits.
  expect(
    value(settleVerifiedDeliveries(f.state, system, f.io)).changes,
  ).toEqual([]);
  // Only requested verifiers left are optional and still reviewing: waits for them.
  const optionalOnly = {
    ...f.state,
    work_items: f.state.work_items.map((w) =>
      w.id === reviewId
        ? { ...w, status: "cancelled" as const, required: false }
        : w.id === extra.id
          ? { ...w, required: false }
          : w,
    ),
  };
  expect(
    value(settleVerifiedDeliveries(optionalOnly, system, f.io)).changes,
  ).toEqual([]);
  // A required verifier on the product that is not bound to the delivery waits.
  const unbound = {
    ...f.state,
    deliveries: f.state.deliveries.map((v) =>
      v.id === delivery.id ? { ...v, requested_verifiers: [reviewId] } : v,
    ),
  };
  expect(
    value(settleVerifiedDeliveries(unbound, system, f.io)).changes,
  ).toEqual([]);
  // System only.
  expect(settleVerifiedDeliveries(f.state, human, f.io).ok).toBe(false);
});
