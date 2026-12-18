import type { CommandState } from "./commands/core.js";
import type { Event } from "./entities.js";
import { eventsOfType } from "./event-index.js";
import type { Harness } from "./harness.js";
import type { AssignmentId, CardId, EventId, RunId } from "./ids.js";

/**
 * C-821: a model service outage seen by the sessions themselves. A session
 * that went quiet while its own terminal shows a model API error (5xx,
 * "No available accounts", overloaded, 429) joins the one open outage of its
 * provider. The host probes the provider with a minimal model request; once
 * it answers, every session still stopped on that error gets one resume
 * message. Facts live in events only:
 *
 * - `upstream_outage_started` (project stream): one per provider and outage.
 * - `upstream_outage_session_added` (card stream): one per stopped Run.
 * - `upstream_outage_resolved` (project stream): the probe answered.
 * - `upstream_outage_resume` (card stream): the one resume attempt per Run.
 * - `upstream_outage_reminded` (project stream): the single Needs You reminder.
 * - `upstream_outage_trial` (card stream): C-1014, a trial resume sent to one
 *   stopped session while no probe endpoint can be derived; the session
 *   working again counts as the outage's recovery.
 *
 * C-842: a session stopped on a dropped connection ("Connection lost
 * mid-response", C-1030 "The response stopped arriving", "stream
 * disconnected") at its empty editor joins the same
 * flow with `error: "disconnect"`: Claude Code does not retry it on its own,
 * so the provider is probed and the session gets one resume message. Unlike
 * an outage a Run may come back for another disconnect, at most
 * `disconnect_resume_limit` times; after that the inactivity flow applies.
 */
export interface UpstreamOutagePolicy {
  /** Between two recovery probes of one provider. */
  readonly probe_interval_ms: number;
  /** How long an outage may last before the single Needs You reminder. */
  readonly remind_after_ms: number;
  /** After recovery, how long a stopped session stays reserved for its resume. */
  readonly resume_window_ms: number;
  /** C-842: resume messages one Run may get for dropped connections. */
  readonly disconnect_resume_limit: number;
  /**
   * C-1014: without a probe endpoint, between two trial resumes sent to one
   * stopped session; the first is due this long after the outage started.
   */
  readonly trial_resume_interval_ms: number;
  /**
   * C-1030: resume messages client recovery (C-842) may send one Run in
   * place. Each one after the first needs verified progress after the one
   * before; past the limit host ops takes over.
   */
  readonly client_resume_limit: number;
  /**
   * C-1030: how long client recovery waits for the resumed session's first
   * new progress before handing it to host ops. A resumed turn may think for
   * over a minute before its first output (R-15388: 61 s).
   */
  readonly client_progress_wait_ms: number;
}
export const DEFAULT_UPSTREAM_OUTAGE_POLICY: UpstreamOutagePolicy = {
  probe_interval_ms: 60_000,
  remind_after_ms: 30 * 60_000,
  resume_window_ms: 10 * 60_000,
  disconnect_resume_limit: 2,
  trial_resume_interval_ms: 10 * 60_000,
  client_resume_limit: 3,
  client_progress_wait_ms: 5 * 60_000,
};

/** The policy with the configured values over the defaults. */
export function resolveUpstreamOutagePolicy(
  set:
    | { readonly [K in keyof UpstreamOutagePolicy]?: number | undefined }
    | undefined,
): UpstreamOutagePolicy {
  const d = DEFAULT_UPSTREAM_OUTAGE_POLICY;
  return {
    probe_interval_ms: set?.probe_interval_ms ?? d.probe_interval_ms,
    remind_after_ms: set?.remind_after_ms ?? d.remind_after_ms,
    resume_window_ms: set?.resume_window_ms ?? d.resume_window_ms,
    disconnect_resume_limit:
      set?.disconnect_resume_limit ?? d.disconnect_resume_limit,
    trial_resume_interval_ms:
      set?.trial_resume_interval_ms ?? d.trial_resume_interval_ms,
    client_resume_limit: set?.client_resume_limit ?? d.client_resume_limit,
    client_progress_wait_ms:
      set?.client_progress_wait_ms ?? d.client_progress_wait_ms,
  };
}

/**
 * The model API error a session stopped on: an outage of the service (5xx,
 * 429, "No available accounts", overloaded) or (C-842) a dropped connection.
 */
export type UpstreamApiError = "outage" | "disconnect";

export type UpstreamOutageResumeResult =
  /** Claimed immediately before the send; at most one per Run and outage. */
  | "sent"
  /** The send was claimed but its delivery could not be confirmed. */
  | "unconfirmed"
  /** The session no longer showed the error at an empty prompt. */
  | "skipped"
  /** The send failed before it was claimed. */
  | "failed";

