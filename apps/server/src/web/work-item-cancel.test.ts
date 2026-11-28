import { expect, test } from "vitest";
import { m5Cross, TEST_PASSWORD } from "../../test-support/m5-cross.js";

test("C-853: the human session cancels a superseded work item; refusals write nothing and replays return the original", async () => {
  const f = await m5Cross();
  try {
    const primary = f.primary.owner;
    if (primary.scope !== "work_item") throw new Error("missing producer");
    const old = await f.extra();
    if (old.owner.scope !== "work_item" || old.verifier.scope !== "work_item")
      throw new Error("missing superseded items");
    const post = (
      item: string,
      input: object,
      key: string | undefined,
      extra: Record<string, unknown> = {},
    ) =>
      f.call(f.projectPath(`/work-items/${item}/cancel`), {
        method: "POST",
        body: input,
        headers: key === undefined ? {} : { "idempotency-key": key },
        ...extra,
      });
    const body = { reason: "已被新项取代" };
    const items = () =>
      JSON.stringify(
        f.state().work_items.filter((w) => w.card_id === f.card.id),
      );
    const before = items();
    const producer = old.owner.work_item_id;
    const verifier = old.verifier.work_item_id;
    expect((await post(verifier, body, "anonymous")).status).toBe(401);
    await f.password(TEST_PASSWORD);
    await f.login();
    expect(
      (
        await post(verifier, body, "agent", {
          anonymous: true,
          headers: {
            authorization: `Bearer ${f.token(old.verifier)}`,
            "idempotency-key": "agent",
          },
        })
      ).status,
    ).toBe(401);
    expect((await post(verifier, body, undefined)).status).toBe(400);
    expect((await post(verifier, {}, "empty")).status).toBe(400);
    expect(
      (await post(verifier, { ...body, extra: true }, "strict")).status,
    ).toBe(400);
    // The template primary producer and a producer still under review stay.
    const slot = await post(primary.work_item_id, body, "primary");
    expect(slot.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(slot.json)).toContain("主产出项");
    const reviewed = await post(producer, body, "reviewed");
    expect(reviewed.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(reviewed.json)).toContain(`仍有验证项 ${verifier}`);
    expect(items()).toBe(before);

    const cancelled = await post(verifier, body, "verifier");
    expect(cancelled.status).toBe(200);
    expect(cancelled.json).toMatchObject({
      id: verifier,
      status: "cancelled",
      required: false,
    });
    expect((await post(verifier, body, "verifier")).json).toEqual(
      cancelled.json,
    );
    expect((await post(verifier, body, "again")).status).toBeGreaterThanOrEqual(
      400,
    );
    expect((await post(producer, body, "producer")).status).toBe(200);
    expect(
      f.state().assignments.find((a) => a.id === old.owner.id)?.status,
    ).toBe("released");
    expect(
      f.state().events.filter((e) => e.type === "work_item_cancelled"),
    ).toMatchObject([
      { actor: { kind: "human" }, payload: { work_item_id: verifier } },
      {
        actor: { kind: "human" },
        payload: {
          work_item_id: producer,
          released_assignments: [old.owner.id],
        },
      },
    ]);
  } finally {
    await f.close();
  }
});
