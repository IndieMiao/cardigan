import { createHash, randomUUID } from "node:crypto";
import {
  type CommandState,
  type Machine,
  needsYouReadPhase,
  type ProjectId,
  workerAgentToolsAction,
} from "@cardigan/domain";
import { loadCommandState } from "@cardigan/mcp-server";
import { memoryVersion, type Store } from "@cardigan/store";

/**
 * C-634: request-clock span over which an unchanged project reuses its clock
 * phase. Data changes always recompute it; only a purely time-driven
 * membership change (a wait passing its threshold) may surface this much later.
 */
export const NEEDS_PHASE_REFRESH_MS = 10_000;

const phases = new WeakMap<
  Store,
  Map<string, { key: string; at: number; phase: string }>
>();

/**
 * C-905: what a needs-you revision takes from command state, computed where the
 * state lives (the project's read worker). The Web thread combines it with the
 * source version it reads itself and with its own host facts, so a version
 * check never waits behind the project's heavy reads. Plain data: it crosses
 * the worker boundary by structured clone.
 */
export interface NeedsVersionInputs {
  /** `needsSourceVersion` when these inputs were computed. */
  readonly source: string | undefined;
  /** Request clock (ms) the clock phase was computed for. */
  readonly at: number;
  readonly phase: string | null;
  /** Open helper upgrade notices and the binding each one shows. */
  readonly bindings: readonly {
    readonly id: string;
    readonly machine: Machine | undefined;
    readonly binding: string;
  }[];
  /** C-599: open agent tools notices and the command each one shows. */
  readonly tools: readonly {
    readonly id: string;
    readonly machine: Machine;
    readonly command: string;
  }[];
}

/**
 * C-905: every committed write to the project's command state or memory moves
 * it; rollbacks do not (they change no row), so any two connections agree.
 * Call inside a read transaction; undefined without command versions.
 */
export function needsSourceVersion(
  store: Store,
  project: ProjectId,
): string | undefined {
  const version = store.commandVersion(project);
  // C-880: owner memory confirmations live outside CommandState.
  return version === undefined
    ? undefined
    : JSON.stringify([version, memoryVersion(store, project)]);
}

/** C-905: the state-derived revision inputs. Call inside a read transaction. */
export function needsVersionInputs(
  store: Store,
  project: ProjectId,
  now: string,
  runtimeGrace?: number,
): NeedsVersionInputs {
  return store.uow.read((tx) =>
    stateInputs(
      store,
      project,
      needsSourceVersion(store, project),
      loadCommandState(tx, project),
      now,
      runtimeGrace,
    ),
  );
}

function stateInputs(
  store: Store,
  project: ProjectId,
  source: string | undefined,
  state: CommandState | undefined,
  now: string | undefined,
  runtimeGrace: number | undefined,
): NeedsVersionInputs {
  const bindings: NeedsVersionInputs["bindings"][number][] = [];
  const tools: NeedsVersionInputs["tools"][number][] = [];
  for (const h of state?.human_actions ?? []) {
    if (h.status !== "open" || !h.terminal) continue;
    const binding = h.helper_upgrade?.binding;
    if (binding)
      bindings.push({
        id: h.id,
        machine: state?.machines?.find(
          (m) => m.id === h.helper_upgrade?.machine_id,
        ),
        binding,
      });
    const action = state && workerAgentToolsAction(state, h);
    const machine =
      action && state?.machines?.find((m) => m.id === action.machine_id);
    if (machine) tools.push({ id: h.id, machine, command: h.terminal.command });
  }
  const at = now === undefined ? Number.NaN : Date.parse(now);
  return {
    source,
    at,
    phase:
      now === undefined || !state
        ? null
        : needsClockPhase(
            store,
            project,
            source && JSON.stringify([source, runtimeGrace ?? null]),
            now,
            () => needsYouReadPhase(state, now, runtimeGrace),
          ),
    bindings,
    tools,
  };
}

/**
 * The opaque revision. A private binding can change without a SQLite
 * revision, so the visible notices are evaluated per poll; process and
 * release changes already have a boot epoch in `context`.
 */
export function needsRevision(
  project: ProjectId,
  source: string | undefined,
  context: string,
  visibleBindings: readonly string[] | undefined,
  toolsVisible: readonly string[] | undefined,
  phase: string | null,
): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        project,
        source ?? randomUUID(),
        context,
        visibleBindings,
        toolsVisible ?? null,
        phase,
      ]),
    )
    .digest("hex");
}

/** Notices whose shown binding / tools command is still the current one. */
export function visibleNotices(
  project: ProjectId,
  inputs: Pick<NeedsVersionInputs, "bindings" | "tools">,
  currentBinding?: (
    project: string,
    machine: Machine | undefined,
  ) => string | null,
  currentToolsCommand?: (
    project: string,
    machine: Machine,
  ) => string | undefined,
): { bindings?: string[]; tools?: string[] } {
  return {
    ...(currentBinding
      ? {
          bindings: inputs.bindings
            .filter((b) => currentBinding(project, b.machine) === b.binding)
            .map((b) => b.id),
        }
      : {}),
    ...(currentToolsCommand
      ? {
          tools: inputs.tools
            .filter(
              (t) => currentToolsCommand(project, t.machine) === t.command,
            )
            .map((t) => t.id),
        }
      : {}),
  };
}

/** Incremental source and discrete clock membership; no full page or write authority. */
export function readNeedsVersion(
  store: Store,
  project: ProjectId,
  context: string,
  now?: string,
  runtimeGrace?: number,
  currentBinding?: (
    project: string,
    machine: Machine | undefined,
  ) => string | null,
  /** C-599: the attachment tools command the current binding/release/route give. */
  currentToolsCommand?: (
    project: string,
    machine: Machine,
  ) => string | undefined,
): string {
  return store.uow.read((tx) => {
    const state =
      now !== undefined || currentBinding || currentToolsCommand
        ? loadCommandState(tx, project)
        : undefined;
    const source = needsSourceVersion(store, project);
    const inputs = stateInputs(
      store,
      project,
      source,
      state,
      now,
      runtimeGrace,
    );
    const visible = visibleNotices(
      project,
      inputs,
      currentBinding,
      currentToolsCommand,
    );
    return needsRevision(
      project,
      source,
      context,
      visible.bindings,
      visible.tools,
      inputs.phase,
    );
  });
}

/** The phase only moves with data (the snapshot version) or with the clock. */
export function needsClockPhase(
  store: Store,
  project: ProjectId,
  version: string | undefined,
  now: string,
  compute: () => string,
): string {
  const at = Date.parse(now);
  if (version === undefined || !Number.isFinite(at)) return compute();
  let byProject = phases.get(store);
  if (!byProject) {
    byProject = new Map();
    phases.set(store, byProject);
  }
  const cached = byProject.get(project);
  if (
    cached?.key === version &&
    at >= cached.at &&
    at - cached.at < NEEDS_PHASE_REFRESH_MS
  )
    return cached.phase;
  const phase = compute();
  byProject.set(project, { key: version, at, phase });
  return phase;
}
