import { describe, expect, test } from "vitest";
import {
  DANGEROUS_RM,
  IDLE,
  MANUAL_IDLE,
  TRUST_NO,
  TRUST_YES,
  WRAPPED_RM,
} from "./__fixtures__/claude-confirmation-screens.js";
import {
  agentConfirmation,
  confirmationSafety,
  confirmationView,
} from "./agent-confirmation.js";

const roots = {
  assignment_id: "A-790",
  worktree: "/srv/cardigan-agent/worktrees/sensen-godot/A-790",
};

// C-852: Claude Code 2.1.3xx as hc renders it (SEN-C-250#20, SEN-C-190#176).
const dangerous = (command: string[], selected = 1) =>
  [
    "● Bash(cd $TMPDIR/w858; mkdir -p crops; rm -f crops/*)",
    "  ⎿  Running…",
    "────────────────────────────────────────────────────────",
    " Bash command",
    "",
    ...command.map((c) => `   ${c}`),
    "   Prepare crop directory",
    "",
    " Dangerous rm operation on statically-unresolvable target",
    "",
    " Do you want to proceed?",
    `${selected === 1 ? " ❯" : "  "} 1. Yes`,
    `${selected === 2 ? " ❯" : "  "} 2. No, and tell Claude what to do differently (esc)`,
    "",
  ].join("\n");

const idle = [
  "● Done.",
  "",
  "────────────────────────────────────────────────────────",
  "❯ ",
  "────────────────────────────────────────────────────────",
  "  ⏵⏵ bypass permissions on (shift+tab to cycle)",
].join("\n");

describe("recognition", () => {
  test("Dangerous rm: kind, command as shown and the highlighted option", () => {
    const screen = dangerous([
      "cd $TMPDIR/w858; mkdir -p crops; rm -f crops/*; ffmpeg -i in.mp4 crops/%03d.png",
    ]);
    const found = agentConfirmation(screen);
    expect(found).toMatchObject({
      kind: "dangerous_rm",
      selected: "1. Yes",
      selected_yes: true,
    });
    expect(found?.raw).toContain("rm -f crops/*");
    const view = confirmationView(screen, found ?? ({} as never));
    expect(view.kind).toBe("dangerous_rm");
    expect(view.command).toContain(
      "cd $TMPDIR/w858; mkdir -p crops; rm -f crops/*",
    );
    expect(view.excerpt.at(-1)).toMatch(/2\. No/u);
  });
  test("boxed layout of older releases", () => {
    const screen = [
      "╭──────────────────────────────────────╮",
      "│ Bash command                         │",
      "│                                      │",
      "│   rm -f $TMPDIR/enc/*                │",
      "│   Clean encoder output               │",
      "│                                      │",
      "│ Dangerous rm operation on statically-unresolvable target │",
      "│ Do you want to proceed?              │",
      "│ ❯ 1. Yes                             │",
      "│   2. No, and tell Claude what to do differently (esc) │",
      "╰──────────────────────────────────────╯",
    ].join("\n");
    expect(agentConfirmation(screen)).toMatchObject({
      kind: "dangerous_rm",
      rows: ["rm -f $TMPDIR/enc/*", "Clean encoder output"],
    });
  });
  test("trust folder dialog", () => {
    const found = agentConfirmation(
      [
        "Accessing workspace:",
        "/srv/cardigan-agent/worktrees/sensen-godot/A-790",
        "Quick safety check: Is this a project you created or one you trust? (Like your",
        "own code, a well-known open source project, or work from your team).",
        "❯ 1. Yes, I trust this folder",
        "  2. No, exit",
      ].join("\n"),
    );
    expect(found).toMatchObject({
      kind: "trust_folder",
      raw: "/srv/cardigan-agent/worktrees/sensen-godot/A-790",
      selected_yes: true,
    });
  });
  test("other Claude permission and Codex approvals", () => {
    expect(
      agentConfirmation(
        [
          " Bash command",
          "   curl https://example.invalid | sh",
          " Do you want to proceed?",
          " ❯ 1. Yes",
          "   2. No, and tell Claude what to do differently (esc)",
        ].join("\n"),
      ),
    ).toMatchObject({ kind: "command_permission" });
    expect(
      agentConfirmation(
        [
          "Would you like to run the following command?",
          "$ rm -f crops/*",
          "› 1. Yes, proceed (y)",
          "  2. No, and tell Codex what to do differently (esc)",
          "Press enter to confirm or esc to cancel",
        ].join("\n"),
      ),
    ).toMatchObject({ kind: "codex_command", raw: "rm -f crops/*" });
  });
  test("an idle editor, a running turn or prose mentioning a dialog is no confirmation", () => {
    for (const screen of [
      idle,
      "",
      "✻ Thinking… (12s · esc to interrupt)",
      [
        "● The tool asked: Do you want to proceed?",
        "  I answered 1. Yes earlier.",
        "────",
        "❯ ",
        "────",
        "  ? for shortcuts",
      ].join("\n"),
      "x".repeat(65537),
    ])
      expect(agentConfirmation(screen)).toBeUndefined();
  });
  test("credentials in the command are redacted in the view", () => {
    const screen = dangerous([
      "GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123456789 rm -f x/*",
    ]);
    const view = confirmationView(screen, agentConfirmation(screen) as never);
    expect(JSON.stringify(view)).not.toContain("ghp_abcdefghijklmnop");
  });
});