export interface UpstreamOutageSession {
  readonly assignment_id: AssignmentId;
  readonly run_id: RunId;
  readonly card_id?: CardId;
  readonly profile?: string;
  /** C-842: absent for an outage error. */
  readonly error?: "disconnect";
  readonly at: string;
  readonly resume?: {
    readonly result: UpstreamOutageResumeResult;
    readonly at: string;
  };
  /** C-1014: the latest trial resume sent to this Run while the outage was open. */
  readonly trial?: {
    readonly result: UpstreamOutageResumeResult;
    readonly at: string;
  };
}
export interface UpstreamOutage {
  readonly id: EventId;
  readonly provider: string;
  /** C-842: the first session stopped on a dropped connection. */
  readonly cause?: "disconnect";
  readonly started_at: string;
  readonly sessions: readonly UpstreamOutageSession[];
  readonly resolved_at?: string;
  readonly reminded_at?: string;
  readonly human_action_id?: string;
  /** C-1014: when the latest trial resume was claimed for sending. */
  readonly trial_at?: string;
}

const field = (e: Event, key: string) =>
  (e.payload as Record<string, unknown> | null)?.[key];
const text = (e: Event, key: string) => {
  const v = field(e, key);
  return typeof v === "string" ? v : undefined;
};

const outageCache = new WeakMap<readonly Event[], readonly UpstreamOutage[]>();

/** Every outage, oldest first. Cached per immutable events array (C-221). */
export function upstreamOutages(
  state: Pick<CommandState, "events">,
): readonly UpstreamOutage[] {
  const cached = outageCache.get(state.events);
  if (cached) return cached;
  const outages = buildOutages(state.events);
  outageCache.set(state.events, outages);
  return outages;
}

function buildOutages(events: readonly Event[]): readonly UpstreamOutage[] {
  const started = eventsOfType(events, "upstream_outage_started");
  if (!started.length) return [];
  const byId = (type: string) => {
    const map = new Map<string, Event[]>();
    for (const e of eventsOfType(events, type)) {
      const id = text(e, "outage_id");
      if (!id) continue;
      const list = map.get(id);
      if (list) list.push(e);
      else map.set(id, [e]);
    }
    return map;
  };
  const added = byId("upstream_outage_session_added");
  const resolved = byId("upstream_outage_resolved");
  const resumed = byId("upstream_outage_resume");
  const reminded = byId("upstream_outage_reminded");
  const tried = byId("upstream_outage_trial");
  return started.map((start) => {
    const resumes = new Map<string, UpstreamOutageSession["resume"]>();
    for (const e of resumed.get(start.id) ?? []) {
      const run = text(e, "run_id");
      const result = text(e, "result") as UpstreamOutageResumeResult;
      // "unconfirmed" refines a claimed send; it never reopens the Run.
      if (run) resumes.set(run, { result, at: e.created_at });
    }
    const trials = new Map<string, UpstreamOutageSession["trial"]>();
    let trial_at: string | undefined;
    for (const e of tried.get(start.id) ?? []) {
      const run = text(e, "run_id");
      const result = text(e, "result") as UpstreamOutageResumeResult;
      if (!run) continue;
      // "unconfirmed" refines the claimed send and keeps its time.
      const previous = trials.get(run);
      const at =
        result === "unconfirmed" && previous?.result === "sent"
          ? previous.at
          : e.created_at;
      trials.set(run, { result, at });
      if (result === "sent") trial_at = e.created_at;
    }
    const sessions: UpstreamOutageSession[] = [];
    for (const e of added.get(start.id) ?? []) {
      const run_id = text(e, "run_id") as RunId | undefined;
      const assignment_id = text(e, "assignment_id") as
        | AssignmentId
        | undefined;
      if (
        !run_id ||
        !assignment_id ||
        sessions.some((s) => s.run_id === run_id)
      )
        continue;
      const profile = text(e, "profile");
      const resume = resumes.get(run_id);
      const trial = trials.get(run_id);
      sessions.push({
        assignment_id,
        run_id,
        ...(e.card_id ? { card_id: e.card_id } : {}),
        ...(profile ? { profile } : {}),
        ...(text(e, "error") === "disconnect"
          ? { error: "disconnect" as const }
          : {}),
        at: e.created_at,
        ...(resume ? { resume } : {}),
        ...(trial ? { trial } : {}),
      });
    }
    const end = resolved.get(start.id)?.[0];
    const reminder = reminded.get(start.id)?.[0];
    const action = reminder && text(reminder, "human_action_id");
    return {
      id: start.id,
      provider: text(start, "provider") ?? "",
      ...(text(start, "cause") === "disconnect"
        ? { cause: "disconnect" as const }
        : {}),
      started_at: start.created_at,
      sessions,
      ...(end ? { resolved_at: end.created_at } : {}),
      ...(reminder ? { reminded_at: reminder.created_at } : {}),
      ...(action ? { human_action_id: action } : {}),
      ...(trial_at ? { trial_at } : {}),
    };
  });
}

