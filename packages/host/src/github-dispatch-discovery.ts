import { createHash } from "node:crypto";
import type { MergeCheckView } from "@cardigan/domain";
import type { Store } from "@cardigan/store";
import type { CheckRequest } from "./check-executor.js";
import { githubCheckScope, githubScopedRequest } from "./github-check-scope.js";
import {
  type GithubClient,
  GithubExecutorError,
  type GithubRun,
} from "./github-client.js";
import { githubDeadline } from "./github-deadline.js";
import type {
  ExternalGithubRun,
  GithubDispatchIntent,
  GithubDispatchJournal,
} from "./github-dispatch-journal.js";
import { canFinishUndispatched } from "./github-dispatch-journal.js";
import { GITHUB_POLL_DEFAULTS } from "./github-rate-limit.js";
import type { ProjectMergeGate } from "./merge-gate-config.js";
import {
  type GithubMergeGateExecutor,
  MAX_EXECUTOR_CONCURRENCY,
} from "./merge-gate-executors.js";
/** D2 uses this exact six-input expression for workflow run-name. */
export function githubCheckRunName(
  inputs: Readonly<Record<string, string>>,
): string {
  return `cardigan/${inputs.card}/${inputs.delivery}/${inputs.attempt}/${inputs.kind}/${inputs.sha}/${inputs.tree}`;
}
export interface GithubCheckContext {
  readonly card: string;
  readonly delivery: string;
  readonly baselineBranch: string;
  /** Called with validated public identity, before onReady. May persist a domain running record. */
  readonly onExternalRun?: (run: ExternalGithubRun) => void;
}
/**
 * C-876: the executor fields that name a remote dispatch: where it runs, the
 * workflow, and the credentials and bot it runs as. Polling, admission,
 * result mapping and cleanup are host policy (allow-list, so a new policy
 * field never changes identity): a restart that also changes them must still
 * prove and re-attach the run it already started.
 */
function dispatchIdentityConfig(config: GithubMergeGateExecutor) {
  return {
    name: config.name,
    type: config.type,
    repo: config.repo,
    workflow: config.workflow,
    appId: config.appId,
    installationId: config.installationId,
    privateKeyFile: config.privateKeyFile,
    botLogin: config.botLogin,
    ...(config.scopedChecks ? { scopedChecks: true } : {}),
  };
}
/** Digest of journal keys written before C-876: the whole executor config. */
function legacyDispatchConfig(config: GithubMergeGateExecutor) {
  // Cleanup policy is not dispatch identity; preserve existing durable keys.
  const dispatchConfig = { ...config };
  delete dispatchConfig.branchRetentionMs;
  delete dispatchConfig.queueWaitMs;
  // Result mapping policy (C-592), not dispatch identity.
  delete dispatchConfig.stepContract;
  if (dispatchConfig.scopedChecks === false) delete dispatchConfig.scopedChecks;
  return dispatchConfig;
}
export function githubDispatchIdentity(
  request: CheckRequest,
  context: GithubCheckContext,
  config: GithubMergeGateExecutor,
  knownKey?: string,
) {
  if (!request.attempt) throw new GithubExecutorError("security");
  const inputs = {
    sha: request.sha,
    tree: request.tree,
    card: context.card,
    delivery: context.delivery,
    attempt: request.attempt,
    kind: request.kind,
    ...(config.scopedChecks ? githubCheckScope(request) : {}),
    ...(request.workflowInputs ? { files: request.workflowInputs.files } : {}),
  };
  const digest = (...identity: unknown[]) =>
    createHash("sha256")
      .update(
        JSON.stringify([
          ...identity,
          request.project,
          context.baselineBranch,
          inputs,
        ]),
      )
      .digest("hex");
  const key = digest("v2", dispatchIdentityConfig(config));
  // A journal key written before C-876 hashed the whole config. Prove it
  // exactly against the current config; only the local admission limit
  // (C-308/C-647) may differ, never the workflow, credentials or inputs.
  if (knownKey && key !== knownKey) {
    const legacy = legacyDispatchConfig(config);
    for (let n = 1; n <= MAX_EXECUTOR_CONCURRENCY; n++)
      if (digest({ ...legacy, maxConcurrent: n }) === knownKey)
        return { inputs, key: knownKey };
  }
  return { inputs, key };
}
export function requestChecks(
  settings: Extract<ProjectMergeGate, { status: "enabled" }>,
  scope?: MergeCheckView["scope"],
  level: "card" | "batch" = "card",
): CheckRequest["checks"] {
  return settings.checks
    .filter(
      (step) =>
        !settings.queue ||
        (step.name === "e2e"
          ? level === "batch"
          : !step.tiers || step.tiers.includes(level)) ||
        settings.executor?.type === "github",
    )
    .map((step) => ({
      name: step.name,
      run: step.run,
      ...(step.timeoutMs !== undefined ? { timeoutMs: step.timeoutMs } : {}),
      ...(settings.queue && level === "card" && step.name === "e2e"
        ? { skipReason: "card_tier" as const }
        : {}),
      ...(scope?.kind === "docs_only" &&
      step.skipDocsOnly &&
      !(settings.queue && level === "card" && step.name === "e2e")
        ? { skipReason: "docs_only" as const }
        : {}),
      ...(step.scope === "affected"
        ? {
            affectedPaths:
              scope?.kind === "affected" ? (scope.packages ?? []) : [],
          }
        : {}),
    }));
}

