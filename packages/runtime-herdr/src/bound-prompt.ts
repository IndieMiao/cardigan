import {
  modelApiErrorShown,
  modelRefusalCategory,
  type PromptObservation,
  type RuntimeRef,
  upstreamApiError,
} from "@cardigan/domain";
import type { HcClient } from "./client.js";

interface Terminal {
  address: string;
  state: string;
  labels?: Record<string, string>;
  status?: { state: string };
  foreground?: { name?: string; pid?: number; argv?: string[] };
  created_ms?: number;
  pid?: number;
  keep?: boolean;
}

/** C-746: lines Claude Code's status line may occupy under the editor. */
const STATUS_LINES = 4;
/**
 * C-926: the placeholder Claude Code shows in its empty editor after a model
 * API error (SEN-C-549 A-1707: "Connection lost mid-response"; C-1030
 * R-15388: "The response stopped arriving").
 */
const RESEND_PLACEHOLDER = /^❯\s+Resend your message to try again$/u;

// The controller snapshot can have no OSC state for these clients. Accept
// only an empty editor and its own idle footer. Plain text cannot distinguish
// a stock placeholder from a draft containing those same words, so the one
// placeholder accepted (C-926) counts as empty only directly under the model
// API error it follows.
// Never export screen text, arguments, process ids or error messages.
function editor(screen: string, binding: PromptObservation) {
  const bottom = editorLines(screen, binding);
  if (!bottom) return false;
  if (binding.harness === "pi") {
    // C-928: pi has no safeguards refusal screen; only its own connection
    // error line counts, as a dropped connection.
    if (binding.require_model_refusal) return false;
    const error = upstreamApiError(bottom, "pi");
    if (binding.require_upstream_error)
      return error === binding.require_upstream_error;
    return (
      binding.require_disconnect === undefined ||
      (error === "disconnect") === binding.require_disconnect
    );
  }
  if (binding.require_model_refusal)
    return modelRefusalCategory(bottom) !== undefined;
  if (binding.require_upstream_error)
    return (
      upstreamApiError(bottom) ===
      (binding.require_upstream_error === true ? "outage" : "disconnect")
    );
  if (binding.require_disconnect === undefined) return true;
  const disconnected =
    /^(?:[⎿●■⚠]\s*)?(?:API Error:\s*(?:Connection lost mid-response|The response stopped arriving)|stream disconnected(?: before completion)?)(?:[.: ].*)?$/iu.test(
      bottom.at(-1) ?? "",
    );
  return disconnected === binding.require_disconnect;
}

/** The lines above the bound CLI's empty editor (rules dropped), or undefined. */
function editorLines(
  screen: string,
  binding: PromptObservation,
): string[] | undefined {
  if (Buffer.byteLength(screen) > 65536) return;
  const lines = screen
    .split(/\r?\n/u)
    .map((s) => s.trim())
    .filter(Boolean);
  if (binding.harness === "pi") return piEditorLines(lines);
  const codex = binding.harness === "codex";
  const footer = lines.at(-1) ?? "";
  if (
    !(
      codex
        ? /(?:\? for shortcuts|\d+% context left)/iu
        : /(?:\? for shortcuts|shift\+tab to cycle)/iu
    ).test(footer)
  )
    return;
  const bottom = lines.slice(0, -1);
  const placeholder = (line?: string) =>
    !codex && RESEND_PLACEHOLDER.test(line ?? "");
  if (!codex) {
    // C-746: Claude Code draws the session's status line (Cardigan's
    // statusLine setting) between the editor's bottom rule and the footer.
    // Skip at most STATUS_LINES of them, only when a rule closes them off
    // and another rule tops the empty editor (same rule as the worker).
    const rule = (line?: string) => /^─+$/u.test(line ?? "");
    for (let n = 1; n <= STATUS_LINES; n++)
      if (bottom.length > n + 2 && rule(bottom.at(-1 - n))) {
        const input = bottom.at(-2 - n);
        if ((input === "❯" || placeholder(input)) && rule(bottom.at(-3 - n)))
          bottom.splice(-n);
        break;
      }
    if (rule(bottom.at(-1))) bottom.pop();
  }
  const prompt = bottom.pop();
  if (prompt !== (codex ? "›" : "❯") && !placeholder(prompt)) return;
  if (
    /esc to (?:interrupt|cancel)|press enter to confirm/iu.test(
      lines.slice(-8).join("\n"),
    )
  )
    return;
  while (/^─+$/u.test(bottom.at(-1) ?? "")) bottom.pop();
  if (placeholder(prompt) && !modelApiErrorShown(bottom)) return;
  return bottom;
}

/**
 * C-928: pi's footer under its editor: the working directory line, then the
 * stats line with the context use ("1.1%/128k (auto)", "?/128k" right after
 * a compaction), then at most one line of extension statuses.
 */
const PI_STATS = /(?:^|\s)(?:\d+(?:\.\d+)?%|\?)\/\d+(?:\.\d+)?[kM]?(?:\s|$)/u;
const PI_RULE = /^─+$/u;

/**
 * C-928: the lines above pi's empty editor, or undefined. pi draws the editor
 * between two bare rules; an empty one leaves nothing between them. A draft,
 * a status in the top border (working, retrying, compacting) or a missing
 * footer is not an empty editor.
 */