export function openUpstreamOutage(
  state: Pick<CommandState, "events">,
  provider: string,
) {
  return upstreamOutages(state).findLast(
    (o) => o.provider === provider && !o.resolved_at,
  );
}

/** The latest outage this Run stopped in. */
export function upstreamOutageOfRun(
  state: Pick<CommandState, "events">,
  run: RunId,
) {
  return upstreamOutages(state).findLast((o) =>
    o.sessions.some((s) => s.run_id === run),
  );
}

/**
 * Whether a stop of this Run on `error` may join an outage. A Run stops on
 * an outage error at most once, so a repeating error cannot loop resumes.
 * C-842: it may stop again only while every earlier stop was a dropped
 * connection whose outage ended and whose resume was attempted, and only up
 * to `limit` dropped connections.
 */
export function upstreamOutageJoinAllowed(
  state: Pick<CommandState, "events">,
  run: RunId,
  error: UpstreamApiError,
  limit: number = DEFAULT_UPSTREAM_OUTAGE_POLICY.disconnect_resume_limit,
) {
  const earlier = upstreamOutages(state).flatMap((o) =>
    o.sessions
      .filter((s) => s.run_id === run)
      .map((s) => ({ outage: o, session: s })),
  );
  return (
    (error === "disconnect" ? earlier.length < limit : true) &&
    earlier.every(
      (x) =>
        x.session.error === "disconnect" &&
        !!x.outage.resolved_at &&
        !!x.session.resume,
    )
  );
}
/** C-842: how many times this Run stopped on a dropped connection. */
export function upstreamDisconnectCount(
  state: Pick<CommandState, "events">,
  run: RunId,
) {
  return upstreamOutages(state).filter((o) =>
    o.sessions.some((s) => s.run_id === run && s.error === "disconnect"),
  ).length;
}

/**
 * The Run waits for its outage's resume: the outage is open, or it was
 * resolved within the resume window and this Run has no resume attempt yet.
 */
export function runAwaitingUpstreamResume(
  state: Pick<CommandState, "events">,
  run: RunId,
  now: string,
  policy: Pick<
    UpstreamOutagePolicy,
    "resume_window_ms"
  > = DEFAULT_UPSTREAM_OUTAGE_POLICY,
) {
  const outage = upstreamOutageOfRun(state, run);
  const session = outage?.sessions.find((s) => s.run_id === run);
  if (!outage || !session || session.resume) return false;
  return (
    !outage.resolved_at ||
    Date.parse(now) - Date.parse(outage.resolved_at) < policy.resume_window_ms
  );
}

/**
 * Inactivity alerts and inactive stops leave the Run alone while it waits for
 * its resume, and for one resume window after a resume message was sent (its
 * last recorded activity predates the outage). Afterwards, or when no message
 * was sent, the existing inactivity flow applies.
 */
