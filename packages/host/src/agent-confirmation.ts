import { readdirSync } from "node:fs";
import { posix } from "node:path";
import { startupPrompt } from "./launch-prompts.js";
import { redactLaunchText } from "./launch-redaction.js";

/**
 * C-852: an interactive confirmation an Agent CLI is stopped at.
 * - `dangerous_rm`: Claude Code asks before an rm (or rmdir, C-865) whose
 *   target it cannot resolve statically (even in bypass permissions mode).
 * - `command_permission`: any other Claude Code "Do you want to proceed?".
 * - `trust_folder`: Claude Code / Codex folder trust (C-823).
 * - `codex_command`: Codex "Would you like to run the following command?".
 */
export type AgentConfirmationKind =
  | "dangerous_rm"
  | "command_permission"
  | "trust_folder"
  | "codex_command";

export interface AgentConfirmation {
  readonly kind: AgentConfirmationKind;
  /** The command (or trusted folder) as shown, unredacted. Host-only. */
  readonly raw: string | null;
  /** Each displayed command row, unredacted, for the wrap-safe check. */
  readonly rows: readonly string[];
  /**
   * True when the command sits between Claude Code's dashed rules (2.1.3xx:
   * description above, command between `╌` rules), so `rows` is exactly the
   * command. False for a layout where a description row may follow it.
   */
  readonly delimited: boolean;
  /** The highlighted option, as shown. */
  readonly selected: string | null;
  /** True when the highlighted option is the affirmative answer. */
  readonly selected_yes: boolean;
}

/** Bounded, redacted view for diagnostics, events and refusals. */
export interface AgentConfirmationView {
  readonly kind: AgentConfirmationKind;
  readonly command: string | null;
  readonly selected: string | null;
  readonly excerpt: readonly string[];
}

const EXCERPT_LINES = 20;
const EXCERPT_LINE_CHARS = 200;
const COMMAND_CHARS = 1000;

