import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { rmdir } from "node:fs/promises";
import { dirname } from "node:path";
import {
  type AssignmentId,
  type CommandState,
  hostOpsPending,
} from "@cardigan/domain";
import {
  agentProcessCommand,
  type ExecutionConfig,
  executionPaths,
} from "@cardigan/runtime-herdr";

/** C-743 defaults; the host may override them (`CARDIGAN_RUN_DIR_RETENTION_*`). */
export const DEFAULT_RUN_DIR_RETENTION_DAYS = 3;

const helper = new URL("../src/run-dir-retention.py", import.meta.url);
const assignmentName = /^A-[1-9][0-9]*$/u;
const finished = new Set(["completed", "failed", "cancelled"]);

/**
 * C-935: why a released Assignment's run directory (or its `temporary`) is
 * still kept. `released_recently`: inside the retention or grace period;
 * `terminal_unconfirmed`: its terminal exit is not confirmed
 * (`runtime_ref`); `run_unfinished`: a Run of it has not finished;
 * `human_action`: an open human action names it or its work (whole run
 * directories only); `host_ops`: a host operation on it is pending;
 * `kept_by_card`: PM named its card for keeping (`keep_run_dirs`).
 */
export type RunDirHold =
  | "released_recently"
  | "terminal_unconfirmed"
  | "run_unfinished"
  | "human_action"
  | "host_ops"
  | "kept_by_card";

/**
 * Released Assignments whose run directory may go, grouped by machine. Never
 * an active Assignment, an unconfirmed terminal exit (`runtime_ref`), an
 * unfinished Run, pending host operations, an open human action naming its
 * work, or a card PM named for keeping (`keep_run_dirs`).
 */
export function reclaimableRunDirectories(
  s: CommandState,
  days: number,
  now: number,
): Map<string, string[]> {
  return byMachine(
    runDirHolds(s, now - days * 86_400_000, { humanActions: "all" }),
  );
}

/**
 * C-935: released Assignments whose run `temporary` may go, grouped by
 * machine: released at least `graceMs` ago, terminal exit confirmed, no
 * unfinished Run, no pending host operation and not kept by its card. An
 * open human action holds this scratch directory only when its text points
 * into it (a `runs/<project>/<A>` path, or TMPDIR / `temporary` for its own
 * requester): the rest of the run directory stays for it anyway. Whether a
 * process still uses the directory is checked on the machine itself, right
 * before removal.
 */
export function reclaimableRunTemporaries(
  s: CommandState,
  graceMs: number,
  now: number,
): Map<string, string[]> {
  return byMachine(runTemporaryHolds(s, graceMs, now));
}

/** C-935: every released Assignment and what still holds its run directory. */
export function runDirectoryHolds(s: CommandState, days: number, now: number) {
  return runDirHolds(s, now - days * 86_400_000, { humanActions: "all" });
}

/** C-935: every released Assignment and what still holds its `temporary`. */
export function runTemporaryHolds(
  s: CommandState,
  graceMs: number,
  now: number,
) {
  return runDirHolds(s, now - graceMs, { humanActions: "referencing" });
}

/** `…/runs/<project>/<A>/…`: an Assignment's run directory named in text. */
const RUN_PATH =
  /\/runs\/[A-Za-z0-9_][A-Za-z0-9._-]*\/(A-[1-9][0-9]*)(?![0-9])/gu;
/** The requester's own scratch directory, however it is spelled. */
const SCRATCH = /TMPDIR|\/temporary(?![A-Za-z0-9_-])/u;

/**
 * C-935: Assignments whose `temporary` an open human action may need: any
 * run directory its text names, and its requester's (and requesting Run's
 * owner's) when the text mentions TMPDIR or a `temporary` path.
 */
function referencedRunDirectories(
  action: CommandState["human_actions"][number],
  requesters: readonly string[],
) {
  const text = [
    action.instructions,
    action.why_human,
    action.expected_return,
    action.terminal?.command ?? "",
  ].join("\n");
  const out = new Set<string>();
  for (const match of text.matchAll(RUN_PATH)) if (match[1]) out.add(match[1]);
  if (SCRATCH.test(text)) for (const id of requesters) out.add(id);
  return out;
}

