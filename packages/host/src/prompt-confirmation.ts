import { posix } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  type Assignment,
  type Clock,
  type CommandState,
  type ProjectId,
  type Run,
  type RuntimeRef,
  type RuntimeResult,
  runsOf,
} from "@cardigan/domain";
import { loadCommandState } from "@cardigan/mcp-server";
import { type ExecutionConfig, executionPaths } from "@cardigan/runtime-herdr";
import type { Store } from "@cardigan/store";
import {
  type AgentConfirmationView,
  agentConfirmation,
  confirmationSafety,
  confirmationView,
} from "./agent-confirmation.js";
import { tryHostOpsLock } from "./host-ops-lock.js";
import { sessionHarness } from "./idle-prompt.js";

type Identity = { project_id: string; assignment_id: string };
/** C-852: the runtime calls this feature needs (HerdrRuntime / RuntimeTargets). */
export interface PromptRuntime {
  agentScreen?(
    ref: RuntimeRef,
    identity: Identity,
  ): Promise<RuntimeResult<string>>;
  pressAgentEnter?(
    ref: RuntimeRef,
    identity: Identity,
    accept: (screen: string) => boolean,
  ): Promise<RuntimeResult<{ pressed: boolean }>>;
}

export const PROMPT_CONFIRMATION_EVENT = "host_ops_prompt_confirmation";
/** No MCP activity for this long before a diagnostics read looks at the screen. */
export const DEFAULT_PROMPT_SCAN_AFTER_MS = 2 * 60_000;
const OPEN_RUN: readonly Run["status"][] = [
  "dispatched",
  "acked",
  "running",
  "unknown",
];

/** The started, unfinished Run on this Assignment's session. */
function openRun(state: CommandState, a: Assignment) {
  return runsOf(state.runs, a.id).findLast(
    (r) => !!r.started_at && OPEN_RUN.includes(r.status),
  );
}

/** C-860: the host's execution config for a machine, or undefined. */
export type PromptExecution = (
  machine: Assignment["machine_id"],
) => ExecutionConfig | undefined;

/** C-860: `<worker root>/runs/<project>/<A>/temporary`, the worker TMPDIR. */
function runTemporary(
  project: ProjectId,
  a: Assignment,
  execution?: PromptExecution,
) {
  try {
    const config = execution?.(a.machine_id);
    return config
      ? posix.join(executionPaths(config, project, a.id).runDir, "temporary")
      : null;
  } catch {
    return null;
  }
}

function roots(project: ProjectId, a: Assignment, execution?: PromptExecution) {
  return {
    assignment_id: a.id,
    worktree: a.worktree_path ?? a.runtime_ref?.worktree_path ?? null,
    session_run: a.runtime_ref?.launch_generation?.run_id ?? null,
    run_temporary: runTemporary(project, a, execution),
  };
}

export type ObservedPrompt =
  | {
      readonly confirmation: AgentConfirmationView;
      readonly safe: boolean;
      readonly unsafe_reason?: string;
    }
  | {
      readonly confirmation: null;
      readonly unavailable?: "screen_unreadable" | "no_session";
    };

/**
 * C-852: what the bound CLI's screen shows, for diagnostics: the kind of
 * confirmation and its command as shown (redacted), or null.
 */
export async function observePrompt(
  runtime: PromptRuntime,
  project: ProjectId,
  a: Assignment,
  execution?: PromptExecution,
): Promise<ObservedPrompt> {
  const ref = a.runtime_ref;
  if (!ref || !runtime.agentScreen)
    return { confirmation: null, unavailable: "no_session" };
  const read = await runtime
    .agentScreen(ref, { project_id: project, assignment_id: a.id })
    .catch(() => undefined);
  if (!read?.ok)
    return { confirmation: null, unavailable: "screen_unreadable" };
  const found = agentConfirmation(read.value);
  if (!found) return { confirmation: null };
  const verdict = confirmationSafety(found, roots(project, a, execution));
  return {
    confirmation: confirmationView(read.value, found),
    safe: verdict.safe,
    ...(verdict.safe ? {} : { unsafe_reason: verdict.reason }),
  };
}

/**
 * C-852: sessions a diagnostics read should look at: managed, active, on a
 * Claude Code or Codex session with a started unfinished Run and no MCP
 * activity for `afterMs`.
 */
export function promptScanTargets(
  state: CommandState,
  now: string,
  afterMs = DEFAULT_PROMPT_SCAN_AFTER_MS,
) {
  const at = Date.parse(now);
  return state.assignments.filter((a) => {
    if (a.status !== "active" || a.external || !a.runtime_ref) return false;
    const harness = sessionHarness(state, a);
    if (harness !== "claude-code" && harness !== "codex") return false;
    const run = openRun(state, a);
    if (!run) return false;
    const last = Math.max(
      ...[run.started_at, run.heartbeat_at, a.last_mcp_activity_at].flatMap(
        (t) => (t && Number.isFinite(Date.parse(t)) ? [Date.parse(t)] : []),
      ),
    );
    return at - last >= afterMs;
  });
}

