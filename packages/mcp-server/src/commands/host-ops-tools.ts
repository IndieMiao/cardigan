import type {
  HostOpsExecutionTool,
  WorkerInspectionRequest,
} from "@cardigan/domain";
import { z } from "zod";
import { ToolError } from "../errors.js";
import { defineTool, type ToolContext } from "../tools/types.js";
import { id, idempotency_key } from "./schemas.js";

/** Host implementation is injected; MCP never imports host/CLI or touches terminals. */
export interface HostOpsToolOptions {
  readonly hostOps?: {
    inspectWorker(
      context: ToolContext,
      request: WorkerInspectionRequest,
    ): Promise<unknown> | unknown;
    read(context: ToolContext, project?: string): unknown;
    execute(
      context: ToolContext,
      tool:
        | HostOpsExecutionTool
        | "host_ops_recheck_merge"
        | "host_ops_recheck_precheck"
        | "host_ops_stop_assignment"
        | "host_ops_confirm_prompt"
        | "host_ops_stop_orphan_processes",
      params: {
        target_id: string;
        attempt_id?: string;
        action?: "reinspect" | "abandon";
        reason?: string;
        idempotency_key: string;
        context_session_id?: string;
        dispatch_stall_id?: string;
        machine_id?: string;
        ios_simulator_udids?: readonly string[];
        pm_decision_entry_id?: string;
      },
    ): Promise<unknown> | unknown;
  };
}
export function hostOpsTools(options: HostOpsToolOptions = {}) {
  const host = () => {
    if (!options.hostOps)
      throw new ToolError(
        "illegal_transition",
        "Host operations are not configured",
      );
    return options.hostOps;
  };
  const reason = z.string().trim().min(1);
  // C-1063: the card entry (comment or instruction) in which a PM decided to
  // stop the session; the host verifies its author, target and time.
  const pm_decision_entry_id = z
    .string()
    .regex(/^C-[1-9][0-9]*#[1-9][0-9]*$/u)
    .optional();
  const decision = (id: string | undefined) =>
    id === undefined ? {} : { pm_decision_entry_id: id };
  return [
    defineTool({
      name: "host_ops_inspect_worker",
      description:
        "Inspect a numbered session on its registered worker, read-only. Returns bounded, redacted evidence only.",
      input: z.strictObject({
        machine_id: z
          .string()
          .max(64)
          .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u),
        assignment_id: id("assignment"),
        run_id: id("run").optional(),
      }),
      handler: (p, c) => host().inspectWorker(c, p),
    }),
    defineTool({
      name: "host_ops_read_diagnostics",
      description: "Read project session health and pending host operations.",
      input: z.object({ project_id: z.string().min(1).optional() }),
      handler: (p, c) => host().read(c, p.project_id),
    }),
    defineTool({
      name: "host_ops_restart_assignment",
      description:
        "Request an Assignment restart; the host confirms exit before asynchronously queuing a new Run.",
      input: z.object({
        assignment_id: id("assignment"),
        dispatch_stall_id: z.string().min(1).max(200).optional(),
        context_session_id: z.string().min(1).optional(),
        reason,
        idempotency_key,
      }),
      handler: (p, c) =>
        host().execute(c, "host_ops_restart_assignment", {
          target_id: p.assignment_id,
          ...(p.dispatch_stall_id
            ? { dispatch_stall_id: p.dispatch_stall_id }
            : {}),
          ...(p.context_session_id
            ? { context_session_id: p.context_session_id }
            : {}),
          reason: p.reason,
          idempotency_key: p.idempotency_key,
        }),
    }),
    defineTool({
      name: "host_ops_cancel_run",
      description:
        "Cancel a numbered Run. A queued Run that never started is cancelled at once without touching any terminal or live session; a started Run is cancelled after the host confirms terminal exit. With pm_decision_entry_id (a comment or instruction in which a PM or the administrator decided to stop this Assignment, naming its A-n, written after its current session was launched) the session is stopped with it although its Agent is alive: terminal closed, exit confirmed, worktree and branch kept.",
      input: z.object({
        run_id: id("run"),
        reason,
        pm_decision_entry_id,
        idempotency_key,
      }),
      handler: (p, c) =>
        host().execute(c, "host_ops_cancel_run", {
          target_id: p.run_id,
          reason: p.reason,
          ...decision(p.pm_decision_entry_id),
          idempotency_key: p.idempotency_key,
        }),
    }),
    defineTool({
      name: "host_ops_stop_assignment",
      description:
        "Managed stop of a work-item session whose previous turn ended and that is idle (CLI reports done; for Claude Code or Codex, which report no activity, the CLI shows its empty editor; or its Agent CLI is gone), like `cardigan assignment stop`: closes the terminal, confirms the exit and keeps the worktree, branch and queued work. When the terminal is already gone from the runtime (not found), it closes nothing and settles the session only after proving that no process of this launch is left on the worker; a reference whose exit cannot be proven is kept. Never queues a Run. With pm_decision_entry_id (a comment or instruction in which a PM or the administrator decided to stop this Assignment, naming its A-n, written after its current session was launched) a busy session is stopped too: its unfinished Runs are cancelled, the terminal is closed and the exit confirmed; a human stop, pending host operation or role upgrade still keeps it.",
      input: z.object({
        assignment_id: id("assignment"),
        reason,
        pm_decision_entry_id,
        idempotency_key,
      }),
      handler: (p, c) =>
        host().execute(c, "host_ops_stop_assignment", {
          target_id: p.assignment_id,
          reason: p.reason,
          ...decision(p.pm_decision_entry_id),
          idempotency_key: p.idempotency_key,
        }),
    }),
    defineTool({
      name: "host_ops_confirm_prompt",
      description:
        "Answer the confirmation a work-item session's Agent CLI is stopped at, only when the host judges it safe: a Claude Code dangerous-rm prompt whose every rm target is inside the Run's private TMPDIR or worktree, or folder trust for the Assignment's own worktree, with Yes highlighted. The host re-reads the screen right before pressing Enter (no other key) and records the kind, redacted command and screen excerpt on the card. Anything else is refused with the reason; hand it to PM.",
      input: z.object({
        assignment_id: id("assignment"),
        reason,
        idempotency_key,
      }),
      handler: (p, c) =>
        host().execute(c, "host_ops_confirm_prompt", {
          target_id: p.assignment_id,
          reason: p.reason,
          idempotency_key: p.idempotency_key,
        }),
    }),
    defineTool({
      name: "host_ops_stop_orphan_processes",
      description:
        "Stop the processes a released Assignment's Agent sessions left on its worker (cwd, arguments or environment in its run directory, worktree or build checkout, or a descendant of such a process), and on Linux those of an exited session of a live Assignment. The host inspects the worker again first and signals only processes it still attributes to no live Assignment, by PID and start stamp (TERM, then KILL). On a macOS worker it also shuts down the iOS simulators the Assignment's ended Runs booted and deletes those they created (never one booted during a live iOS simulator Run); with machine_id and ios_simulator_udids it shuts down and deletes exactly those simulators of the project account, Assignment optional. Returns what was stopped and what is left, with the simulators handled in ios_simulators.",
      input: z.object({
        assignment_id: id("assignment").optional(),
        machine_id: z
          .string()
          .max(64)
          .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u)
          .optional(),
        ios_simulator_udids: z
          .array(
            z
              .string()
              .regex(
                /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/u,
              ),
          )
          .min(1)
          .max(32)
          .optional(),
        reason,
        idempotency_key,
      }),
      handler: (p, c) =>
        host().execute(c, "host_ops_stop_orphan_processes", {
          target_id: p.assignment_id ?? "",
          reason: p.reason,
          idempotency_key: p.idempotency_key,
          ...(p.machine_id === undefined ? {} : { machine_id: p.machine_id }),
          ...(p.ios_simulator_udids === undefined
            ? {}
            : { ios_simulator_udids: p.ios_simulator_udids }),
        }),
    }),
    defineTool({
      name: "host_ops_recheck_merge",
      description:
        "Requeue a failed or timed-out merge check for the current completion, or run a failed merge execution (a step failure, timeout or restart) again with the same deliveries, reviews and checks.",
      input: z.object({ card_id: id("card"), idempotency_key }),
      handler: (p, c) =>
        host().execute(c, "host_ops_recheck_merge", {
          target_id: p.card_id,
          idempotency_key: p.idempotency_key,
        }),
    }),
    defineTool({
      name: "host_ops_recheck_precheck",
      description:
        "Ask the host to settle a stuck GitHub author precheck: reinspect re-reads its bound GitHub run through the trusted poller (never dispatching a second run); abandon ends it as interrupted after one read-only GitHub lookup, stating the GitHub state it verified or that it could not verify it.",
      input: z.object({
        card_id: id("card"),
        attempt_id: z
          .string()
          .min(1)
          .max(80)
          .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/u),
        action: z.enum(["reinspect", "abandon"]),
        reason,
        idempotency_key,
      }),
      handler: (p, c) =>
        host().execute(c, "host_ops_recheck_precheck", {
          target_id: p.card_id,
          attempt_id: p.attempt_id,
          action: p.action,
          reason: p.reason,
          idempotency_key: p.idempotency_key,
        }),
    }),
    defineTool({
      name: "host_ops_restart_standing_pm",
      description:
        "Request a new session for a numbered standing PM after the host confirms terminal exit.",
      input: z.object({
        assignment_id: id("assignment"),
        dispatch_stall_id: z.string().min(1).max(200).optional(),
        context_session_id: z.string().min(1).optional(),
        reason,
        idempotency_key,
      }),
      handler: (p, c) =>
        host().execute(c, "host_ops_restart_standing_pm", {
          target_id: p.assignment_id,
          ...(p.dispatch_stall_id
            ? { dispatch_stall_id: p.dispatch_stall_id }
            : {}),
          ...(p.context_session_id
            ? { context_session_id: p.context_session_id }
            : {}),
          reason: p.reason,
          idempotency_key: p.idempotency_key,
        }),
    }),
  ];
}
