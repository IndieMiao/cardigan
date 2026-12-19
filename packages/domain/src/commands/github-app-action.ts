import type { Actor, Event, HumanAction } from "../entities.js";
import type { HumanActionId } from "../ids.js";
import { transition } from "../transitions.js";
import type { CommandDraft, CommandPorts, CommandState } from "./core.js";
import { command, ensure, unwrap } from "./core.js";

/**
 * C-1041: the owner's to-do for a GitHub App that does not yet cover a
 * repository the GitHub bootstrap prepared. The host checks the App's
 * installation and reports each verdict here; per repository this command
 * keeps at most one open, card-less action:
 *
 * - not covered: open one carrying the direct install link, or refresh the
 *   link of the open one. An action the owner marked done while the App still
 *   does not cover the repository is reopened (the bootstrap is still
 *   waiting); one the owner cancelled is not reopened until a recheck passed.
 * - covered: the open action is closed by the system recheck, which is the
 *   signal the bootstrap continues on.
 *
 * Only the repository, the App's public slug and a github.com link reach this
 * command; never a token, JWT or key path.
 */
export const GITHUB_APP_ACTION_KEY = "github-app";
const SOURCE = "github_app_rechecked";
/** A passing recheck with nothing open to close (after the owner closed it). */
const RECOVERED = "github_app_coverage_recovered";

export interface GithubAppCoverageCheck {
  /** `owner/name` of the repository. */
  readonly repo: string;
  /** The App's public slug (`github.com/apps/<slug>`). */
  readonly app: string;
  /** Direct link to install the App or add the repository to it. */
  readonly install_url: string;
  readonly covered: boolean;
}

const NAME = "[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})";
const REPO = new RegExp(`^${NAME}/[A-Za-z0-9._-]{1,100}$`, "u");
const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/u;
/** The three link shapes the host builds; nothing else is accepted. */
const INSTALL_URL = new RegExp(
  [
    `^https://github\\.com/apps/[a-z0-9][a-z0-9-]{0,62}/installations/new(?:/permissions\\?target_id=[0-9]{1,20})?$`,
    `^https://github\\.com/settings/installations/[0-9]{1,20}$`,
    `^https://github\\.com/organizations/${NAME}/settings/installations/[0-9]{1,20}$`,
  ].join("|"),
  "u",
);

export function validGithubAppCoverageCheck(
  check: GithubAppCoverageCheck,
): boolean {
  return (
    typeof check === "object" &&
    check !== null &&
    typeof check.repo === "string" &&
    REPO.test(check.repo) &&
    !check.repo.endsWith(".git") &&
    typeof check.app === "string" &&
    SLUG.test(check.app) &&
    typeof check.install_url === "string" &&
    INSTALL_URL.test(check.install_url) &&
    typeof check.covered === "boolean"
  );
}

const ours = (d: CommandDraft, e: Event) =>
  e.actor.kind === "system" &&
  e.actor.project_id === d.state.project_id &&
  !e.card_id;

/**
 * App actions of this project for one repository, oldest first, and whether a
 * passing recheck was recorded after the newest one was requested.
 */
function appActions(d: CommandDraft, repo: string) {
  const actions = new Map(d.list("human_actions").map((h) => [h.id, h]));
  const out: HumanAction[] = [];
  let recovered = false;
  for (const e of d.state.events) {
    if (!ours(d, e)) continue;
    const p = e.payload as {
      human_action_id?: string;
      github_app?: string;
      repo?: string;
    };
    if (p.github_app !== GITHUB_APP_ACTION_KEY || p.repo !== repo) continue;
    if (e.type === RECOVERED) {
      recovered = true;
      continue;
    }
    if (e.type !== "human_action_requested") continue;
    const action = actions.get(p.human_action_id as HumanActionId);
    if (action?.requested_by !== "system" || action.card_id) continue;
    out.push(action);
    recovered = false;
  }
  return { actions: out, recovered };
}

