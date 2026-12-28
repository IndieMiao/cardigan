import { homedir } from "node:os";
import { join } from "node:path";
import type { ProbeJob } from "@cardigan/domain";
import { centralBranch } from "@cardigan/git-service";
import {
  ConfigProbe,
  executorExecution,
  GithubProbe,
  loadProbeProfiles,
  type MergeGateConfiguration,
  ProbeService,
  SshProbe,
  type SshProbeTarget,
} from "@cardigan/host";
import type { ExecutionConfig } from "@cardigan/runtime-herdr";
import type { Store } from "@cardigan/store";
import type { AuthorCheckGit } from "./author-prechecks.js";
import type { ServerEnv } from "./config.js";
import type { GitBinding } from "./git.js";

export function serverProbes(options: {
  store: Store;
  dataDir: string;
  env: ServerEnv;
  git: GitBinding & Partial<AuthorCheckGit>;
  configuration: MergeGateConfiguration;
  releaseSha: string;
  /** Host-side execution fields for the project's SSH executor (C-1100). */
  execution?: ExecutionConfig;
}) {
  const { store, dataDir, git } = options;
  const configPath = join(
    options.env.CARDIGAN_CONFIG_DIR ??
      join(
        process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"),
        "cardigan",
      ),
    "probes.yaml",
  );
  const github = new GithubProbe({
    store,
    dataDir,
    config: (name) => {
      const config = options.configuration.forExecutor?.(name);
      return config?.type === "github" ? config : undefined;
    },
    prepare: async (job) => {
      const project = git.projectOf(job.project_id);
      const assignment = store.uow.read((tx) =>
        tx.assignments.get(job.project_id, job.assignment_id),
      );
      if (
        !project ||
        !assignment ||
        !git.preparePrecheck ||
        !git.checkHead ||
        (await git.checkHead(job.project_id, assignment)) !== job.head_sha
      )
        throw new Error("Probe source changed");
      const prepared = await git.preparePrecheck(
        project,
        job.assignment_id,
        job.head_sha,
        job.id,
      );
      return {
        sha: prepared.candidate_sha,
        tree: prepared.tree_sha,
        baseline: project.base_branch,
      };
    },
    push: async (id, input) => {
      const project = git.projectOf(id);
      if (!project || !git.pushCheckCandidate)
        throw new Error("Probe Git unavailable");
      return git.pushCheckCandidate(project, input);
    },
    remove: async (id, input) => {
      const project = git.projectOf(id);
      return project && git.deleteCheckCandidate
        ? git.deleteCheckCandidate(project, input)
        : false;
    },
    isBaselineAncestor: async (id, sha, branch) => {
      const project = git.projectOf(id);
      return (
        !!project &&
        !!git.isBaselineAncestor &&
        git.isBaselineAncestor(project, sha, branch)
      );
    },
  });
  // C-1100: only the project's own enabled merge-gate SSH executor; never
  // another project's account, the host itself or a GitHub executor.
  const sshTarget = (project: string): SshProbeTarget | undefined => {
    const settings = options.configuration.forProject(project);
    const executor =
      settings.status === "enabled" ? settings.executor : undefined;
    if (
      settings.status !== "enabled" ||
      !executor ||
      executor.type === "github" ||
      !options.execution
    )
      return undefined;
    return {
      executor,
      execution: executorExecution(executor, options.execution),
      env: settings.env,
      totalTimeoutMs: settings.totalTimeoutMs,
    };
  };
  // The candidate merges into the card's own baseline branch, as prechecks do.
  const cardProject = (job: Pick<ProbeJob, "project_id" | "card_id">) => {
    const registered = git.projectOf(job.project_id);
    if (!registered) throw new Error("Probe Git unavailable");
    const branch = store.uow.read(
      (tx) => tx.cards.get(job.project_id, job.card_id)?.base_branch,
    );
    return branch ? centralBranch(registered, branch) : registered;
  };
  const ssh = new SshProbe({
    store,
    target: sshTarget,
    prepare: async (job) => {
      const assignment = store.uow.read((tx) =>
        tx.assignments.get(job.project_id, job.assignment_id),
      );
      if (
        !assignment ||
        !git.preparePrecheck ||
        !git.checkHead ||
        (await git.checkHead(job.project_id, assignment)) !== job.head_sha
      )
        throw new Error("Probe source changed");
      const project = cardProject(job);
      const prepared = await git.preparePrecheck(
        project,
        job.assignment_id,
        job.head_sha,
        job.id,
      );
      return {
        sha: prepared.candidate_sha,
        tree: prepared.tree_sha,
        baseline: project.base_branch,
      };
    },
    distribute: async (job, execution) => {
      if (!git.distribute) throw new Error("Probe Git unavailable");
      // Method call: ServerGit.distribute uses `this` (C-1098).
      await git.distribute(cardProject(job), execution);
    },
  });
  return new ProbeService({
    store,
    dataDir,
    profiles: () => loadProbeProfiles(configPath),
    ready: (project, probe, profile) =>
      probe === "ssh"
        ? sshTarget(project) !== undefined
        : probe === "github"
          ? options.configuration.forExecutor?.(profile.executor ?? "")
              ?.type === "github"
          : true,
    head: async (project, assignment) => {
      if (!git.checkHead) throw new Error("Probe Git unavailable");
      return git.checkHead(project, assignment);
    },
    adapters: {
      github,
      ssh,
      config: new ConfigProbe({
        dataDir,
        releaseSha: options.releaseSha,
        entry: new URL("./config-probe-worker.js", import.meta.url),
      }),
    },
  });
}