function piEditorLines(lines: readonly string[]): string[] | undefined {
  const stats = [1, 2]
    .map((n) => lines.length - n)
    .find((i) => i >= 3 && PI_STATS.test(lines[i] ?? ""));
  if (stats === undefined) return;
  // The stats line, then the working directory line, then the bottom rule.
  if (!PI_RULE.test(lines[stats - 2] ?? "")) return;
  if (!PI_RULE.test(lines[stats - 3] ?? "")) return;
  return lines.slice(0, stats - 3);
}

/**
 * C-842: hc may report a CLI stopped on a model API error as `error`. Only an
 * observation that positively requires that error above the empty editor
 * accepts the state; the screen check itself proves the stop.
 */
const errorScreen = (binding: PromptObservation) =>
  !!binding.require_upstream_error ||
  !!binding.require_model_refusal ||
  binding.require_disconnect === true;

/**
 * C-849: on a macOS worker the terminal's own program launches the CLI: the
 * idle owner (C-602) keeps it as a direct child in the same process group,
 * and the worker launcher execs it. hc then reports the owner, not the CLI,
 * as the foreground (C-690). With `launcher`, the terminal's own program in
 * the foreground of a plain (not kept) terminal stands for the CLI; the empty
 * editor and the CLI's own idle footer, read twice, still have to show it.
 */
export async function boundPrompt(
  raw: Pick<HcClient, "exec">,
  ref: RuntimeRef,
  binding: PromptObservation,
  launcher = false,
  /** C-924: the verified screen, for a match-only classification. */
  onScreen?: (screen: string) => void,
) {
  if (
    !/^[a-z0-9_-]{1,32}$/u.test(ref.agent_name) ||
    (ref.target && ref.target.project_id !== binding.project_id)
  )
    return false;
  const name =
    ref.runtime_machine === "local"
      ? ref.agent_name
      : `${ref.runtime_machine}/${ref.agent_name}`;
  const read = async () => {
    const t: Terminal = JSON.parse(await raw.exec(["get", name, "--json"]));
    const labels = t.labels;
    // A legacy relay may omit owner labels. Its project-pinned target and
    // platform-generated unique alias must still resolve to this exact address.
    const namedLegacy =
      !ref.launch_generation &&
      ref.target?.project_id === binding.project_id &&
      /^[a-z0-9_-]{1,7}-[a-f0-9]{24}$/u.test(ref.agent_name) &&
      labels?.project === undefined &&
      labels?.assignment === undefined &&
      labels?.run === undefined;

    if (
      t.address !== ref.terminal_ref ||
      t.state !== "live" ||
      (!namedLegacy &&
        (labels?.project !== binding.project_id ||
          labels?.assignment !== binding.assignment_id)) ||
      labels?.generation !== ref.launch_generation?.generation ||
      (ref.launch_generation && labels?.run !== ref.launch_generation.run_id) ||
      ![
        "unknown",
        "idle",
        "done",
        ...(errorScreen(binding) ? ["error"] : []),
      ].includes(t.status?.state ?? "unknown")
    )
      return;
    const program =
      binding.harness === "codex"
        ? "codex"
        : binding.harness === "pi"
          ? "pi"
          : "claude";
    const executable = t.foreground?.name?.split("/").at(-1);
    const nodeEntry = t.foreground?.argv?.[1] ?? "";
    const packagedCli =
      executable === "node" &&
      (program === "claude"
        ? nodeEntry.endsWith("/@anthropic-ai/claude-code/cli.js")
        : program === "pi"
          ? /\/pi-coding-agent\/dist\/(?:bundle\/)?cli\.js$/u.test(nodeEntry)
          : nodeEntry.endsWith("/@openai/codex/bin/codex.js"));
    const launched =
      launcher &&
      t.keep === false &&
      Number.isSafeInteger(t.pid) &&
      (t.pid ?? 0) > 1 &&
      t.foreground?.pid === t.pid;
    if (
      (executable !== program && !packagedCli && !launched) ||
      !t.foreground?.pid ||
      t.foreground.pid <= 0
    )
      return;
    return t;
  };
  try {
    const before = await read();
    if (!before) return false;
    const screen = await raw.exec(["read", ref.terminal_ref, "--lines", "0"]);
    if (!editor(screen, binding)) return false;
    const after = await read();
    const state = before.status?.state ?? "unknown";
    if (
      !after ||
      (after.status?.state ?? "unknown") !== state ||
      after.created_ms !== before.created_ms ||
      after.foreground?.pid !== before.foreground?.pid ||
      after.pid !== before.pid
    )
      return false;
    onScreen?.(screen);
    return state;
  } catch {
    return false;
  }
}

/**
 * C-924: the refusal category when the bound CLI's empty editor sits under a
 * model safeguards refusal (same identity and editor checks as
 * `boundPrompt`), else undefined. Only the category tokens leave this
 * function, never terminal text.
 */
export async function boundModelRefusal(
  raw: Pick<HcClient, "exec">,
  ref: RuntimeRef,
  binding: PromptObservation,
  launcher = false,
): Promise<string | undefined> {
  const observed = { ...binding, require_model_refusal: true as const };
  let category: string | undefined;
  const state = await boundPrompt(raw, ref, observed, launcher, (screen) => {
    const lines = editorLines(screen, observed);
    category = lines && modelRefusalCategory(lines);
  });
  return state ? category : undefined;
}