function byMachine(
  holds: ReadonlyMap<string, { machine_id: string; hold?: RunDirHold }>,
) {
  const out = new Map<string, string[]>();
  for (const [id, { machine_id, hold }] of holds) {
    if (hold) continue;
    const list = out.get(machine_id) ?? [];
    list.push(id);
    out.set(machine_id, list);
  }
  return out;
}

function runDirHolds(
  s: CommandState,
  cutoff: number,
  options: {
    /**
     * `all`: any open human action naming the Assignment or its work holds
     * it (whole run directories); `referencing`: only one whose text points
     * into its run directory (C-935 temporaries).
     */
    readonly humanActions: "all" | "referencing";
  },
) {
  const running = new Set<string>(
    s.runs.filter((r) => !finished.has(r.status)).map((r) => r.assignment_id),
  );
  const runOwner = new Map<string, string>(
    s.runs.map((r) => [r.id, r.assignment_id]),
  );
  const open = new Set<string>(
    s.human_actions.filter((h) => h.status === "open").map((h) => h.id),
  );
  const namedWork = new Set<string>();
  const named = new Set<string>();
  const requesters = new Map<string, string[]>();
  for (const e of s.events) {
    if (e.type !== "human_action_requested") continue;
    const p = e.payload as {
      human_action_id?: string;
      assignment_id?: string;
      run_id?: string;
      preparation_run_id?: string;
    } | null;
    if (!p?.human_action_id || !open.has(p.human_action_id)) continue;
    const owner = runOwner.get(p.run_id ?? p.preparation_run_id ?? "");
    const ids = [p.assignment_id, owner].filter((v): v is string => !!v);
    requesters.set(p.human_action_id, [
      ...(requesters.get(p.human_action_id) ?? []),
      ...ids,
    ]);
  }
  const referenced = new Set<string>();
  for (const h of s.human_actions) {
    if (!open.has(h.id)) continue;
    const by = requesters.get(h.id) ?? [];
    const author = /^assignment:(A-[1-9][0-9]*)$/u.exec(h.requested_by)?.[1];
    for (const id of referencedRunDirectories(h, author ? [...by, author] : by))
      referenced.add(id);
    for (const w of [
      ...h.blocked_work_items,
      ...(h.follow_up_work_items ?? []),
    ])
      namedWork.add(w);
    if (h.host_assignment_id) named.add(h.host_assignment_id);
    for (const id of by) named.add(id);
  }
  const kept = new Set(
    s.cards.filter((c) => c.keep_run_dirs).map((c) => String(c.id)),
  );
  const cardOf = new Map(
    s.work_items.map((w) => [String(w.id), String(w.card_id)]),
  );
  const out = new Map<string, { machine_id: string; hold?: RunDirHold }>();
  for (const a of s.assignments) {
    const released = Date.parse(a.released_at ?? "");
    const work = a.work_item_id ? String(a.work_item_id) : undefined;
    if (
      a.status !== "released" ||
      !assignmentName.test(a.id) ||
      !Number.isFinite(released)
    )
      continue;
    const hold: RunDirHold | undefined =
      released >= cutoff
        ? "released_recently"
        : a.runtime_ref
          ? "terminal_unconfirmed"
          : running.has(a.id)
            ? "run_unfinished"
            : hostOpsPending(s.events, a.id as AssignmentId)
              ? "host_ops"
              : work !== undefined && kept.has(cardOf.get(work) ?? "")
                ? "kept_by_card"
                : (
                      options.humanActions === "all"
                        ? named.has(a.id) ||
                          (work !== undefined && namedWork.has(work))
                        : referenced.has(a.id)
                    )
                  ? "human_action"
                  : undefined;
    out.set(a.id, { machine_id: a.machine_id, ...(hold ? { hold } : {}) });
  }
  return out;
}

