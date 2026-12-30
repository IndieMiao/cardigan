import { CROSS_PROJECT_LINK_CHANGED } from "@cardigan/domain";
import { describe, expect, test } from "vitest";
import { agent, event, project_id, snapshot } from "./fixtures.js";
import { routeEvent } from "./route.js";

const system = { kind: "system" as const, project_id };
const changed = (
  actor: typeof system | ReturnType<typeof agent> = system,
  payload: Record<string, unknown> = {},
) =>
  event(
    CROSS_PROJECT_LINK_CHANGED,
    {
      card_id: "C-1",
      target: { project_id: "fnk-app", project_code: "FNKA", card_id: "C-5" },
      changes: ["merged"],
      recipient: { kind: "pm_ops" },
      notice: "跨项目关联 FNKA-C-5 已合并（C-1 关联的卡；不影响本卡调度）。",
      ...payload,
    },
    { actor, seq: 7 },
  );

describe("C-1107 cross-project link notices", () => {
  test("a system notice goes to PM Ops on the linking card", () => {
    expect(
      routeEvent({ event: changed(), snapshot: snapshot() }).notifications,
    ).toEqual([
      expect.objectContaining({
        recipient: { kind: "pm_ops" },
        kind: "dependency",
        rule: "C-1107/cross-project link",
        card_id: "C-1",
        summary: expect.stringContaining("FNKA-C-5 已合并"),
      }),
    ]);
  });

  test("a non-system event, another project's system or no notice rings nobody", () => {
    expect(
      routeEvent({ event: changed(agent("A-4")), snapshot: snapshot() })
        .notifications,
    ).toEqual([]);
    expect(
      routeEvent({
        event: changed({ kind: "system", project_id: "fnk-app" }),
        snapshot: snapshot(),
      }).notifications,
    ).toEqual([]);
    expect(
      routeEvent({
        event: changed(system, { notice: undefined }),
        snapshot: snapshot(),
      }).notifications,
    ).toEqual([]);
  });
});
