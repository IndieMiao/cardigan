import type { ProbeInput } from "@cardigan/domain";
import { z } from "zod";
import { ToolError } from "../errors.js";
import { defineTool, type ToolContext } from "./types.js";

export interface ProbeToolOptions {
  readonly probeHost?: {
    execute(context: ToolContext, input: ProbeInput): Promise<unknown>;
    /** C-1100: whether the project has a smoke probe this host can run. */
    available?(project: string): boolean;
  };
}
/** C-1100: an integration card without any runnable smoke probe can never deliver. */
export const INTEGRATION_WITHOUT_PROBE =
  "本项目没有可用的集成冒烟探针，集成卡的交付必然被拒；请改用 dev 模板开卡，或先请主机运维在 probes.yaml 为本项目配置探针";
export function integrationProbeAvailable(
  options: ProbeToolOptions,
  project: string,
): boolean {
  if (!options.probeHost) return false;
  try {
    return options.probeHost.available?.(project) ?? true;
  } catch {
    return false;
  }
}
export function runProbeTool(options: ProbeToolOptions) {
  return defineTool({
    name: "run_probe",
    description:
      "Run a configured sandbox probe for your current task. No commands, paths, credentials or external run IDs are accepted. Poll status for host-generated evidence and cleanup confirmation.",
    input: z
      .object({
        probe: z.enum(["github", "config", "ssh"]),
        operation: z.enum(["smoke", "status", "cancel", "cleanup"]),
        parameters: z
          .object({ probe_run_id: z.string().regex(/^[a-f0-9]{32}$/u) })
          .strict()
          .optional(),
        idempotency_key: z.string().min(1).max(128),
      })
      .strict(),
    handler: async (input, context) => {
      if (!options.probeHost)
        throw new ToolError("illegal_transition", "集成探针未配置");
      try {
        return await options.probeHost.execute(context, input);
      } catch (error) {
        if (error instanceof ToolError) throw error;
        throw new ToolError(
          "validation_failed",
          "探针请求失败，请核对当前身份、主机配置及任务状态",
        );
      }
    },
  });
}