export type PromptConfirmOutcome =
  | {
      readonly outcome: "confirmed";
      readonly confirmation: AgentConfirmationView;
      readonly run_id: Run["id"];
    }
  | {
      readonly outcome: "refused";
      readonly reason: string;
      readonly confirmation?: AgentConfirmationView;
      readonly run_id?: Run["id"];
    };

/**
 * C-852: a host operator's controlled answer to a confirmation the Agent CLI
 * is stopped at. Enter is pressed only when the screen shows a confirmation
 * `confirmationSafety` accepts (a Claude Code dangerous rm whose every target
 * is inside the Run's private TMPDIR or worktree, or trust for the own
 * worktree), and only if a fresh read right before the key still shows the
 * very same confirmation. Every outcome with a confirmation on screen is
 * recorded on the card with the redacted command and screen excerpt.
 */
export async function confirmSessionPrompt(
  store: Store,
  project: ProjectId,
  a: Assignment,
  runtime: PromptRuntime,
  clock: Clock,
  request: { readonly requested_by: string; readonly reason: string },
  execution?: PromptExecution,
): Promise<PromptConfirmOutcome> {
  const refuse = (reason: string): PromptConfirmOutcome => ({
    outcome: "refused",
    reason,
  });
  const ref = a.runtime_ref;
  if (!ref || !runtime.agentScreen || !runtime.pressAgentEnter)
    return refuse("no_session");
  if (a.scope !== "work_item" || a.external) return refuse("not_managed");
  const unlock = await tryHostOpsLock(store, project, a.id);
  if (!unlock) return refuse("locked");
  try {
    const current = () =>
      store.uow.read((tx) => {
        const state = loadCommandState(tx, project);
        const owner = state.assignments.find((v) => v.id === a.id);
        if (
          owner?.status !== "active" ||
          !isDeepStrictEqual(owner.runtime_ref, ref)
        )
          return { reason: "session_changed" } as const;
        const run = openRun(state, owner);
        if (!run) return { reason: "run_not_started" } as const;
        return { state, owner, run } as const;
      });
    const before = current();
    if ("reason" in before) return refuse(before.reason);
    const identity = { project_id: project, assignment_id: a.id };
    const read = await runtime
      .agentScreen(ref, identity)
      .catch(() => undefined);
    if (!read?.ok) return refuse("screen_unreadable");
    const found = agentConfirmation(read.value);
    if (!found) return refuse("no_confirmation");
    const view = confirmationView(read.value, found);
    const record = (outcome: "confirmed" | "refused", reason?: string) =>
      store.uow.run((tx) => {
        const state = loadCommandState(tx, project);
        const owner = state.assignments.find((v) => v.id === a.id);
        const card =
          owner?.scope === "work_item"
            ? state.work_items.find((w) => w.id === owner.work_item_id)?.card_id
            : undefined;
        tx.events.append(project, {
          id: tx.ids.nextEventId(),
          seq: tx.ids.nextEventSequence(project),
          ...(card ? { card_id: card } : {}),
          actor: { kind: "system", project_id: project },
          type: PROMPT_CONFIRMATION_EVENT,
          created_at: clock.now(),
          payload: {
            assignment_id: a.id,
            run_id: before.run.id,
            requested_by: request.requested_by,
            request_reason: request.reason,
            outcome,
            ...(reason ? { reason } : {}),
            kind: view.kind,
            command: view.command,
            selected: view.selected,
            excerpt: [...view.excerpt],
          },
        });
      });
    const verdict = confirmationSafety(
      found,
      roots(project, before.owner, execution),
    );
    const refusedWith = (reason: string): PromptConfirmOutcome => {
      record("refused", reason);
      return {
        outcome: "refused",
        reason,
        confirmation: view,
        run_id: before.run.id,
      };
    };
    if (!verdict.safe) return refusedWith(verdict.reason);
    const checked = current();
    if ("reason" in checked) return refuse(checked.reason);
    if (checked.run.id !== before.run.id) return refuse("session_changed");
    const same = (screen: string) => {
      const again = agentConfirmation(screen);
      return (
        !!again &&
        again.kind === found.kind &&
        again.raw === found.raw &&
        again.selected === found.selected &&
        confirmationSafety(again, roots(project, checked.owner, execution)).safe
      );
    };
    const pressed = await runtime
      .pressAgentEnter(ref, identity, same)
      .catch(() => undefined);
    if (!pressed?.ok) return refusedWith("key_failed");
    if (!pressed.value.pressed) return refusedWith("screen_changed");
    record("confirmed");
    return { outcome: "confirmed", confirmation: view, run_id: before.run.id };
  } finally {
    await unlock();
  }
}