export function githubAppInstructions(
  check: GithubAppCoverageCheck,
  reopened = false,
) {
  const owner = check.repo.split("/")[0] as string;
  return [
    `GitHub App ${check.app} 还没有覆盖仓库 ${check.repo}，Cardigan 不能在这个仓库上跑合并检查。`,
    ...(reopened ? ["上次标记完成后系统复检，App 仍未覆盖这个仓库。"] : []),
    `1. 打开 [GitHub App 安装页](${check.install_url})，选择 ${owner} 账号。`,
    `2. 仓库访问选“全部仓库”，或在“选定仓库”里勾上 ${check.repo}，保存。`,
    "3. 保存后不用回到 Cardigan 操作：系统一分钟内复检，通过后自动结项并继续接入。",
  ].join("\n");
}

function close(d: CommandDraft, action: HumanAction, reason: string) {
  d.put("human_actions", {
    ...action,
    status: unwrap(transition("human_action", action.status, "cancel")),
    cancellation: { reason, by: d.author, at: d.now, source: SOURCE },
  });
  d.emit("human_action_cancelled", undefined, {
    human_action_id: action.id,
    reason,
    source: SOURCE,
  });
}

/** Internal host check only; never called on behalf of an Agent. */
export function reconcileGithubAppAction(
  state: CommandState,
  actor: Actor,
  check: GithubAppCoverageCheck,
  ports: CommandPorts,
) {
  return command(state, actor, "record_github_app_coverage", ports, (d) => {
    ensure(
      validGithubAppCoverageCheck(check),
      "validation_failed",
      "GitHub App 覆盖复检结果无效",
    );
    const { actions, recovered } = appActions(d, check.repo);
    const open = actions.filter((a) => a.status === "open");
    const last = actions.at(-1);
    const tag = { github_app: GITHUB_APP_ACTION_KEY, repo: check.repo };
    if (check.covered) {
      if (
        !open.length &&
        last &&
        last.cancellation?.source !== SOURCE &&
        !recovered
      )
        d.emit(RECOVERED, undefined, { ...tag, app: check.app });
      for (const action of open)
        close(
          d,
          action,
          `系统复检通过：GitHub App ${check.app} 已覆盖仓库 ${check.repo}`,
        );
      return;
    }
    const [current, ...extra] = open;
    if (current) {
      // Only one open at a time; a duplicate left by an older host is folded.
      for (const action of extra) close(d, action, `已并入 ${current.id}`);
      const prior = actions[actions.indexOf(current) - 1];
      const instructions = githubAppInstructions(
        check,
        prior?.status === "done",
      );
      if (current.instructions !== instructions) {
        d.put("human_actions", { ...current, instructions });
        d.emit("github_app_action_updated", undefined, {
          ...tag,
          human_action_id: current.id,
          app: check.app,
        });
      }
      return;
    }
    // Cancelled by the owner while still uncovered: not reopened until a
    // recheck has passed in between. Marked done but still uncovered: the
    // bootstrap is still waiting, so the link comes back.
    const reopened = last?.status === "done";
    if (last && !reopened && last.cancellation?.source !== SOURCE && !recovered)
      return;
    const id = d.ids.next(d.state.project_id, "human_action");
    d.put("human_actions", {
      id,
      key: id,
      requested_by: "system",
      status: "open",
      category: "account",
      triage: "human",
      instructions: githubAppInstructions(check, reopened && !recovered),
      why_human:
        "安装 GitHub App 或把仓库加进它的授权范围，要用你的 GitHub 账号在网页上确认；Cardigan 主机不能也不会代你授权。",
      expected_return: "保存后系统复检通过会自动结项，无需回填。",
      blocked_work_items: [],
    });
    d.emit("human_action_requested", undefined, {
      ...tag,
      human_action_id: id,
      blocked_work_items: [],
      app: check.app,
    });
  });
}