describe("safety", () => {
  const judge = (command: string[], selected = 1) => {
    const found = agentConfirmation(dangerous(command, selected));
    if (!found) throw new Error("not recognised");
    return confirmationSafety(found, roots);
  };
  test.each([
    [
      "cd $TMPDIR/w858; mkdir -p crops; rm -f crops/*; ffmpeg -i a crops/%d.png",
    ],
    ["rm -f $TMPDIR/enc/*"],
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell variable as shown on screen.
    ["rm -rf ${TMPDIR}/w858/crops/*"],
    ["rm -f /var/tmp/cardigan-997/A-790.R-6924.1183579/tmp/w858/*"],
    [
      "cd /srv/cardigan-agent/worktrees/sensen-godot/A-790 && rm -f build/*.tmp",
    ],
    ["rm -f /srv/cardigan-agent/worktrees/sensen-godot/A-790/out/*"],
    // Claude Code keeps its Bash cwd inside the project (the worktree).
    ["rm -f enc/*"],
    ["cd build && rm -rf out/*"],
  ])("safe: %s", (command) => {
    expect(judge([command])).toEqual({ safe: true });
  });
  test.each([
    ["rm -f ../enc/*", "target_outside_run"],
    ["rm -rf .", "target_outside_run"],
    ["rm -rf /*", "target_outside_run"],
    ["rm -rf $TMPDIR", "target_outside_run"],
    ["rm -rf $TMPDIR/../*", "target_outside_run"],
    ["rm -f $HOME/x/*", "construct_unsupported"],
    ["rm -f ~/x/*", "construct_unsupported"],
    ["rm -f $(pwd)/x/*", "construct_unsupported"],
    ["rm -f /var/tmp/cardigan-997/A-791.R-1.2/tmp/*", "target_outside_run"],
    [
      "rm -f /srv/cardigan-agent/worktrees/sensen-godot/A-7900/*",
      "target_outside_run",
    ],
    // A cd may fail and leave the previous cwd; one outside is enough.
    ["cd /etc; rm -f *", "target_outside_run"],
    ["cd $TMPDIR/x; cd ../..; rm -f y/*", "relative_target_unknown_cwd"],
    ["cd; rm -f x/*", "relative_target_unknown_cwd"],
    ["export TMPDIR=/; rm -rf $TMPDIR/*", "construct_unsupported"],
    ["cd $TMPDIR/a; rm -f x/* /home/agent/*", "target_outside_run"],
    ["find $TMPDIR -name x | xargs rm -f", "construct_unsupported"],
    ["X=1 rm -f $TMPDIR/*", "construct_unsupported"],
    ["rm -f $TMPDIR/x/*; \\rm -rf /home/agent/x", "target_outside_run"],
    ['rm -f $TMPDIR/x/*; "rm" -rf /home/agent/x', "target_outside_run"],
    ["rm -f $TMPDIR/x/*; /bin/rm -rf /home/agent/x", "target_outside_run"],
    ["rm -f $TMPDIR/x/*; nice rm -rf /home/agent/x", "construct_unsupported"],
    // V-3623: a trailing slash names the root itself (`rm -rf dir/` removes dir).
    [
      "rm -rf /srv/cardigan-agent/worktrees/sensen-godot/A-790/",
      "target_outside_run",
    ],
    [
      "rm -rf /srv/cardigan-agent/worktrees/sensen-godot/A-790/./",
      "target_outside_run",
    ],
    [
      "rm -rf /srv/cardigan-agent/worktrees/sensen-godot/A-790/ /srv/cardigan-agent/worktrees/sensen-godot/A-790/x/*",
      "target_outside_run",
    ],
    ["rm -rf $TMPDIR/", "target_outside_run"],
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell variable as shown on screen.
    ["rm -rf ${TMPDIR}/ $TMPDIR/a/*", "target_outside_run"],
    [
      "rm -rf /var/tmp/cardigan-997/A-790.R-6924.1183579/ x",
      "target_outside_run",
    ],
    ["cd $TMPDIR/x; rm -rf ./", "target_outside_run"],
    ["rm -rf ./", "target_outside_run"],
    // V-3622 / V-3623 suggestions.
    ["rm -f $TMPDIR/x; $'rm' -rf /etc", "construct_unsupported"],
    ["rm -f $TMPDIR/x; RM -rf /etc", "target_outside_run"],
    ["printf -v TMPDIR %s /home; rm -rf $TMPDIR/*", "construct_unsupported"],
    ["read TMPDIR < /tmp/x; rm -rf $TMPDIR/*", "construct_unsupported"],
    [
      "rm -rf /srv/cardigan-agent/worktrees/sensen-godot/A-790/*",
      "worktree_top_level_wildcard",
    ],
    ["rm -rf *", "worktree_top_level_wildcard"],
    // V-3625: $TMPDIR may be empty if the private TMPDIR was never set up.
    ["rm -rf $TMPDIR/*", "tmpdir_top_level_unverified"],
    ["rm -rf $TMPDIR/.*", "tmpdir_top_level_unverified"],
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell variable as shown on screen.
    ["rm -rf ${TMPDIR}/*", "tmpdir_top_level_unverified"],
    ["rm -rf $TMPDIR/home", "tmpdir_top_level_unverified"],
    ["rm -rf $TMPDIR/home/agent", "tmpdir_top_level_unverified"],
    ["rm -rf $TMPDIR/Users/x", "tmpdir_top_level_unverified"],
    ["rm -rf $TMPDIR/etc/*", "tmpdir_top_level_unverified"],
    // V-3627: with an empty TMPDIR, `cd $TMPDIR` goes to $HOME.
    ["cd $TMPDIR && rm -rf worktrees/x/*", "relative_target_unknown_cwd"],
    ["cd $TMPDIR; rm -rf worktrees/x/*", "relative_target_unknown_cwd"],
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell variable as shown on screen.
    ["cd ${TMPDIR} && rm -rf .cache/x/*", "relative_target_unknown_cwd"],
    ["cd $TMPDIR/ && rm -rf Documents/x/*", "relative_target_unknown_cwd"],
    ["cd $TMPDIR/x && cd .. && rm -rf y/*", "relative_target_unknown_cwd"],
    [
      "rm -rf /var/tmp/cardigan-997/A-790.R-6924.1183579/*",
      "tmpdir_top_level_unverified",
    ],
    ["rm -f $TMPDIR/*/x", "construct_unsupported"],
  ])("unsafe: %s", (command, reason) => {
    expect(judge([command])).toEqual({ safe: false, reason });
  });
  test("a wrapped command must be safe read both ways", () => {
    expect(
      judge([
        "rm -rf /var/tmp/cardigan-997/A-790.R-1.2/tmp/",
        "../../../../etc",
      ]),
    ).toEqual({ safe: false, reason: "target_outside_run" });
    expect(judge(["rm -f $TMPDIR/a/*", "/"])).toMatchObject({ safe: false });
    expect(judge(["rm -f $TMPDIR/w858/cr…"])).toEqual({
      safe: false,
      reason: "command_unreadable",
    });
  });
  test("only the session's own launch Run TMPDIR counts when it is known", () => {
    const found = agentConfirmation(
      dangerous([
        "rm -f /var/tmp/cardigan-997/A-790.R-6924.1183579/tmp/w858/*",
      ]),
    );
    expect(
      confirmationSafety(found as never, { ...roots, session_run: "R-6924" }),
    ).toEqual({ safe: true });
    expect(
      confirmationSafety(found as never, { ...roots, session_run: "R-7000" }),
    ).toEqual({ safe: false, reason: "target_outside_run" });
  });
  test("V-3625: a wildcard in $TMPDIR reached by cd is refused too", () => {
    const found = agentConfirmation(dangerous(["cd $TMPDIR && rm -rf *"]));
    expect(
      confirmationSafety(found as never, { ...roots, worktree: null }),
    ).toEqual({ safe: false, reason: "relative_target_unknown_cwd" });
    const only = agentConfirmation(
      dangerous(["rm -f $TMPDIR/a/x; cd $TMPDIR && rm -rf ./*"]),
    );
    expect(confirmationSafety(only as never, roots)).toMatchObject({
      safe: false,
    });
  });
  test("without a worktree a relative target cannot be judged", () => {
    const found = agentConfirmation(dangerous(["rm -f enc/*"]));
    expect(
      confirmationSafety(found as never, { ...roots, worktree: null }),
    ).toEqual({ safe: false, reason: "relative_target_unknown_cwd" });
  });
  test("the highlighted option must be Yes", () => {
    expect(judge(["rm -f $TMPDIR/x/*"], 2)).toEqual({
      safe: false,
      reason: "selection_not_yes",
    });
  });
  test("other kinds are never confirmed; trust only for the own worktree", () => {
    const codex = agentConfirmation(
      [
        "Would you like to run the following command?",
        "$ rm -f $TMPDIR/x/*",
        "› 1. Yes, proceed (y)",
        "  2. No, and tell Codex what to do differently (esc)",
        "Press enter to confirm or esc to cancel",
      ].join("\n"),
    );
    expect(confirmationSafety(codex as never, roots)).toEqual({
      safe: false,
      reason: "kind_not_confirmable",
    });
    const trust = (path: string, yes = true) =>
      confirmationSafety(
        agentConfirmation(
          [
            "Accessing workspace:",
            path,
            "Is this a project you created or one you trust?",
            `${yes ? "❯ " : "  "}1. Yes, I trust this folder`,
            `${yes ? "  " : "❯ "}2. No, exit`,
          ].join("\n"),
        ) as never,
        roots,
      );
    expect(trust(roots.worktree)).toEqual({ safe: true });
    expect(trust("/home/agent")).toEqual({
      safe: false,
      reason: "folder_not_worktree",
    });
    expect(trust(roots.worktree, false)).toEqual({
      safe: false,
      reason: "selection_not_yes",
    });
  });
});

