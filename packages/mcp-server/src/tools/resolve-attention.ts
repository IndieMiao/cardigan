import { z } from "zod";
import { idempotency_key } from "../commands/schemas.js";
import { ToolError } from "../errors.js";
import { defineTool, type ToolContext } from "./types.js";

export interface ResolveAttentionParams {
  readonly notification_ids: readonly string[];
  readonly reason: string;
  readonly idempotency_key: string;
}

/** C-1095: the host owns the inbox; MCP only validates and forwards. */
export interface ResolveAttentionToolOptions {
  readonly resolveAttention?: (
    context: ToolContext,
    params: ResolveAttentionParams,
  ) => unknown;
}

export const RESOLVE_ATTENTION_MAX = 50;

export function resolveAttentionTool(options: ResolveAttentionToolOptions) {
  return defineTool({
    name: "resolve_attention",
    description:
      "Close needs_attention notifications (the `escalated` rows of host_ops_read_diagnostics) you confirmed need nothing, with your reason. Host ops and PM Office only. Rows that can still ring (pending, belled, delivery_failed) are refused; nobody's ACK cursor moves. The host records them on a stale_attention_resolved project event.",
    input: z.object({
      notification_ids: z
        .array(z.string().min(1).max(64))
        .min(1)
        .max(RESOLVE_ATTENTION_MAX),
      reason: z.string().trim().min(1).max(500),
      idempotency_key,
    }),
    handler: (p, c) => {
      if (!options.resolveAttention)
        throw new ToolError(
          "illegal_transition",
          "Resolving notifications is not configured",
        );
      return options.resolveAttention(c, p);
    },
  });
}