export function runHeldByUpstreamOutage(
  state: Pick<CommandState, "events">,
  run: RunId,
  now: string,
  policy: Pick<
    UpstreamOutagePolicy,
    "resume_window_ms"
  > = DEFAULT_UPSTREAM_OUTAGE_POLICY,
) {
  if (runAwaitingUpstreamResume(state, run, now, policy)) return true;
  const resume = upstreamOutageOfRun(state, run)?.sessions.find(
    (s) => s.run_id === run,
  )?.resume;
  return (
    (resume?.result === "sent" || resume?.result === "unconfirmed") &&
    Date.parse(now) - Date.parse(resume.at) < policy.resume_window_ms
  );
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: strip terminal ANSI styling before matching fixed UI markers.
const ANSI = /\u001b\[[0-?]*[ -/]*[@-~]/gu;
/** The first line of a model API error as Claude Code or Codex prints it. */
const ERROR_START =
  /^(?:[⎿●⏺■⚠✗✘]\s*)*(?:API Error\b|unexpected status\b|stream error\b|stream disconnected\b|exceeded retry limit\b)/iu;
/** A new message, prompt or spinner: the error is not the last thing shown. */
const NEW_BLOCK = /^(?:[●⏺>›❯✻✶✳✢·*]\s|[●⏺✻✶✳✢]$)/u;
/**
 * C-886: the line Claude Code closes a turn with, e.g. "✻ Baked for 37s ·
 * done 6:03 PM" (the verb varies). It ends the turn the error ended, so it is
 * not a new block.
 */
const TURN_DONE =
  /^[✻✶✳✢·*]\s+\p{L}+ for (?:\d+[hms]\s*)+(?:·\s*done(?:\s+\d{1,2}:\d{2}(?:\s*[AP]M)?)?)?$/iu;
const STATUS =
  /(?:API Error:?|unexpected status|last status:?)\s*\(?(\d{3})\b/iu;
const OUTAGE_TEXT =
  /No available accounts|overloaded|Service Unavailable|Bad Gateway|Gateway Timeout/iu;
/**
 * C-842: a dropped connection. C-1030: newer Claude Code words it "API Error:
 * The response stopped arriving. The response above may be incomplete."
 */
const DISCONNECT =
  /Connection lost mid-response|The response stopped arriving|stream disconnected/iu;
/**
 * C-924: the model's own refusal, e.g. "API Error: Opus 5.5's safeguards
 * flagged this message … Claude Code can't respond to this message with
 * Opus 5.5 … Details: [reasoning_extraction]", or the older usage-policy
 * refusal. Not an outage: resending in the same session is refused again.
 */
const REFUSAL =
  /safeguards flagged this message|can[’']?t respond to this message|unable to respond to this request/iu;
const REFUSAL_DETAILS = /Details:\s*\[([^\]]{1,200})\]/iu;
const REFUSAL_CATEGORY = /^[a-z0-9][a-z0-9_.-]{0,63}$/u;
const SCAN_LINES = 12;
/**
 * C-928: pi prints a failed model request as one plain line directly above
 * its editor: "Error: Connection error." per attempt and, once its own
 * retries are used up, "Error: Retry failed after 3 attempts: Connection
 * error." (SEN A-1214, pi 1.4 with deepseek-flash). Only this whole line
 * counts; it is a dropped connection, like C-842.
 */
const PI_DISCONNECT =
  /^Error:\s+(?:Retry failed after \d+ attempts?:\s+)?Connection error\.?$/iu;

/** The model API error block the lines directly above an empty editor end with. */
function lastErrorBlock(lines: readonly string[]): string | undefined {
  const recent = lines
    .map((line) => line.replace(ANSI, "").trim())
    .filter(Boolean)
    .slice(-SCAN_LINES);
  const start = recent.findLastIndex((line) => ERROR_START.test(line));
  if (start < 0) return;
  const block = recent.slice(start).filter((line) => !TURN_DONE.test(line));
  if (block.slice(1).some((line) => NEW_BLOCK.test(line))) return;
  return block.join(" ");
}

/**
 * C-926: the lines directly above an empty editor end with a model API error
 * block of any kind (outage, dropped connection, refusal, authentication).
 * The text is only matched, never returned.
 */
export function modelApiErrorShown(lines: readonly string[]): boolean {
  return lastErrorBlock(lines) !== undefined;
}

/**
 * C-924: the category of a model safeguards refusal the lines directly above
 * an empty editor end with ("reasoning_extraction"; several joined by ","),
 * `"unclassified"` when it names none, undefined for no refusal. Only the
 * bracketed category tokens are returned, never other terminal text.
 */
export function modelRefusalCategory(
  lines: readonly string[],
): string | undefined {
  const joined = lastErrorBlock(lines);
  if (!joined || !REFUSAL.test(joined)) return;
  const tokens = (joined.match(REFUSAL_DETAILS)?.[1] ?? "")
    .split(/[\s,]+/u)
    .map((t) => t.toLowerCase())
    .filter((t) => REFUSAL_CATEGORY.test(t));
  return [...new Set(tokens)].slice(0, 5).join(",") || "unclassified";
}

/**
 * C-821: which model API error the lines directly above an empty editor end
 * with: an outage (5xx, 429, "No available accounts", overloaded) or (C-842)
 * a dropped connection. The text is only matched, never returned. An
 * authentication or request error is neither, and (C-924) neither is a
 * model safeguards refusal. C-928: with `harness: "pi"` only pi's own
 * connection error line counts, as a dropped connection.
 */
export function upstreamApiError(
  lines: readonly string[],
  /** C-928: pi's own error line; omitted for Claude Code and Codex. */
  harness?: Harness,
): UpstreamApiError | undefined {
  if (harness === "pi") {
    const last = lines
      .map((line) => line.replace(ANSI, "").trim())
      .findLast(Boolean);
    return last && PI_DISCONNECT.test(last) ? "disconnect" : undefined;
  }
  const joined = lastErrorBlock(lines);
  if (!joined || REFUSAL.test(joined)) return;
  if (DISCONNECT.test(joined)) return "disconnect";
  const status = Number(joined.match(STATUS)?.[1]);
  return (status >= 500 && status <= 599) ||
    status === 429 ||
    OUTAGE_TEXT.test(joined)
    ? "outage"
    : undefined;
}

/** C-821: the lines above an empty editor end with a model API outage error. */
export function upstreamApiErrorShown(lines: readonly string[]): boolean {
  return upstreamApiError(lines) === "outage";
}