/** Reconstruct the exact original check (including its scope), never the latest attempt. */
export function abandonedGithubRequest(
  store: Store,
  journal: GithubDispatchJournal,
  intent: GithubDispatchIntent,
  settings: ProjectMergeGate,
) {
  const original = store.uow.read(
    (tx) =>
      journal.candidatePrecheck(tx, intent) ??
      journal.candidateCheck(tx, intent),
  );
  if (!original?.candidate_sha || !original.tree_sha) return;
  const author = "assignment_id" in original;
  const check: CheckRequest = {
    kind: author ? "precheck" : "merge_check",
    ...(!author && (original.level === "card" || original.level === "batch")
      ? { mergeTier: original.level }
      : {}),
    project: intent.project,
    attempt: intent.attempt,
    sha: original.candidate_sha,
    tree: original.tree_sha,
    checks:
      settings.status === "enabled"
        ? requestChecks(
            settings,
            author ? undefined : original.scope,
            !author && original.level === "batch" ? "batch" : "card",
          )
        : [],
    env: settings.status === "enabled" ? settings.env : {},
  };
  return {
    check,
    delivery: author ? original.assignment_id : original.completion_id,
  };
}

/** REST responses are untyped. An invalid actor or title cannot exclude a dispatch. */
function clearlyUnrelated(run: GithubRun, botLogin: string): boolean {
  const login = run.actor?.login,
    title = run.display_title;
  if (typeof login !== "string" || typeof title !== "string" || !title.trim())
    return false;
  if (login.toLowerCase() !== botLogin.toLowerCase())
    return (
      login.replace(/\[bot\]$/u, "").length <= 39 &&
      /^[A-Za-z\d]+(?:-[A-Za-z\d]+)*(?:\[bot\])?$/u.test(login)
    );
  // A valid but different Cardigan title excludes our run; a default/unevaluated title does not.
  return /^cardigan\/[\w-]+\/[\w-]+\/[\w-]+\/(precheck|merge_check)\/[a-f0-9]{40}\/[a-f0-9]{40}$/u.test(
    title,
  );
}
/** A normal return from runs() means the fixed time window was exhaustively enumerated. */
export async function discoverUnboundGithub(o: {
  client: Pick<GithubClient, "runs">;
  journal: GithubDispatchJournal;
  intent: GithubDispatchIntent;
  key: string;
  inputs: Readonly<Record<string, string>>;
  branch: string;
  config: GithubMergeGateExecutor;
  clock: () => number;
  signal?: AbortSignal | undefined;
  finishAs?: "automatic" | "human" | undefined;
}): Promise<readonly GithubRun[] | undefined> {
  const { clock, signal, finishAs } = o;
  if (o.key !== o.intent.key) throw new GithubExecutorError("security");
  const wait = o.config.waitStartMs ?? GITHUB_POLL_DEFAULTS.waitStartMs;
  const intent = o.journal.beginDiscovery(
    o.intent,
    clock,
    finishAs === "human"
      ? undefined
      : (o.config.pollIntervalMs ?? GITHUB_POLL_DEFAULTS.pollIntervalMs),
    undefined,
    wait,
  );
  const seen = new Set(intent.observedRunIds);
  let finished = false;
  let accepting = true;
  try {
    const scanStarted = clock();
    const deadline =
      intent.discoveryDeadlineAt ?? Date.parse(intent.startedAt) + wait;
    const eligible =
      finishAs && canFinishUndispatched(intent, scanStarted, deadline);
    if (finishAs === "human" && !eligible)
      throw new GithubExecutorError("recovery_incomplete");
    const title = githubCheckRunName(o.inputs);
    const observe = (rows: readonly unknown[]) => {
      const before = seen.size;
      for (const row of rows) {
        if (seen.size >= 2) break;
        const run = row as Partial<GithubRun> | null;
        if (
          run?.display_title === title &&
          typeof run.id === "number" &&
          Number.isSafeInteger(run.id) &&
          run.id > 0
        )
          seen.add(run.id);
      }
      if (seen.size !== before) o.journal.observeMatches(intent, [...seen]);
    };
    // Bound the journal lease too: a transport ignoring cancellation must not hold
    // the next scan hostage or deliver late evidence into its reservation.
    const listed = await githubDeadline(
      (deadlineSignal) =>
        o.client.runs(o.branch, intent.startedAt, deadlineSignal, (page) => {
          if (accepting && !deadlineSignal.aborted) observe(page);
        }),
      signal,
    );
    const matches = listed.filter((run) => run.display_title === title);
    observe(matches);
    if (signal?.aborted) throw new GithubExecutorError("recovery_incomplete");
    if (eligible && !matches.length) {
      if (!listed.every((run) => clearlyUnrelated(run, o.config.botLogin)))
        throw new GithubExecutorError("recovery_incomplete");
      o.journal.finishUndispatched(
        intent,
        scanStarted,
        deadline,
        listed.length,
        finishAs,
      );
      finished = true;
      return undefined;
    }
    return matches;
  } catch (error) {
    // Never surface a caller-provided abort reason as an adapter diagnostic.
    if (signal?.aborted) throw new GithubExecutorError("recovery_incomplete");
    throw error;
  } finally {
    accepting = false;
    if (!finished) o.journal.endListing(intent, [...seen]);
  }
}

/** Offline assertions/flags cannot authorize settlement. The CLI uses the same online proof as maintenance. */
export async function verifyUndispatched(
  store: Store,
  journal: GithubDispatchJournal,
  intent: GithubDispatchIntent,
  settings: ProjectMergeGate,
  config: GithubMergeGateExecutor,
  branch: string,
  client: Pick<GithubClient, "runs">,
) {
  const current = journal.recoverAbandoned(intent);
  const request = abandonedGithubRequest(store, journal, current, settings);
  if (!request) throw new GithubExecutorError("security");
  const context = {
    card: current.card,
    delivery: request.delivery,
    baselineBranch: branch,
  };
  const identity = githubDispatchIdentity(
    githubScopedRequest(request.check, config.scopedChecks === true),
    context,
    config,
    current.key,
  );
  const matches = await discoverUnboundGithub({
    client,
    journal,
    intent: current,
    ...identity,
    branch,
    config,
    clock: Date.now,
    finishAs: "human",
  });
  if (matches) throw new GithubExecutorError("recovery_incomplete");
}
