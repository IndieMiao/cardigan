import {
  HOST_OPS_ROLE_TOOLS,
  STANDING_ROLE_TOOLS,
  standingTools,
} from "@cardigan/domain";
import { expect, test, vi } from "vitest";
import { serverTools } from "./server.js";
import { resolveAttentionTool } from "./tools/resolve-attention.js";
import { visibleTools } from "./tools/types.js";

const names = (assignment: Parameters<typeof visibleTools>[2]) =>
  visibleTools(serverTools({} as never), ["resolve_attention"], assignment).map(
    (t) => t.name,
  );

test("C-1095: resolve_attention is listed for host ops and PM Office only", () => {
  expect(names({ scope: "standing", role_id: "host_ops" })).toEqual([
    "resolve_attention",
  ]);
  expect(
    names({ scope: "standing", role_id: "pm", standing_mode: "office" }),
  ).toEqual(["resolve_attention"]);
  for (const assignment of [
    { scope: "standing", role_id: "pm", standing_mode: "ops" },
    { scope: "standing", role_id: "pm" },
    { scope: "work_item", role_id: "host_ops" },
    { scope: "work_item", role_id: "pm" },
    { scope: "work_item", role_id: "coder" },
  ])
    expect(names(assignment)).toEqual([]);
  // Default scopes: host ops and Office hold it, Ops does not.
  expect(HOST_OPS_ROLE_TOOLS).toContain("resolve_attention");
  expect(standingTools(STANDING_ROLE_TOOLS, "office")).toContain(
    "resolve_attention",
  );
  expect(standingTools(STANDING_ROLE_TOOLS, "ops")).not.toContain(
    "resolve_attention",
  );
});

test("C-1095: the tool validates its input and forwards it to the host", async () => {
  const resolveAttention = vi.fn(() => ({ resolved: 1 }));
  const tool = resolveAttentionTool({ resolveAttention });
  const input = {
    notification_ids: ["ntf_1"],
    reason: "确认无需处理",
    idempotency_key: "k-1",
  };
  expect(tool.input.safeParse(input).success).toBe(true);
  for (const bad of [
    { ...input, notification_ids: [] },
    {
      ...input,
      notification_ids: Array.from({ length: 51 }, (_, i) => `n${i}`),
    },
    { ...input, reason: "  " },
    { ...input, idempotency_key: undefined },
  ])
    expect(tool.input.safeParse(bad).success).toBe(false);
  const context = {} as never;
  expect(await tool.handler(input, context)).toEqual({ resolved: 1 });
  expect(resolveAttention).toHaveBeenCalledWith(context, input);
  await expect(async () =>
    resolveAttentionTool({}).handler(input, context),
  ).rejects.toThrow(/not configured/u);
});
