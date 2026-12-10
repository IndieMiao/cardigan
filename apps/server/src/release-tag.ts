import { homedir } from "node:os";
import { join } from "node:path";
import { CentralGitTransport } from "@cardigan/git-transport";
import { hostRepositoryLock } from "@cardigan/host";
import type {
  PublicationOptions,
  ReleaseTagOutcome,
  ReleaseTagRequest,
} from "@cardigan/mcp-server";
import type { SignedSource } from "./mobile-signing.js";
import { publicationTarget } from "./publication-target.js";

/**
 * C-953: release tags of verified publications. The host tags the package's
 * source commit in the project's central repository (`<dataDir>/central/<project>.git`)
 * with an annotated tag named by the publish target's `tag_template`, e.g.
 * `dynamicfarm-<version>`. Existing tags are never moved or replaced.
 *
 * The central repository's push to the project's remote publishes exactly one
 * branch refspec with `push.followTags=false`, and Agent mirrors are fed with
 * `--no-follow-tags`: a release tag stays in the central repository.
 */
export function releaseTagName(template: string, version: string) {
  return template.replace("<version>", version);
}

export function releaseTagMessage(
  release: Omit<ReleaseTagRequest, "source_commit">,
) {
  return [
    `测试包外发 ${release.version}`,
    "",
    `versionCode: ${release.versionCode}`,
    `签后 SHA-256: ${release.sha256}`,
    `外发地址: ${release.url}`,
    `外发拍板: ${release.decision_id}`,
    "",
  ].join("\n");
}

/** Same identity as the center's merge commits; never the host's Git identity. */
const TAGGER = { name: "Cardigan", email: "cardigan@localhost" } as const;
const PROJECT = /^[a-zA-Z0-9_][a-zA-Z0-9._-]*$/u;

export interface ReleaseTaggerOptions {
  /** Directory of `publish-targets.json`; defaults to `~/.config/cardigan`. */
  readonly configRoot?: string;
  readonly transport?: CentralGitTransport;
  /** Test seam; production takes the project's host repository lock. */
  readonly lock?: ReturnType<typeof hostRepositoryLock>;
  /**
   * C-957: the signed candidate behind a published package's SHA-256, asked
   * only when the approval recorded no source commit (a plain publish
   * approval). Omitted: such a publication is skipped as under C-953.
   */
  readonly signedSource?: (
    project: string,
    sha256: string,
  ) => Promise<SignedSource>;
}

const NO_SOURCE = "外发拍板没有记录出包源提交";
/**
 * C-957: the source commit of a plain publish approval's package, from the
 * signed candidate whose output is exactly these bytes; otherwise the fixed
 * reason it stays untagged.
 */
async function candidateSource(
  signedSource: NonNullable<ReleaseTaggerOptions["signedSource"]>,
  project: string,
  sha256: string,
): Promise<
  | { readonly commit: string; readonly candidates: readonly string[] }
  | { readonly status: "skipped" | "failed"; readonly reason: string }
> {
  let found: SignedSource;
  try {
    found = await signedSource(project, sha256);
  } catch {
    found = { status: "unavailable" };
  }
  switch (found.status) {
    case "found":
      return { commit: found.commit, candidates: found.candidates };
    case "none":
      return {
        status: "skipped",
        reason: `${NO_SOURCE}，签后 SHA-256 也没有对上本项目的已签名候选`,
      };
    case "revoked":
      return {
        status: "skipped",
        reason: `${NO_SOURCE}，签后 SHA-256 对上的签名候选 ${found.candidates.join("、")} 已撤销`,
      };
    case "ambiguous":
      return {
        status: "skipped",
        reason:
          found.commits.length > 1
            ? `签后 SHA-256 对上 ${found.candidates.length} 份已签名候选，分别指向不同提交 ${found.commits.join("、")}，无法确定出包源提交`
            : "签后 SHA-256 对上的已签名候选过多，无法确定出包源提交",
      };
    default:
      return {
        status: "failed",
        reason: "签名账本不可读，查不到签后包对应的签名候选",
      };
  }
}

/**
 * Tag one release in the central repository. Every failure is a fixed-wording
 * outcome; no tool output, path or configuration value leaves.
 */