export interface RunDirResult {
  readonly name: string;
  /**
   * C-935: `in_use` (a process still uses the run directory) and `absent`
   * (no `temporary` there) only answer a `part: "temporary"` request.
   */
  readonly state:
    | "removed"
    | "emptied"
    | "partial"
    | "skipped"
    | "preview"
    | "in_use"
    | "absent";
  readonly freed_bytes: number;
}
export interface RunDirReply {
  readonly results: readonly RunDirResult[];
  readonly complete: boolean;
}
const states = new Set([
  "removed",
  "emptied",
  "partial",
  "skipped",
  "preview",
  "in_use",
  "absent",
]);

function parse(text: string, asked: ReadonlySet<string>): RunDirReply {
  const reply = JSON.parse(text) as RunDirReply;
  if (
    !reply ||
    typeof reply.complete !== "boolean" ||
    !Array.isArray(reply.results) ||
    !reply.results.every(
      (r) =>
        r &&
        Object.keys(r).sort().join() === "freed_bytes,name,state" &&
        typeof r.name === "string" &&
        asked.has(r.name) &&
        states.has(r.state) &&
        Number.isSafeInteger(r.freed_bytes) &&
        r.freed_bytes >= 0,
    ) ||
    new Set(reply.results.map((r) => r.name)).size !== reply.results.length
  )
    throw new Error("Invalid run directory reply");
  return reply;
}

export type RunDirCommand = (
  file: string,
  args: readonly string[],
  input: string,
  timeoutMs: number,
) => Promise<string>;
export const executeRunDirCommand: RunDirCommand = (
  file,
  args,
  input,
  timeoutMs,
) =>
  new Promise((resolve, reject) => {
    const child = execFile(
      file,
      args,
      {
        cwd: "/",
        env: { PATH: "/usr/bin:/bin" },
        timeout: timeoutMs,
        killSignal: "SIGKILL",
        maxBuffer: 16 * 1024 * 1024,
      },
      // Never forward SSH or Python diagnostics: they could name private paths.
      (error, stdout) =>
        error
          ? reject(new Error("Run directory worker unavailable"))
          : resolve(stdout),
    );
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
  });

/** Run the helper as the account that wrote the run directories. */
async function helperCommand(
  execution: ExecutionConfig,
  source: string,
  agentCommand: typeof agentProcessCommand = agentProcessCommand,
) {
  if (execution.mode !== "agent-ssh")
    return { file: "/usr/bin/python3", args: ["-I", "-B", "-c", source] };
  return agentCommand(execution, [
    execution.fileHelper?.python ?? "/usr/bin/python3",
    "-I",
    "-B",
    "-c",
    source,
  ]);
}
const runsRoot = (execution: ExecutionConfig, project: string) =>
  dirname(executionPaths(execution, project, "A-1").runDir);

/**
 * Remove the named run directories on one machine. The removal runs as the
 * account that wrote them (the Agent account through its SSH path); on the
 * control host's own agent machine the host account then removes what it
 * owns, including the protected leaf itself.
 *
 * C-935: with `part: "temporary"` only each run directory's `temporary` goes
 * (session records and logs stay), and with `inUse` a run directory any
 * process on the machine still uses is answered `in_use` and left alone.
 */