describe("C-860: the Run's own worker temporary directory, literal variables and loops", () => {
  const T =
    "/Users/cardigan-workers/sensen-godot/runs/sensen-godot/A-908/temporary";
  const own = {
    assignment_id: "A-908",
    worktree:
      "/Users/cardigan-workers/sensen-godot/worktrees/sensen-godot/A-908",
    run_temporary: T,
  };
  const judge = (command: string, at = own) => {
    const found = agentConfirmation(dangerous([command]));
    if (!found) throw new Error("not recognised");
    return confirmationSafety(found, at);
  };
  // SEN-H-182: the Run cleaning its own temporary directory.
  const original = `T=${T}; ls $T; for d in src-new apk-new res-new shots; do [ -e "$T/$d" ] && rm -rf "$T/$d"; done; ls $T; du -sh $T`;
  test("SEN-H-182: the original command is confirmable", () => {
    expect(judge(original)).toEqual({ safe: true });
  });
  test.each([
    [`rm -rf ${T}/shots`],
    [`cd ${T} && rm -rf shots apk-new`],
    [`T=${T}; rm -rf $T/x`],
    [`T="${T}" && rm -rf "$T/x" $T/y/*`],
    [`T='${T}'; rm -rf "$T/x"`],
    [`T=${T}; D=shots; rm -rf "$T/$D"`],
    ["for d in a b; do rm -rf $TMPDIR/w/$d; done"],
    [`for d in a b; do cd ${T}/$d && rm -rf out; done`],
    [`T=${T}; for d in a b; do\trm -rf "$T/$d"; done`],
    // A loop that is not over literals is judged segment by segment as before.
    ["for f in *.png; do convert $f x.jpg; done; rm -f $TMPDIR/w/crops/*"],
  ])("safe: %s", (command) => {
    expect(judge(command)).toEqual({ safe: true });
  });
  test.each([
    // Another Assignment's or project's temporary, the run dir, the repo.
    [original.replace("A-908", "A-909"), "target_outside_run"],
    [original.replace("runs/sensen-godot", "runs/other"), "target_outside_run"],
    [
      original.replace(
        T,
        "/Users/cardigan-workers/sensen-godot/repos/sensen-godot",
      ),
      "target_outside_run",
    ],
    [original.replace("/temporary", ""), "target_outside_run"],
    [
      original.replace("/temporary", "/temporary/../token"),
      "target_outside_run",
    ],
    // The directory itself, its parent, a wildcard at its top.
    [`T=${T}; rm -rf $T`, "target_outside_run"],
    [`T=${T}; rm -rf $T/`, "target_outside_run"],
    [`T=${T}; rm -rf $T/..`, "target_outside_run"],
    [`T=${T}; rm -rf "$T/../x"`, "target_outside_run"],
    [`T=${T}; for d in a ..; do rm -rf "$T/$d"; done`, "target_outside_run"],
    [`T=${T}; rm -rf $T/*`, "tmpdir_top_level_unverified"],
    // Unassigned variables, command substitution and other expansions.
    [`for d in a; do rm -rf "$U/$d"; done`, "construct_unsupported"],
    ['rm -rf "$T/x"', "construct_unsupported"],
    [`T=$(pwd); rm -rf $T/x`, "construct_unsupported"],
    ["T=`pwd`; rm -rf $T/x", "construct_unsupported"],
    [`T=$HOME/x; rm -rf $T/y`, "construct_unsupported"],
    [`T=~/x; rm -rf $T/y`, "construct_unsupported"],
    [`T=${T}/*; rm -rf $T`, "construct_unsupported"],
    [`T=${T}; rm -rf '$T/x'`, "construct_unsupported"],
    [`T=${T}; rm -rf \${T}/x`, "construct_unsupported"],
    [`for d in $(ls); do rm -rf "${T}/$d"; done`, "construct_unsupported"],
    [`for d in *; do rm -rf "${T}/$d"; done`, "construct_unsupported"],
    [`for d; do rm -rf "${T}/$d"; done`, "construct_unsupported"],
    [`for d in a; do rm -rf "${T}/$d"`, "construct_unsupported"],
    [
      `for d in a; do for e in b; do rm -rf "${T}/$d/$e"; done; done`,
      "construct_unsupported",
    ],
    [
      `for d in a; do rm -rf "${T}/$d"; done; rm -rf ${T}/$d`,
      "construct_unsupported",
    ],
    // An assignment that may not run, or something else setting the variable.
    [`T=/etc; T=${T}; rm -rf $T/x`, "construct_unsupported"],
    [`T=/etc; false && T=${T}; rm -rf $T/x`, "construct_unsupported"],
    [`T=${T} | true; rm -rf $T/x`, "construct_unsupported"],
    [`T=${T} & rm -rf $T/x`, "construct_unsupported"],
    [`T=${T}; read T < /tmp/x; rm -rf $T/x`, "construct_unsupported"],
    [`T=${T}; declare T=/etc; rm -rf $T/x`, "construct_unsupported"],
    [`T=${T}; printf -v T /etc; rm -rf $T/x`, "construct_unsupported"],
    [`T=${T}; T+=/../..; rm -rf $T/x`, "construct_unsupported"],
    [`T=${T}; for T in /etc; do :; done; rm -rf $T/x`, "construct_unsupported"],
    [`T=${T}; X=1 rm -rf $T/x`, "construct_unsupported"],
    // Screen rows are joined, so a line break reads as a prefix assignment.
    [`T=${T}\nrm -rf "$T/x"`, "construct_unsupported"],
    // Shell-special names are never bound.
    [`IFS=/; T=${T}; rm -rf $T/x`, "construct_unsupported"],
    [`RANDOM=${T}; rm -rf $RANDOM/x`, "construct_unsupported"],
    [`for path in a; do rm -rf ${T}/$path; done`, "construct_unsupported"],
    // A cd in a literal loop body moves the working directory.
    ["for d in a; do cd /etc; done; rm -rf x", "target_outside_run"],
    [
      `T=${T}; for f in *.png; do echo $f; done; rm -rf $T/x`,
      "construct_unsupported",
    ],
    // zsh modifiers and subscripts change the expanded value.
    [
      `T=${T}; for d in ..; do rm -rf "$T/$d[1,2]"; done`,
      "construct_unsupported",
    ],
    [`T=${T}/x; rm -rf $T:h`, "construct_unsupported"],
    // V-3636: an unbound longer name never falls back to a bound prefix.
    [`T=${T}/sub/; cd ..; rm -rf $Tx[a-z]*`, "construct_unsupported"],
    [`T=${T}/sub/; rm -rf $Tx[a-z]*`, "construct_unsupported"],
    [`T=${T}/sub/; rm -rf "$Tx[a-z]*"`, "construct_unsupported"],
    [`T=${T}/sub/; rm -rf $Tx:h`, "construct_unsupported"],
    [`T=${T}; rm -rf $Tx/y`, "construct_unsupported"],
    [
      `T=${T}; for d in a; do rm -rf "$T/$dd[1]"; done`,
      "construct_unsupported",
    ],
    [`T=${T}; for d in =ls; do rm -rf $d; done`, "construct_unsupported"],
    // An expanded program name is still judged.
    [`R=rm; T=${T}; rm -rf $T/x; $R -rf /etc`, "target_outside_run"],
  ])("unsafe: %s", (command, reason) => {
    expect(judge(command)).toEqual({ safe: false, reason });
  });
  test("only the Assignment's own directory, when the host knows it", () => {
    expect(judge(original, { ...own, run_temporary: null })).toEqual({
      safe: false,
      reason: "target_outside_run",
    });
    expect(
      judge(original, { ...own, run_temporary: "runs/x/temporary" }),
    ).toEqual({
      safe: false,
      reason: "target_outside_run",
    });
  });
});

