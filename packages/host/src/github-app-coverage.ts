import {
  type Clock,
  type GithubAppCoverageCheck,
  type ProjectId,
  reconcileGithubAppAction,
} from "@cardigan/domain";
import { loadCommandState, persistEffect, unwrap } from "@cardigan/mcp-server";
import type { Store } from "@cardigan/store";
import { recheckBootstrapApp } from "./github-bootstrap.js";

/** C-1041: how often a waiting GitHub bootstrap rechecks the App installation. */
export const GITHUB_APP_RECHECK_INTERVAL_MS = 60_000;

/** Open, refresh or close the owner's App install to-do of one project. */
export function recordGithubAppCoverage(
  store: Pick<Store, "listProjects" | "uow">,
  project: ProjectId,
  check: GithubAppCoverageCheck,
  clock: Clock,
) {
  if (!store.listProjects().some((p) => p.id === project)) return;
  store.uow.run((tx) => {
    const effect = unwrap(
      reconcileGithubAppAction(
        loadCommandState(tx, project),
        { kind: "system", project_id: project },
        check,
        { ids: tx.ids, clock },
      ),
    );
    persistEffect(tx, project, effect);
  });
}

/**
 * One patrol: every project whose GitHub bootstrap waits on the App is
 * rechecked; the outcome updates the bootstrap state and the to-do. Once the
 * App covers the repository the state records the installation and the to-do
 * closes, which is what the bootstrap continues on. Projects without a
 * waiting bootstrap cost one missing-file check.
 */
export async function recheckGithubApps(input: {
  readonly store: Pick<Store, "listProjects" | "uow">;
  readonly dataDir: string;
  readonly clock: Clock;
  readonly fetch?: typeof fetch;
  /** C-1067: the host GitHub proxy (merge-gate.yaml `github.proxy`). */
  readonly proxy?: string;
  readonly onError?: (project: string, error: unknown) => void;
}) {
  for (const { id } of input.store.listProjects()) {
    try {
      const result = await recheckBootstrapApp({
        dataDir: input.dataDir,
        project: id,
        ...(input.fetch ? { fetch: input.fetch } : {}),
        ...(input.proxy ? { proxy: input.proxy } : {}),
      });
      if (!result?.state.repo) continue;
      const { coverage } = result;
      recordGithubAppCoverage(
        input.store,
        id as ProjectId,
        {
          repo: result.state.repo,
          app: coverage.slug,
          install_url:
            coverage.status === "missing"
              ? coverage.installUrl
              : `https://github.com/apps/${coverage.slug}/installations/new`,
          covered: coverage.status === "covered",
        },
        input.clock,
      );
    } catch (error) {
      input.onError?.(id, error);
    }
  }
}