export function centralReleaseTagger(
  dataDir: string,
  options: ReleaseTaggerOptions = {},
): NonNullable<PublicationOptions["tagRelease"]> {
  const root = options.configRoot ?? join(homedir(), ".config", "cardigan");
  const transport = options.transport ?? new CentralGitTransport({ dataDir });
  const lock = options.lock ?? hostRepositoryLock(dataDir);
  return async (project, release): Promise<ReleaseTagOutcome> => {
    let template: string | undefined;
    try {
      template = (await publicationTarget(root, project)).tag_template;
    } catch {
      return { status: "failed", reason: "外发配置不可读" };
    }
    if (template === undefined) return { status: "not_configured" };
    const tag = releaseTagName(template, release.version);
    let source:
      | { readonly commit: string; readonly candidates?: readonly string[] }
      | undefined = release.source_commit
      ? { commit: release.source_commit }
      : undefined;
    if (!source) {
      if (!options.signedSource)
        return {
          status: "skipped",
          tag,
          reason: `${NO_SOURCE}（不是发布链拍板）`,
        };
      const found = await candidateSource(
        options.signedSource,
        project,
        release.sha256,
      );
      if ("reason" in found) return { ...found, tag };
      source = found;
    }
    const { commit, candidates } = source;
    const from = candidates ? { candidates } : {};
    if (!PROJECT.test(project))
      return { status: "failed", tag, reason: "项目编号不能作为仓库名" };
    const repository = join(transport.root, `${project}.git`);
    try {
      const outcome = await lock(
        { project_id: project, repository, operation: "release_tag" },
        () =>
          transport.createAnnotatedTag(repository, {
            name: tag,
            commit,
            message: releaseTagMessage(release),
            tagger: TAGGER,
          }),
      );
      switch (outcome.status) {
        case "missing_commit":
          return {
            status: "failed",
            tag,
            reason: `出包源提交 ${commit} 不在中心仓库`,
          };
        case "conflict":
          return {
            status: "conflict",
            tag,
            commit,
            existing_commit: outcome.commit,
            ...from,
          };
        default:
          return { status: outcome.status, tag, commit, ...from };
      }
    } catch {
      return {
        status: "failed",
        tag,
        reason: "中心仓库不可读写或 tag 名不合法",
      };
    }
  };
}

export const RELEASE_TAG_USAGE =
  "Use <project-id> <version> <source-commit> --version-code <n> --sha256 <signed-apk-sha256> --url <https-url> --decision <Q-n>. Run as the control service user. Tags <source-commit> in the project's central repository with the annotated tag named by tag_template in publish-targets.json; never moves or replaces an existing tag, writes no cards and pushes nothing.\n";

/** C-953: arguments of the host backfill entry (`release-tag-main.js`). */
export function parseReleaseTagArgs(
  argv: readonly string[],
):
  | { readonly project: string; readonly release: ReleaseTagRequest }
  | undefined {
  const [project, version, commit, ...rest] = argv;
  if (rest.length !== 8) return undefined;
  const flags = new Map<string, string>();
  for (let i = 0; i < rest.length; i += 2) {
    const key = rest[i] ?? "",
      value = rest[i + 1] ?? "";
    if (flags.has(key)) return undefined;
    flags.set(key, value);
  }
  const versionCode = Number(flags.get("--version-code"));
  const sha256 = flags.get("--sha256") ?? "",
    url = flags.get("--url") ?? "",
    decision = flags.get("--decision") ?? "";
  if (
    project === undefined ||
    !PROJECT.test(project) ||
    version === undefined ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u.test(version) ||
    version.length > 80 ||
    commit === undefined ||
    !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u.test(commit) ||
    flags.size !== 4 ||
    !Number.isSafeInteger(versionCode) ||
    versionCode <= 0 ||
    String(versionCode) !== flags.get("--version-code") ||
    !/^[a-f0-9]{64}$/u.test(sha256) ||
    !/^https:\/\/[^\s]+$/u.test(url) ||
    !/^Q-[1-9][0-9]{0,15}$/u.test(decision)
  )
    return undefined;
  return {
    project,
    release: {
      version,
      versionCode,
      sha256,
      url,
      decision_id: decision,
      source_commit: commit,
    },
  };
}