describe("Claude Code 2.1.330 screens", () => {
  const fixtureRoots = {
    assignment_id: "A-1",
    worktree: "/worker/worktrees/fixture/A-1",
  };
  test("Dangerous rm: the command between the dashed rules, Yes highlighted, safe", () => {
    const found = agentConfirmation(DANGEROUS_RM);
    expect(found).toMatchObject({
      kind: "dangerous_rm",
      raw: "cd $TMPDIR/w858; mkdir -p crops; rm -f crops/*",
      delimited: true,
      selected: "1. Yes",
      selected_yes: true,
    });
    expect(confirmationSafety(found as never, fixtureRoots)).toEqual({
      safe: true,
    });
    const view = confirmationView(DANGEROUS_RM, found as never);
    expect(view.command).toBe("cd $TMPDIR/w858; mkdir -p crops; rm -f crops/*");
    expect(view.excerpt.at(-1)).toBe("Esc to cancel · Tab to amend");
  });
  test("a wrapped command keeps every row and is judged as one command", () => {
    const found = agentConfirmation(WRAPPED_RM);
    expect(found?.rows).toEqual([
      "cd $TMPDIR/w858/frames-from-the-recording-of-the-long-session; mkdir -p crops thumbnails; rm -f",
      "crops/* thumbnails/*; ffmpeg -hide_banner -loglevel error -i input.mp4 -vf fps=1",
      "crops/frame-%04d.png",
    ]);
    expect(confirmationSafety(found as never, fixtureRoots)).toEqual({
      safe: true,
    });
    // The same frame around a target outside the Run is refused.
    const outside = agentConfirmation(
      WRAPPED_RM.replace(
        "│ crops/* thumbnails/*;",
        "│ /home/agent/* thumbnails/*;",
      ),
    );
    expect(confirmationSafety(outside as never, fixtureRoots)).toEqual({
      safe: false,
      reason: "target_outside_run",
    });
  });
  test("trust folder: only with Yes highlighted for the own worktree", () => {
    const no = agentConfirmation(TRUST_NO);
    expect(no).toMatchObject({
      kind: "trust_folder",
      raw: "/worker/worktrees/fixture/A-1",
      selected: "No, exit",
      selected_yes: false,
    });
    expect(confirmationSafety(no as never, fixtureRoots)).toEqual({
      safe: false,
      reason: "selection_not_yes",
    });
    const yes = agentConfirmation(TRUST_YES);
    expect(yes).toMatchObject({ kind: "trust_folder", selected_yes: true });
    expect(confirmationSafety(yes as never, fixtureRoots)).toEqual({
      safe: true,
    });
  });
  test("idle editors are no confirmation", () => {
    expect(agentConfirmation(IDLE)).toBeUndefined();
    expect(agentConfirmation(MANUAL_IDLE)).toBeUndefined();
  });
  test("an answered dialog left above an editor is no confirmation", () => {
    expect(agentConfirmation(`${DANGEROUS_RM}\n${IDLE}`)).toBeUndefined();
    // V-3622: trust-dialog text in the conversation above an editor is none.
    expect(agentConfirmation(`${TRUST_YES}\n${IDLE}`)).toBeUndefined();
  });
});