// biome-ignore lint/suspicious/noControlCharactersInRegex: strip terminal ANSI styling before matching fixed UI markers.
const ANSI = /\u001b\[[0-?]*[ -/]*[@-~]/gu;
/** Strip box borders Claude Code may draw around a dialog (never ASCII `|`). */
const unbox = (line: string) =>
  line
    .replace(/^\s*[│┃]\s?/u, "")
    .replace(/\s?[│┃]\s*$/u, "")
    .trim();
const isRule = (line: string) => /^[─━╭╮╰╯\s]+$/u.test(line) && line !== "";
/** Claude Code 2.1.3xx frames the command with dashed rules. */
const DASHED = /^╌+$/u;
/** Rows Claude Code may draw under its menu (key hints), never an editor. */
const MENU_FOOTER =
  /^(?:esc to cancel|enter to confirm|tab to amend|press enter)/iu;
const SELECT = /^[❯›>]\s*/u;
/** C-865: Claude Code titles the rmdir variant "Dangerous rmdir operation". */
const DANGEROUS_TITLE = /^dangerous rm(?:dir)? operation\b/iu;

function lines(screen: string) {
  return screen
    .replace(ANSI, "")
    .split(/\r?\n/u)
    .map(unbox)
    .filter((l) => l && !isRule(l));
}

function option(menu: readonly string[]) {
  const selected = menu.find((l) => SELECT.test(l));
  const text = selected?.replace(SELECT, "").trim() ?? null;
  return {
    selected: text,
    selected_yes: !!text && /^(?:1\.\s*)?yes\b/iu.test(text),
  };
}

/**
 * The confirmation nearest the bottom of the screen, or undefined for an
 * editor, a running turn, prose that merely mentions a dialog, or anything
 * not shaped like a complete menu.
 */
export function agentConfirmation(
  screen: string,
): AgentConfirmation | undefined {
  if (Buffer.byteLength(screen) > 64 * 1024) return;
  const rows = lines(screen);
  // Claude Code permission dialog: question, then a numbered Yes / No menu.
  const ask = rows.findLastIndex((l) => /^do you want to proceed\?$/iu.test(l));
  if (ask >= 0) {
    const menu = rows.slice(ask + 1);
    const no = menu.findIndex((l) => /^(?:[❯›>]\s*)?[23]\.\s*no\b/iu.test(l));
    if (
      menu.some((l) => /^(?:[❯›>]\s*)?1\.\s*yes\b/iu.test(l)) &&
      no >= 0 &&
      // The menu is the bottom of the screen: only key hints may follow.
      menu.slice(no + 1).every((l) => MENU_FOOTER.test(l))
    ) {
      const before = rows.slice(0, ask);
      const header = before.findLastIndex((l) =>
        /^(?:bash command|bash)$/iu.test(l),
      );
      const block = header >= 0 ? before.slice(header + 1) : [];
      const dangerous = block.some((l) => DANGEROUS_TITLE.test(l));
      const dashes = block.flatMap((l, i) => (DASHED.test(l) ? [i] : []));
      const [open, close] = dashes;
      const delimited = open !== undefined && close !== undefined;
      const shown = delimited
        ? block.slice(open + 1, close)
        : block
            .slice(
              0,
              dangerous
                ? block.findIndex((l) => DANGEROUS_TITLE.test(l))
                : block.length,
            )
            .filter((l) => !DASHED.test(l));
      return {
        kind: dangerous ? "dangerous_rm" : "command_permission",
        raw: shown.length ? shown.join("\n") : null,
        rows: shown,
        delimited,
        ...option(menu),
      };
    }
  }
  // Codex approval (same shape as runtime-herdr confirmationVisible).
  const title = rows.lastIndexOf(
    "Would you like to run the following command?",
  );
  if (title >= 0) {
    const rest = rows.slice(title + 1);
    const first = rest.findIndex((l) => /^(?:[›❯>]\s*)?1\.\s*yes\b/iu.test(l));
    if (
      first >= 0 &&
      rest.some((l) => /^(?:[›❯>]\s*)?[23]\.\s*no\b/iu.test(l)) &&
      /^press enter to confirm or esc to cancel\.?$/iu.test(rest.at(-1) ?? "")
    ) {
      const shown = rest.slice(0, first).map((l) => l.replace(/^\$\s?/u, ""));
      return {
        kind: "codex_command",
        raw: shown.length ? shown.join("\n") : null,
        rows: shown,
        delimited: false,
        ...option(rest.slice(first)),
      };
    }
  }
  const trustOption =
    /^(?:[❯›>]\s*)?(?:\d\.\s*)?(?:no, exit|yes, i trust this folder)$/iu;
  const lastOption = rows.findLastIndex((l) => trustOption.test(l));
  if (
    startupPrompt(rows) === "trust_folder" &&
    lastOption >= 0 &&
    // The menu is the bottom of the screen: only key hints may follow.
    rows.slice(lastOption + 1).every((l) => MENU_FOOTER.test(l))
  ) {
    const path = rows.findLast((l) => l.startsWith("/")) ?? null;
    const menu = rows.filter((l) => trustOption.test(l));
    const picked = option(menu);
    return {
      kind: "trust_folder",
      raw: path,
      rows: path ? [path] : [],
      delimited: false,
      selected: picked.selected,
      selected_yes:
        !!picked.selected && /^(?:\d\.\s*)?yes\b/iu.test(picked.selected),
    };
  }
  return;
}

/** Redacted command and screen tail for diagnostics and the audit event. */
export function confirmationView(
  screen: string,
  found: AgentConfirmation,
): AgentConfirmationView {
  const tail = lines(screen)
    .slice(-EXCERPT_LINES)
    .map((l) => redactLaunchText(l, EXCERPT_LINE_CHARS));
  return {
    kind: found.kind,
    command:
      found.raw === null ? null : redactLaunchText(found.raw, COMMAND_CHARS),
    selected:
      found.selected === null
        ? null
        : redactLaunchText(found.selected, EXCERPT_LINE_CHARS),
    excerpt: tail,
  };
}

/** Paths the Run itself owns: its private session TMPDIR and its worktree. */
export interface ConfirmationRoots {
  readonly assignment_id: string;
  readonly worktree: string | null;
  /** The Run that launched the session: its private TMPDIR is keyed by it. */
  readonly session_run?: string | null;
  /**
   * C-860: the Assignment's own `<worker root>/runs/<project>/<A>/temporary`
   * (the session TMPDIR on workers, C-656), absolute, from the host's
   * execution config for its machine.
   */
  readonly run_temporary?: string | null;
}

export type ConfirmationSafety =
  | { readonly safe: true }
  | { readonly safe: false; readonly reason: ConfirmationUnsafe };

export type ConfirmationUnsafe =
  | "kind_not_confirmable"
  | "command_unreadable"
  | "selection_not_yes"
  | "construct_unsupported"
  | "no_rm_target"
  | "target_outside_run"
  | "relative_target_unknown_cwd"
  | "worktree_top_level_wildcard"
  | "tmpdir_top_level_unverified"
  | "folder_not_worktree";

/** C-656 session entries: `<base>/cardigan-<uid>/<Assignment>.<Run>.<pid>`. */
const SESSION_TMP = (assignment: string, run?: string | null) =>
  /^A-[1-9]\d{0,15}$/u.test(assignment) &&
  (!run || /^R-[1-9]\d{0,15}$/u.test(run))
    ? new RegExp(
        `^(?:/private)?/var/tmp/cardigan-\\d{1,10}/${assignment}\\.${run ? run : "R-[1-9]\\d{0,15}"}\\.[1-9]\\d{0,9}(?=/|$)`,
        "u",
      )
    : /(?!)/u;
/** `rm -rf dir/` removes dir itself: compare paths without trailing `/`. */
const bare = (path: string) =>
  path.length > 1 ? path.replace(/\/+$/u, "") : path;
/** Symbolic root for `$TMPDIR`; NUL never appears in a screen word. */
const TMPDIR_ROOT = "/\u0000TMPDIR";

/**
 * Resolve one path word to an absolute path and the root it must stay in.
 * `$TMPDIR`/`${TMPDIR}` is the session's own private TMPDIR (C-656), kept
 * symbolic; any other variable, `~`, or command substitution is unknown.
 */
function resolveWord(
  word: string,
  cwd: string | null,
  roots: ConfirmationRoots,
): { path: string; root: string } | "unknown_cwd" | "outside" | "unsupported" {
  let w = word;
  if (/^(['"]).*\1$/u.test(w)) w = w.slice(1, -1);
  // biome-ignore lint/suspicious/noControlCharactersInRegex: NUL is reserved for the TMPDIR root.
  if (/['"\\\u0000]/u.test(w)) return "unsupported";
  w = w.replace(/^\$TMPDIR(?![A-Za-z0-9_])/u, TMPDIR_ROOT);
  if (/[$~`]/u.test(w)) return "unsupported";
  // A wildcard is fine only in the last component.
  const parts = w.split("/");
  if (parts.slice(0, -1).some((p) => /[*?[\]{}]/u.test(p)))
    return "unsupported";
  let path: string;
  if (w.startsWith("/")) path = bare(posix.normalize(w));
  else if (cwd === null) return "unknown_cwd";
  else path = bare(posix.normalize(posix.join(cwd, w)));
  const tmp = SESSION_TMP(roots.assignment_id, roots.session_run).exec(
    path,
  )?.[0];
  const candidates = [
    TMPDIR_ROOT,
    ...(tmp ? [tmp] : []),
    ...(roots.worktree ? [bare(posix.normalize(roots.worktree))] : []),
    ...(roots.run_temporary && posix.isAbsolute(roots.run_temporary)
      ? [bare(posix.normalize(roots.run_temporary))]
      : []),
  ];
  const root = candidates.find((r) => path === r || path.startsWith(`${r}/`));
  return root ? { path, root } : "outside";
}

const SEPARATORS = /(;|&&|\|\||\||&|\n)/u;
const UNSUPPORTED =
  /\$\(|\$['"]|`|<\(|>\(|[(){}]|(?<![$\w])TMPDIR\b|\b(?:eval|sudo|xargs|exec|source|alias|pushd|popd|export|unset|builtin|command|env|shopt|function)\b|^\.\s/u;

/**
 * Where a command segment may run. Claude Code resets a Bash cwd that left
 * its project back to the project (the worktree), so a session in a worktree
 * starts `within` it at an unknown depth. A `cd` may fail and leave the
 * previous directory (`;`), so every cd only adds a possibility.
 */
type Cwd =
  | { readonly at: string }
  | { readonly within: string }
  | "unknown"
  | "outside";

const relativeEscapes = (word: string) => {
  const n = bare(posix.normalize(word));
  return (
    n === "." ||
    n === ".." ||
    n.startsWith("../") ||
    word.split("/").includes("..")
  );
};
const GLOB = /[*?[]/u;
/**
 * V-3625: the host cannot verify that the session's private TMPDIR was set
 * up (C-656 starts the CLI anyway when it fails, and TMPDIR may then be empty
 * or inherited). `$TMPDIR/<first>` must stay harmless even if `$TMPDIR` is
 * empty: `<first>` may not be a wildcard or name a well-known top-level
 * directory of Linux or macOS, nor one that exists at this host's root.
 */
const SYSTEM_TOP = new Set(
  [
    ...["bin", "boot", "dev", "etc", "home", "lib", "lib32", "lib64", "libx32"],
    ...["lost+found", "media", "mnt", "nix", "opt", "proc", "root", "run"],
    ...["sbin", "snap", "srv", "sys", "tmp", "usr", "var", "data", "workspace"],
    ...["applications", "library", "system", "users", "volumes", "private"],
    ...["cores", "network", "opt", "efi", "swap.img", "swapfile"],
  ].map((n) => n.toLowerCase()),
);
let hostTop: ReadonlySet<string> | undefined;
const hostRootNames = () => {
  if (!hostTop)
    try {
      hostTop = new Set(readdirSync("/").map((n) => n.toLowerCase()));
    } catch {
      hostTop = new Set();
    }
  return hostTop;
};
/** Under a TMPDIR root (symbolic or the literal session entry). */
const tmpdirTopUnverified = (path: string, root: string) => {
  if (root === "" || !path.startsWith(`${root}/`)) return false;
  const first = path.slice(root.length + 1).split("/")[0] ?? "";
  // A wildcard directly in the session entry or TMPDIR clears it all.
  if (GLOB.test(first) || first === "" || first === "." || first === "..")
    return true;
  if (root !== TMPDIR_ROOT) return false;
  const name = first.toLowerCase();
  return SYSTEM_TOP.has(name) || hostRootNames().has(name);
};
/** A wildcard directly in the worktree root would clear the whole checkout. */
const worktreeTop = (path: string, roots: ConfirmationRoots) =>
  !!roots.worktree &&
  posix.dirname(path) === bare(posix.normalize(roots.worktree)) &&
  GLOB.test(posix.basename(path));

/**
 * C-860: names a shell (bash or zsh) gives a meaning of its own, or that may
 * be read-only; a literal assignment or loop never binds them.
 */
const SPECIAL_NAMES = new Set([
  ...["IFS", "PATH", "HOME", "CDPATH", "PWD", "OLDPWD", "ENV", "SHELL"],
  ...["SHELLOPTS", "GLOBIGNORE", "POSIXLY_CORRECT", "TMPDIR", "RANDOM"],
  ...["SRANDOM", "SECONDS", "LINENO", "EPOCHSECONDS", "EPOCHREALTIME"],
  ...["PPID", "UID", "EUID", "GID", "EGID", "GROUPS", "HOSTNAME", "FUNCNAME"],
  ...["DIRSTACK", "PIPESTATUS", "HISTCMD", "OPTIND", "OPTARG", "OPTERR"],
  ...["REPLY", "SHLVL", "TERM", "USER", "LOGNAME", "USERNAME", "TTY"],
  ...["TTYIDLE", "ERRNO", "ARGC", "NULLCMD", "READNULLCMD", "TMPPREFIX"],
  ...["WORDCHARS", "KEYBOARD_HACK", "FIGNORE", "MATCH", "MBEGIN", "MEND"],
  ...["path", "cdpath", "fpath", "manpath", "mailpath", "module_path"],
  ...["psvar", "watch", "argv", "status", "pipestatus", "signals", "options"],
  ...["parameters", "commands", "functions", "aliases", "builtins", "reply"],
  ...["match", "mbegin", "mend", "history", "historywords", "jobdirs"],
  ...["jobstates", "jobtexts", "modules", "nameddirs", "userdirs"],
  ...["dirstack", "funcstack", "funcfiletrace", "funcsourcetrace"],
  ...["functrace", "errnos", "sysparams", "epochtime", "mapfile", "fignore"],
  ...["_"],
]);
const NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/u;
const bindable = (name: string) =>
  NAME.test(name) &&
  !SPECIAL_NAMES.has(name) &&
  !/^(?:BASH|COMP|LC_|LANG|HIST|PS\d|PROMPT|ZSH|zsh_|READLINE|TRY_BLOCK)/u.test(
    name,
  );
/**
 * A literal value: optionally in one pair of quotes, with nothing a shell
 * expands, splits or globs (no `$`, `~`, backquote, wildcard, space or
 * leading `=`).
 */
const literal = (word: string) => {
  const w = /^(['"]).*\1$/u.test(word) ? word.slice(1, -1) : word;
  // zsh expands a leading `=cmd` to the command's path.
  return /^[A-Za-z0-9_./@%+:,-][A-Za-z0-9_./@%+:,=-]*$/u.test(w)
    ? w
    : undefined;
};
/** Builtins that set a shell variable from something other than a literal. */
const VARIABLE_SETTERS = new Set([
  ...["declare", "typeset", "local", "readonly", "read", "mapfile"],
  ...["readarray", "let", "getopts", "trap", "select", "integer", "float"],
  ...["vared", "zparseopts", ".", "for"],
]);
const ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/su;
/** C-865: find actions that delete, run a command or write a file. */
const FIND_ACTIONS = new Set([
  ...["-delete", "-exec", "-execdir", "-ok", "-okdir"],
  ...["-fprint", "-fprint0", "-fprintf", "-fls"],
]);
/** Never confirmed in a find: symlink following and other inputs. */
const FIND_REFUSED = new Set([
  ...[...FIND_ACTIONS].filter((a) => a !== "-delete"),
  ...["-L", "-H", "-follow", "-files0-from"],
]);
/** `rmdir` options that keep it to the named directory (no `-p`). */
const RMDIR_OPTIONS = new Set([
  "-v",
  "--verbose",
  "--ignore-fail-on-non-empty",
]);

/**
 * Whether every rm, rmdir and `find -delete` (C-865) in `command` deletes
 * only below the Run's own roots.
 * Claude Code asks about the rm alone (bypass mode runs everything else), so
 * other segments are not judged; they only move the working directory.
 *
 * C-860: a variable assigned once in the command to a literal (`T=/abs`,
 * at the start or after `;`), and the variable of a `for x in <literals>; do
 * … done` loop, are expanded; each expanded rm target is then judged as if
 * written out. Anything that could set such a variable otherwise is refused.
 */
function rmTargetsSafe(
  command: string,
  roots: ConfirmationRoots,
): ConfirmationSafety {
  const unsupported = { safe: false, reason: "construct_unsupported" } as const;
  const text = command.replace(/\$\{TMPDIR\}/gu, "$$TMPDIR");
  if (UNSUPPORTED.test(text)) return unsupported;
  let cwds: Cwd[] = [
    roots.worktree ? { within: posix.normalize(roots.worktree) } : "unknown",
  ];
  const add = (next: Cwd) => {
    if (!cwds.some((c) => JSON.stringify(c) === JSON.stringify(next)))
      cwds = [...cwds, next];
  };
  let targets = 0;
  /** Bound variables, and every name ever bound (never rebound). */
  const vars = new Map<string, string>();
  const bound = new Set<string>();
  // Single-quoted words are not expanded by the shell; they stay unjudgeable.
  // zsh reads `$x:h` and `$x[1,2]` as modifiers and subscripts: unexpanded.
  // V-3636: the whole name is matched (no lookahead to backtrack from), so
  // an unbound `$Tx[…]` never shrinks to a bound `$T`.
  const expand = (word: string) =>
    word.startsWith("'")
      ? word
      : word.replace(
          /\$([A-Za-z_][A-Za-z0-9_]*)/gu,
          (ref, name: string, at: number, whole: string) =>
            /^[[:]/u.test(whole.slice(at + ref.length))
              ? ref
              : (vars.get(name) ?? ref),
        );
  // `\rm`, `"rm"` and `/bin/rm` all run rm.
  // macOS file systems are case-insensitive: `RM` runs rm there.
  const name = (w: string) =>
    w
      .replace(/['"\\]/gu, "")
      .split("/")
      .at(-1)
      ?.toLowerCase();
  const parts = text.split(SEPARATORS);
  const segments = parts.flatMap((segment, i) =>
    i % 2
      ? []
      : [
          {
            words: segment.trim().split(/\s+/u).filter(Boolean),
            before: parts[i - 1] ?? null,
            after: parts[i + 1] ?? null,
          },
        ],
  );

  /** One rm, rmdir or `find -delete` target: a verdict refuses it. */
  const target = (word: string): ConfirmationSafety | undefined => {
    if (/[<>]/u.test(word)) return unsupported;
    const absolute = resolveWord(word, null, roots);
    if (absolute === "unsupported") return unsupported;
    const verdicts =
      absolute !== "unknown_cwd"
        ? [absolute]
        : cwds.map((base) =>
            base === "unknown"
              ? "unknown_cwd"
              : base === "outside"
                ? "outside"
                : "within" in base
                  ? relativeEscapes(word)
                    ? "outside"
                    : base.within ===
                          bare(posix.normalize(roots.worktree ?? "")) &&
                        !bare(posix.normalize(word)).includes("/") &&
                        GLOB.test(word)
                      ? "top_wildcard"
                      : "inside"
                  : resolveWord(word, base.at, roots),
          );
    // Outside or unjudgeable first, then the worktree-top wildcard.
    for (const r of verdicts) {
      if (r === "unknown_cwd")
        return { safe: false, reason: "relative_target_unknown_cwd" };
      if (r === "unsupported") return unsupported;
      if (r === "outside" || (typeof r === "object" && r.path === r.root))
        return { safe: false, reason: "target_outside_run" };
    }
    if (
      verdicts.some(
        (r) =>
          r === "top_wildcard" ||
          (typeof r === "object" && worktreeTop(r.path, roots)),
      )
    )
      return { safe: false, reason: "worktree_top_level_wildcard" };
    if (
      verdicts.some(
        (r) => typeof r === "object" && tmpdirTopUnverified(r.path, r.root),
      )
    )
      return { safe: false, reason: "tmpdir_top_level_unverified" };
    targets++;
    return;
  };

  /**
   * C-865: `find <start> … -delete` deletes below its one starting point, so
   * that point is judged as an rm target. Refused: no or several starting
   * points, a leading option other than `-P`, symlink following (`-L`, `-H`,
   * `-follow`), actions that run commands or write files, and any word that
   * may still expand (a variable other than a leading `$TMPDIR`, an unquoted
   * wildcard), since it could become an action or another starting point.
   */
  const findTarget = (
    words: readonly string[],
  ): ConfirmationSafety | undefined => {
    const args = words.slice(1);
    const plain: string[] = [];
    for (const w of args) {
      const quoted = /^(['"]).*\1$/su.test(w);
      const inner = quoted ? w.slice(1, -1) : w;
      if (/['"\\<>]/u.test(inner)) return unsupported;
      if (w.startsWith("'") && inner.includes("$")) return unsupported;
      if (/[$`]/u.test(inner.replace(/^\$TMPDIR(?![A-Za-z0-9_])/u, "")))
        return unsupported;
      if (!quoted && /[*?[\]~]/u.test(inner)) return unsupported;
      plain.push(inner);
    }
    if (plain.some((w) => FIND_REFUSED.has(w))) return unsupported;
    if (!plain.includes("-delete")) return;
    let i = 0;
    while (plain[i] === "-P") i++;
    const starts: string[] = [];
    for (; i < plain.length && !/^[-!(),]/u.test(plain[i] ?? ""); i++)
      starts.push(args[i] as string);
    const [start] = starts;
    if (start === undefined || starts.length > 1) return unsupported;
    return target(start);
  };

  /** One simple command; a verdict ends the judgement. */
  const judge = (raw: readonly string[]): ConfirmationSafety | undefined => {
    if (bound.size) {
      // Nothing else may (re)set a bound variable.
      const plain = raw.map((w) => w.replace(/['"\\]/gu, ""));
      const program = plain[0] ? name(plain[0]) : undefined;
      if (
        (program && VARIABLE_SETTERS.has(program)) ||
        (program &&
          ["printf", "print"].includes(program) &&
          plain.some((w) => /^-[A-Za-z]*v/u.test(w))) ||
        plain.some((w) =>
          [...bound].some(
            (n) =>
              w === n ||
              w.startsWith(`${n}=`) ||
              w.startsWith(`${n}+=`) ||
              w.startsWith(`${n}[`),
          ),
        )
      )
        return unsupported;
    }
    // Environment prefixes are not interpreted.
    if (raw[0] && /^[A-Za-z_][A-Za-z0-9_]*\+?=/u.test(raw[0]))
      return unsupported;
    const words = raw.map(expand);
    const program = words[0] && name(words[0]);
    if (!program) return;
    if (words.slice(1).some((w) => ["rm", "rmdir"].includes(name(w) ?? "")))
      return unsupported;
    // C-865: find's deleting or command-running actions anywhere but in a
    // plain `find` (`nice find … -delete`, `gfind`, …) are not judged.
    if (
      program !== "find" &&
      words.slice(1).some((w) => FIND_ACTIONS.has(w.replace(/['"\\]/gu, "")))
    )
      return unsupported;
    if (program === "cd") {
      const dest = words[1];
      if (!dest || words.length > 2 || dest.startsWith("-")) {
        add("unknown");
        return;
      }
      if (/[*?[\]]/u.test(dest)) return unsupported;
      const absolute = resolveWord(dest, null, roots);
      if (absolute === "unsupported") return unsupported;
      // V-3627: with an empty TMPDIR, `cd $TMPDIR` is a bare `cd` into
      // $HOME. Landing on the TMPDIR root itself leaves the cwd unknown.
      const landed = (r: { path: string }): Cwd =>
        r.path === TMPDIR_ROOT ? "unknown" : { at: r.path };
      if (absolute !== "unknown_cwd") {
        add(absolute === "outside" ? "outside" : landed(absolute));
        return;
      }
      for (const base of [...cwds]) {
        if (typeof base === "string") continue;
        if ("within" in base) {
          if (relativeEscapes(dest)) add("unknown");
          continue;
        }
        const r = resolveWord(dest, base.at, roots);
        if (r === "unsupported") return unsupported;
        add(typeof r === "object" ? landed(r) : "outside");
      }
      return;
    }
    if (program === "find") return findTarget(words);
    if (program !== "rm" && program !== "rmdir") return;
    let options = true;
    for (const word of words.slice(1)) {
      if (options && word === "--") {
        options = false;
        continue;
      }
      if (options && word.startsWith("-")) {
        // C-865: `rmdir -p` also removes the target's parents.
        if (program === "rmdir" && !RMDIR_OPTIONS.has(word)) return unsupported;
        continue;
      }
      const verdict = target(word);
      if (verdict) return verdict;
    }
    return;
  };

  for (let i = 0; i < segments.length; i++) {
    const { words, before, after } = segments[i] as (typeof segments)[number];
    // `T=/abs`: runs for sure (no `&&`, `||`, pipe or background around it).
    const assigned = words.length === 1 && ASSIGNMENT.exec(words[0] ?? "");
    if (assigned) {
      const [, variable = "", raw = ""] = assigned;
      const value = literal(raw);
      if (
        value === undefined ||
        !bindable(variable) ||
        bound.has(variable) ||
        ![null, ";", "\n"].includes(before) ||
        ![null, ";", "\n", "&&"].includes(after)
      )
        return unsupported;
      vars.set(variable, value);
      bound.add(variable);
      continue;
    }
    // `for x in a b; do …; done`, not nested, over literal words only.
    const [, variable = "", keyword, ...list] = words;
    const items = list.map(literal);
    const end = segments.findIndex(
      (s, j) => j > i && s.words.length === 1 && s.words[0] === "done",
    );
    const body = segments.slice(i + 1, end);
    if (
      words[0] !== "for" ||
      !bindable(variable) ||
      bound.has(variable) ||
      keyword !== "in" ||
      !items.length ||
      items.some((v) => v === undefined) ||
      ![";", "\n"].includes(after ?? "") ||
      end < 0 ||
      body[0]?.words[0] !== "do"
    ) {
      // Anything else as before: segment by segment, so an rm after `do`
      // stays unsupported (and with a bound variable, `for` is a setter).
      const verdict = judge(words);
      if (verdict) return verdict;
      continue;
    }
    // Inside the body a nested `for` or `select` is a variable setter.
    bound.add(variable);
    for (const item of items as string[]) {
      vars.set(variable, item);
      for (const [k, s] of body.entries()) {
        const verdict = judge(k ? s.words : s.words.slice(1));
        if (verdict) return verdict;
      }
    }
    // After the loop it holds the last item; not relied on.
    vars.delete(variable);
    i = end;
  }
  return targets ? { safe: true } : { safe: false, reason: "no_rm_target" };
}

/**
 * C-852: whether a host operator may answer this confirmation with Enter.
 * Only a Claude Code dangerous-rm prompt whose every rm, rmdir and
 * `find -delete` target (C-865) lies strictly
 * inside the Run's private TMPDIR, its own run `temporary` directory (C-860)
 * or its worktree, or a folder-trust prompt
 * for the Assignment's own worktree, with the affirmative option highlighted.
 * A wrapped command must be safe read both ways (rows joined with and
 * without a space), so a wrap can never hide a target.
 */
export function confirmationSafety(
  found: AgentConfirmation,
  roots: ConfirmationRoots,
): ConfirmationSafety {
  if (found.kind === "trust_folder") {
    if (!found.selected_yes)
      return { safe: false, reason: "selection_not_yes" };
    return found.raw &&
      roots.worktree &&
      posix.normalize(found.raw) === posix.normalize(roots.worktree)
      ? { safe: true }
      : { safe: false, reason: "folder_not_worktree" };
  }
  if (found.kind !== "dangerous_rm")
    return { safe: false, reason: "kind_not_confirmable" };
  if (!found.raw || !found.rows.length)
    return { safe: false, reason: "command_unreadable" };
  if (!found.selected_yes) return { safe: false, reason: "selection_not_yes" };
  // A truncated row hides part of the command.
  if (found.rows.some((r) => r.endsWith("…") || r.endsWith("...")))
    return { safe: false, reason: "command_unreadable" };
  // Without the dashed frame, a description may be printed under the
  // command. A last row with no shell syntax at all is taken as that row.
  const rows =
    !found.delimited &&
    found.rows.length > 1 &&
    DESCRIPTION.test(found.rows.at(-1) ?? "")
      ? found.rows.slice(0, -1)
      : found.rows;
  for (const reading of [rows.join(" "), rows.join("")]) {
    const verdict = rmTargetsSafe(reading, roots);
    if (!verdict.safe) return verdict;
  }
  return { safe: true };
}

const DESCRIPTION = /^[\p{L}\p{N}][\p{L}\p{N} ,.:()–—-]*$/u;

/** Plain-language refusal reasons for the tool response. */
export function confirmationRefusalText(reason: string) {
  return (
    (
      {
        kind_not_confirmable:
          "只代按 Claude Code 的 Dangerous rm（含 rmdir）确认和本工作区的信任文件夹确认，其它确认框交 PM",
        command_unreadable: "屏幕上读不全命令原文，判定不了",
        selection_not_yes: "确认框当前选中的不是“Yes”，不代按",
        construct_unsupported:
          "命令里有判定不了的写法（命令替换、没在命令里用字面量赋值的变量、引号、管道传给 rm、rmdir -p、find 跟随链接或多个起点、find -exec 等）",
        no_rm_target: "命令里找不到 rm、rmdir 或 find -delete 的目标",
        target_outside_run:
          "删除目标不在本 Run 的临时目录或工作区内（或就是根目录本身）",
        relative_target_unknown_cwd:
          "rm 用了相对路径，且命令里没有先 cd 到本 Run 的临时目录或工作区，判定不了",
        folder_not_worktree: "要信任的目录不是该指派的工作区",
        tmpdir_top_level_unverified:
          "rm 的目标在 $TMPDIR 顶层（通配符或常见系统目录名）；会话私有临时目录若没建成，$TMPDIR 可能为空，命令会落到根目录，不代按",
        worktree_top_level_wildcard:
          "rm 用通配符删工作区顶层（可能清空整个工作区，含未提交改动），不代按",
        no_confirmation: "屏幕上没有识别到确认框",
        screen_unreadable: "读不到该会话的终端屏幕",
        screen_changed: "按键前确认框已变化，没有发送按键",
        no_session: "该指派没有在运行的终端",
        not_managed: "只能处理受管工作项指派的会话",
        run_not_started: "该指派没有在跑的 Run",
        key_failed: "按键发送失败",
        locked: "该指派正在启动、交接或执行其它主机操作，稍后再试",
        session_changed: "会话已更换或指派已不在运行，请重新读取诊断",
      } as Record<string, string>
    )[reason] ?? reason
  );
}