export async function reclaimRunDirectories(
  execution: ExecutionConfig,
  project: string,
  names: readonly string[],
  options: {
    readonly budgetMs?: number;
    readonly preview?: boolean;
    /** The leaf's parent is host-owned: true for the control host's machine. */
    readonly hostOwnsParent?: boolean;
    /** C-935: remove only this part of each run directory. */
    readonly part?: "temporary";
    /** C-935: leave run directories a process still uses. */
    readonly inUse?: boolean;
    readonly run?: RunDirCommand;
    /** Tests only: how the Agent account's command line is built. */
    readonly agentCommand?: typeof agentProcessCommand;
  } = {},
): Promise<RunDirReply> {
  const valid = names.filter((n) => assignmentName.test(n));
  if (!valid.length) return { results: [], complete: true };
  const root = runsRoot(execution, project);
  const budget = options.budgetMs ?? 60_000;
  const run = options.run ?? executeRunDirCommand;
  const source = readFileSync(helper, "utf8");
  const request = (subset: readonly string[]) =>
    JSON.stringify({
      root,
      names: subset,
      budget_ms: budget,
      preview: options.preview === true,
      ...(options.part ? { part: options.part } : {}),
      ...(options.inUse ? { in_use: true } : {}),
    });
  const local = async (subset: readonly string[]) =>
    parse(
      await run(
        "/usr/bin/python3",
        ["-I", "-B", "-c", source],
        request(subset),
        budget + 30_000,
      ),
      new Set(subset),
    );
  if (execution.mode !== "agent-ssh") return local(valid);
  const command = await helperCommand(execution, source, options.agentCommand);
  const first = parse(
    await run(command.file, command.args, request(valid), budget + 30_000),
    new Set(valid),
  );
  if (!options.hostOwnsParent || options.preview) return first;
  // Host-written launch files and the 2770 leaf itself belong to the host.
  const rest = first.results
    .filter((r) => r.state === "emptied" || r.state === "partial")
    .map((r) => r.name);
  if (!rest.length) return first;
  const second = new Map(
    (await local(rest)).results.map((r) => [r.name, r] as const),
  );
  const leaf = (name: string) =>
    options.part ? `${root}/${name}/${options.part}` : `${root}/${name}`;
  const results = await Promise.all(
    first.results.map(async (r): Promise<RunDirResult> => {
      const again = second.get(r.name);
      if (!again) return r;
      const freed_bytes = r.freed_bytes + again.freed_bytes;
      if (again.state === "emptied")
        try {
          await rmdir(leaf(r.name));
          return { name: r.name, state: "removed", freed_bytes };
        } catch {
          return { name: r.name, state: "emptied", freed_bytes };
        }
      return { name: r.name, state: again.state, freed_bytes };
    }),
  );
  return { results, complete: first.complete };
}

/** C-935: one Assignment's run directory and the `temporary` inside it. */
export interface RunDirUsage {
  readonly name: string;
  readonly bytes: number;
  readonly temporary_bytes: number;
}
export interface RunDirMeasurement {
  /** Assignment-named run directories, in Assignment order. */
  readonly usage: readonly RunDirUsage[];
  /** Everything under `runs/<project>`, measured entries only. */
  readonly total_bytes: number;
  /** False when the budget ran out: the rest was not measured. */
  readonly complete: boolean;
}

/**
 * C-935: allocated bytes of each run directory of the project on one machine
 * and of its `temporary`, as the account that wrote them sees them. Only
 * names and counts come back.
 */
export async function measureRunDirectories(
  execution: ExecutionConfig,
  project: string,
  options: {
    readonly budgetMs?: number;
    readonly run?: RunDirCommand;
    /** Tests only: how the Agent account's command line is built. */
    readonly agentCommand?: typeof agentProcessCommand;
  } = {},
): Promise<RunDirMeasurement> {
  const budget = options.budgetMs ?? 60_000;
  const command = await helperCommand(
    execution,
    readFileSync(helper, "utf8"),
    options.agentCommand,
  );
  const text = await (options.run ?? executeRunDirCommand)(
    command.file,
    command.args,
    JSON.stringify({
      action: "measure",
      root: runsRoot(execution, project),
      budget_ms: budget,
    }),
    budget + 30_000,
  );
  const reply = JSON.parse(text) as {
    usage?: unknown;
    total_bytes?: unknown;
    complete?: unknown;
  };
  const bytes = (v: unknown): v is number =>
    typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
  const usage = Array.isArray(reply?.usage) ? reply.usage : undefined;
  if (
    !usage ||
    !bytes(reply.total_bytes) ||
    typeof reply.complete !== "boolean" ||
    !usage.every(
      (u: unknown) =>
        Array.isArray(u) &&
        u.length === 3 &&
        typeof u[0] === "string" &&
        assignmentName.test(u[0]) &&
        bytes(u[1]) &&
        bytes(u[2]) &&
        u[2] <= u[1],
    ) ||
    new Set(usage.map((u: unknown[]) => u[0])).size !== usage.length
  )
    throw new Error("Invalid run directory usage reply");
  return {
    usage: (usage as [string, number, number][]).map(
      ([name, total, temporary]) => ({
        name,
        bytes: total,
        temporary_bytes: temporary,
      }),
    ),
    total_bytes: reply.total_bytes,
    complete: reply.complete,
  };
}