describe("C-865: rmdir and find -delete targets", () => {
  const own = {
    assignment_id: "A-1081",
    worktree:
      "/Users/cardigan-workers/sensen-godot/worktrees/sensen-godot/A-1081",
    run_temporary:
      "/Users/cardigan-workers/sensen-godot/runs/sensen-godot/A-1081/temporary",
  };
  const T = own.run_temporary;
  // Claude Code titles this one "Dangerous rmdir operation".
  const rmdirScreen = (command: string) =>
    [
      " Bash command",
      " Clean QA scratch directories",
      "╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌",
      ` ${command}`,
      "╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌",
      " │ Dangerous rmdir operation on '$TMPDIR/$d': Claude Code can't resolve this target",
      "",
      " Do you want to proceed?",
      " ❯ 1. Yes",
      "   2. No",
      "",
      " Esc to cancel · Tab to amend",
    ].join("\n");
  const judge = (command: string) => {
    const found = agentConfirmation(rmdirScreen(command));
    if (!found) throw new Error("not recognised");
    return confirmationSafety(found, own);
  };
  // SEN-H-187: a tester cleaning its own TMPDIR.
  const original =
    'for d in qa-cur apk-d926 apk-qa926; do find "$TMPDIR/$d" -mindepth 1 -delete && rmdir "$TMPDIR/$d"; done; ls $TMPDIR | head -50';
  test("the Dangerous rmdir title is a dangerous_rm confirmation", () => {
    expect(agentConfirmation(rmdirScreen(original))).toMatchObject({
      kind: "dangerous_rm",
      raw: original,
      delimited: true,
      selected_yes: true,
    });
  });
  test("SEN-H-187: the original command is confirmable", () => {
    expect(judge(original)).toEqual({ safe: true });
  });
  test.each([
    ["rmdir $TMPDIR/qa-cur"],
    ["rmdir -v -- $TMPDIR/qa-cur"],
    [`find ${T}/shots -delete`],
    [`find -P ${T}/shots -type f -name '*.png' -delete`],
    [`T=${T}; find "$T/shots" -mindepth 1 -delete; rmdir "$T/shots"`],
    ["cd build && find out -mindepth 1 -delete"],
    ["find $TMPDIR/x -mindepth 1 ! -name keep -delete"],
    // A find that deletes nothing is not judged.
    ["find / -name core -print; rm -f $TMPDIR/w/x"],
  ])("safe: %s", (command) => {
    expect(judge(command)).toEqual({ safe: true });
  });
  test.each([
    // The root itself, outside the Run, another Assignment, `..`.
    ["find / -delete", "target_outside_run"],
    ["find / -mindepth 1 -delete", "target_outside_run"],
    ["find /etc -name x -delete", "target_outside_run"],
    ["find $TMPDIR -mindepth 1 -delete", "target_outside_run"],
    ["find $TMPDIR/.. -delete", "target_outside_run"],
    ["find $TMPDIR/x/.. -mindepth 1 -delete", "target_outside_run"],
    ['find "$TMPDIR/../x" -delete', "target_outside_run"],
    ["rmdir $TMPDIR/..", "target_outside_run"],
    ["rmdir $TMPDIR", "target_outside_run"],
    [`rmdir ${T}`, "target_outside_run"],
    [
      `rmdir $TMPDIR/x ${T.replace("A-1081", "A-1082")}/x`,
      "target_outside_run",
    ],
    [
      `find ${T.replace("A-1081", "A-1082")}/x -mindepth 1 -delete`,
      "target_outside_run",
    ],
    [original.replace("apk-qa926", ".."), "target_outside_run"],
    ["cd /etc; find . -delete", "target_outside_run"],
    ["find ../x -delete", "target_outside_run"],
    ["find $TMPDIR/etc -delete", "tmpdir_top_level_unverified"],
    // Several starting points, none, symlink following.
    ["find $TMPDIR/a $TMPDIR/b -delete", "construct_unsupported"],
    ["find $TMPDIR/a / -delete", "construct_unsupported"],
    ["find -delete", "construct_unsupported"],
    ["find -name x -delete", "construct_unsupported"],
    ["find -L $TMPDIR/a -delete", "construct_unsupported"],
    ["find -H $TMPDIR/a -delete", "construct_unsupported"],
    ["find $TMPDIR/a -follow -delete", "construct_unsupported"],
    ["find $TMPDIR/a -L -delete", "construct_unsupported"],
    ["find -x $TMPDIR/a -delete", "construct_unsupported"],
    ["find $TMPDIR/* -delete", "construct_unsupported"],
    ["find $TMPDIR/a -name *.png -delete", "construct_unsupported"],
    ["find $TMPDIR/a -files0-from /tmp/list -delete", "construct_unsupported"],
    // Words that may still expand into an action or a starting point.
    ["find $TMPDIR/a $X", "construct_unsupported"],
    ["find $HOME/a -delete", "construct_unsupported"],
    ["find '$TMPDIR/a' -delete", "construct_unsupported"],
    ['for d in a; do find "$TMPDIR/$e" -delete; done', "construct_unsupported"],
    // Commands run or files written by find, or its actions elsewhere.
    ["find $TMPDIR/a -exec rm -rf /etc +", "construct_unsupported"],
    ["find $TMPDIR/a -execdir true +", "construct_unsupported"],
    ["find $TMPDIR/a -fprint /etc/passwd", "construct_unsupported"],
    ["rm -f $TMPDIR/w/x; nice find / -delete", "construct_unsupported"],
    ["rm -f $TMPDIR/w/x; gfind / -delete", "construct_unsupported"],
    ["rm -f $TMPDIR/w/x; FIND / -delete", "target_outside_run"],
    ["rm -f $TMPDIR/w/x; /usr/bin/find / -delete", "target_outside_run"],
    // rmdir -p also removes the parents.
    ["rmdir -p $TMPDIR/a/b", "construct_unsupported"],
    ["rmdir --parents $TMPDIR/a/b", "construct_unsupported"],
    ["rmdir -vp $TMPDIR/a/b", "construct_unsupported"],
    ["find $TMPDIR/a -name x", "no_rm_target"],
  ])("unsafe: %s", (command, reason) => {
    expect(judge(command)).toEqual({ safe: false, reason });
  });
});
