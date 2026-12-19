import { expect, test } from "vitest";
import { cancelHumanAction, completeHumanAction } from "../index.js";
import {
  type GithubAppCoverageCheck,
  reconcileGithubAppAction,
} from "./github-app-action.js";
import { listNeedsYou } from "./queries.js";
import { actor, apply, fixture, human, ports, value } from "./test-fixtures.js";

const missing: GithubAppCoverageCheck = {
  repo: "IndieMiao/demo",
  app: "cardigan-checks",
  install_url:
    "https://github.com/apps/cardigan-checks/installations/new/permissions?target_id=42",
  covered: false,
};
const covered: GithubAppCoverageCheck = { ...missing, covered: true };

test("C-1041: an uncovered repository opens one owner action with the install link; the passing recheck closes it", () => {
  const io = ports();
  let state = fixture();
  const system = { kind: "system" as const, project_id: state.project_id };
  const opened = value(reconcileGithubAppAction(state, system, missing, io));
  expect(opened.events.map((e) => [e.type, e.payload])).toEqual([
    [
      "human_action_requested",
      expect.objectContaining({ github_app: "github-app", repo: missing.repo }),
    ],
  ]);
  state = apply(state, opened);
  const [action] = state.human_actions;
  expect(action).toMatchObject({
    requested_by: "system",
    status: "open",
    category: "account",
    triage: "human",
    blocked_work_items: [],
  });
  expect(action?.card_id).toBeUndefined();
  // Markdown link: the Workbench renders it clickable (linkify is off).
  expect(action?.instructions).toContain(
    `[GitHub App 安装页](${missing.install_url})`,
  );
  expect(action?.instructions).toContain(missing.repo);
  expect(
    value(listNeedsYou(state, human)).data.human_actions.map((h) => h.id),
  ).toContain(action?.id);

  // Still uncovered: nothing new.
  expect(
    value(reconcileGithubAppAction(state, system, missing, io)).events,
  ).toEqual([]);

  // A different link (the owner installed on the account but not this repo)
  // refreshes the open action in place.
  const relinked = value(
    reconcileGithubAppAction(
      state,
      system,
      {
        ...missing,
        install_url: "https://github.com/settings/installations/7",
      },
      io,
    ),
  );
  expect(relinked.events.map((e) => e.type)).toEqual([
    "github_app_action_updated",
  ]);
  state = apply(state, relinked);
  expect(state.human_actions).toHaveLength(1);
  expect(state.human_actions[0]?.instructions).toContain(
    "https://github.com/settings/installations/7",
  );

  const closed = value(reconcileGithubAppAction(state, system, covered, io));
  expect(closed.events.map((e) => [e.type, e.payload])).toEqual([
    [
      "human_action_cancelled",
      expect.objectContaining({
        human_action_id: action?.id,
        source: "github_app_rechecked",
      }),
    ],
  ]);
  state = apply(state, closed);
  expect(state.human_actions[0]).toMatchObject({
    status: "cancelled",
    cancellation: { source: "github_app_rechecked", by: "system" },
  });
  expect(
    value(reconcileGithubAppAction(state, system, covered, io)).events,
  ).toEqual([]);
});

test("C-1041: each repository has its own action", () => {
  const io = ports();
  let state = fixture();
  const system = { kind: "system" as const, project_id: state.project_id };
  state = apply(
    state,
    value(reconcileGithubAppAction(state, system, missing, io)),
  );
  const other = { ...missing, repo: "IndieMiao/other" };
  state = apply(
    state,
    value(reconcileGithubAppAction(state, system, other, io)),
  );
  expect(state.human_actions.map((h) => h.status)).toEqual(["open", "open"]);
  const [demo, otherAction] = state.human_actions.map((h) => h.id);
  state = apply(
    state,
    value(reconcileGithubAppAction(state, system, covered, io)),
  );
  const status = (id?: string) =>
    state.human_actions.find((h) => h.id === id)?.status;
  expect([status(demo), status(otherAction)]).toEqual(["cancelled", "open"]);
});

test("C-1041: marked done while still uncovered reopens; cancelled by the owner waits for a passing recheck", () => {
  const io = ports();
  let state = fixture();
  const system = { kind: "system" as const, project_id: state.project_id };
  state = apply(
    state,
    value(reconcileGithubAppAction(state, system, missing, io)),
  );
  const first = state.human_actions[0]?.id;
  if (!first) throw new Error("missing action");
  // Account category: the system can never mark it done for the owner.
  expect(
    completeHumanAction(
      state,
      system,
      { human_action_id: first, text: "已完成" },
      io,
    ).ok,
  ).toBe(false);
  state = apply(
    state,
    value(
      completeHumanAction(
        state,
        human,
        { human_action_id: first, text: "装好了" },
        io,
      ),
    ),
  );
  const reopened = value(reconcileGithubAppAction(state, system, missing, io));
  expect(reopened.events.map((e) => e.type)).toEqual([
    "human_action_requested",
  ]);
  state = apply(state, reopened);
  const second = state.human_actions[1];
  if (!second) throw new Error("missing reopened action");
  expect(second?.instructions).toContain("仍未覆盖");
  // Refreshing the reopened action keeps the note.
  state = apply(
    state,
    value(
      reconcileGithubAppAction(
        state,
        system,
        {
          ...missing,
          install_url: "https://github.com/settings/installations/7",
        },
        io,
      ),
    ),
  );
  expect(state.human_actions[1]?.instructions).toContain("仍未覆盖");

  state = apply(
    state,
    value(
      cancelHumanAction(
        state,
        human,
        { human_action_id: second.id, reason: "暂不装" },
        io,
      ),
    ),
  );
  expect(
    value(reconcileGithubAppAction(state, system, missing, io)).events,
  ).toEqual([]);
  state = apply(
    state,
    value(reconcileGithubAppAction(state, system, covered, io)),
  );
  expect(
    value(reconcileGithubAppAction(state, system, missing, io)).events.map(
      (e) => e.type,
    ),
  ).toEqual(["human_action_requested"]);
});

test("C-1041: only the host system of this project records the check, with a github.com link", () => {
  const io = ports();
  const state = fixture();
  const system = { kind: "system" as const, project_id: state.project_id };
  for (const caller of [
    human,
    actor(1, "coder"),
    actor(4, "pm"),
    actor(5, "host_ops"),
    { ...system, project_id: "other" },
  ])
    expect(reconcileGithubAppAction(state, caller, missing, io).ok).toBe(false);
  for (const bad of [
    { ...missing, repo: "no-slash" },
    { ...missing, repo: "IndieMiao/demo.git" },
    { ...missing, app: "Bad App" },
    {
      ...missing,
      install_url: "https://evil.example/apps/x/installations/new",
    },
    { ...missing, install_url: "javascript:alert(1)" },
    {
      ...missing,
      install_url:
        "https://github.com/apps/cardigan-checks/installations/new?token=ghs_abc",
    },
    { ...missing, install_url: "https://github.com/settings/installations/7)" },
  ] as GithubAppCoverageCheck[])
    expect(reconcileGithubAppAction(state, system, bad, io).ok).toBe(false);
});
