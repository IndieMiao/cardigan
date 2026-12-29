import type { Actor } from "../entities.js";
import { appendEvents } from "../event-index.js";
import { isAdminActor } from "../human-identity.js";
import type { DecisionId } from "../ids.js";
import { parseId } from "../ids.js";
import {
  EXTERNAL_RELEASE_EVENT,
  type ExternalRelease,
  type ExternalReleaseRecorded,
  externalReleases,
  RELEASE_COMMIT,
  RELEASE_NOTE_EVENT,
  RELEASE_TARGET,
  type ReleaseMergedCards,
  type ReleaseNote,
  type ReleaseNoteEntry,
  type ReleaseNoteRevision,
  type ReleaseNoteSource,
  type ReleaseNoteWritten,
  releaseMergedCards,
  releaseNoteBodyError,
  releaseNoteEntries,
  releaseNoteHistory,
  releaseNotes,
  releaseNoteVersionError,
  releasePublications,
} from "../release-notes.js";
import {
  type CommandPorts,
  type CommandState,
  command,
  ensure,
} from "./core.js";

export interface WriteReleaseNoteInput {
  readonly version: string;
  readonly body: string;
  /** Publication decision of this version; inferred from its publication. */
  readonly decision_id?: string | undefined;
  /** Must match the version's publication when given. */
  readonly version_code?: number | undefined;
  /** Revision the writer edited (0 for a new note); a mismatch is rejected. */
  readonly base_revision?: number | undefined;
}

export interface WriteReleaseNoteResult {
  readonly note: ReleaseNote;
  /** False when the body and links were already exactly this. */
  readonly changed: boolean;
  readonly merged_cards: ReleaseMergedCards;
}

/**
 * C-712: create or revise one version's release note (PM or the human).
 * `publish_artifact` reuses it for its optional note, authorized by holding
 * the publication tool and only for the version it has just verified.
 */
export function writeReleaseNote(
  state: CommandState,
  actor: Actor,
  input: WriteReleaseNoteInput,
  ports: CommandPorts,
  via: "write_release_note" | "publish_artifact" = "write_release_note",
) {
  return command(state, actor, via, ports, (d): WriteReleaseNoteResult => {
    const publications = releasePublications(d.state.events).filter(
      (p) => p.version === input.version,
    );
    if (via === "write_release_note") {
      d.pm();
      d.projectAccess();
    } else
      ensure(
        actor.kind === "assignment" &&
          publications.some(
            (p) =>
              p.source === "publish_artifact" &&
              p.decision_id === input.decision_id,
          ),
        "forbidden_tool",
        "发布时附带的发版说明只能写给刚发布的版本",
      );
    const versionError = releaseNoteVersionError(input.version);
    ensure(!versionError, "validation_failed", versionError ?? "");
    // Notes belong to versions this project has actually published.
    ensure(
      publications.length > 0,
      "validation_failed",
      "这个版本还没有成功发布，发布后再写发版说明（也可在 publish_artifact 时附带；外部部署的版本由主机操作员登记发布后再写）",
    );
    const bodyError = releaseNoteBodyError(input.body);
    ensure(!bodyError, "validation_failed", bodyError ?? "");
    ensure(
      input.version_code === undefined ||
        (Number.isSafeInteger(input.version_code) && input.version_code > 0),
      "validation_failed",
      "versionCode 必须是正整数",
    );
    const current = releaseNotes(d.state.events).get(input.version);
    ensure(
      input.base_revision === undefined ||
        input.base_revision === (current?.revision ?? 0),
      "stale_target",
      current
        ? `发版说明已被改为第 ${current.revision} 版，请刷新后再改`
        : "这个版本还没有发版说明，请刷新后再写",
    );
    const linked = (id: DecisionId | null) =>
      publications.some((p) => p.decision_id === id);
    // An inherited link that no publication of this version confirms follows
    // the version's latest publication.
    let decision_id: DecisionId | null =
      current?.decision_id && linked(current.decision_id)
        ? current.decision_id
        : null;
    if (input.decision_id !== undefined) {
      const parsed = parseId("decision", input.decision_id);
      ensure(parsed.ok, "validation_failed", "发布拍板编号无效");
      const q = d.get("decisions", parsed.value.id);
      // C-1102: an external release names its approval, whatever its category.
      const external = publications.some(
        (p) => p.source === "external" && p.decision_id === q.id,
      );
      ensure(
        external || q.category === "publish",
        "validation_failed",
        "关联的拍板必须是发布拍板",
      );
      ensure(
        linked(q.id),
        "validation_failed",
        "关联的拍板与这个版本的发布记录不一致",
      );
      decision_id = q.id;
    } else if (decision_id === null)
      decision_id = publications.at(-1)?.decision_id ?? null;
    const published = publications.find((p) => p.decision_id === decision_id);
    const version_code =
      published?.version_code ?? publications.at(-1)?.version_code ?? null;
    ensure(
      input.version_code === undefined || input.version_code === version_code,
      "validation_failed",
      "versionCode 与这个版本的发布记录不一致",
    );
    const source: ReleaseNoteSource =
      via === "publish_artifact"
        ? "publish_artifact"
        : actor.kind === "human"
          ? "workbench"
          : "write_release_note";
    const changed =
      !current ||
      current.body !== input.body ||
      current.decision_id !== decision_id ||
      current.version_code !== version_code;
    if (changed) {
      const payload: ReleaseNoteWritten = {
        version: input.version,
        version_code,
        decision_id,
        body: input.body,
        revision: (current?.revision ?? 0) + 1,
        source,
      };
      d.emit(RELEASE_NOTE_EVENT, undefined, { ...payload });
    }
    const note = releaseNotes(appendEvents(d.state.events, d.events)).get(
      input.version,
    );
    ensure(note, "invariant_violation", "发版说明写入失败");
    return {
      note,
      changed,
      merged_cards: releaseMergedCards(d.state, input.version),
    };
  });
}

export interface RecordExternalReleaseInput {
  readonly version: string;
  /** Full 40-hex commit that went live. */
  readonly commit: string;
  /** The resolved decision that approved this deployment. */
  readonly decision_id: string;
  /** ISO time it went live; not in the future. */
  readonly released_at: string;
  /** Deployment target, e.g. `production`. */
  readonly target: string;
}

export interface RecordExternalReleaseResult {
  readonly release: ExternalRelease;
  /** False when exactly this release was already recorded. */
  readonly changed: boolean;
}

/**
 * C-1102: record one release deployed outside Cardigan (the repository's
 * own deploy workflow) after the human operator checked it live, so its
 * version gets a release note like a verified publication. Human only; the
 * same record again is a no-op, a different one for the version is refused.
 */
export function recordExternalRelease(
  state: CommandState,
  actor: Actor,
  input: RecordExternalReleaseInput,
  ports: CommandPorts,
) {
  return command(
    state,
    actor,
    "record_external_release",
    ports,
    (d): RecordExternalReleaseResult => {
      const versionError = releaseNoteVersionError(input.version);
      ensure(!versionError, "validation_failed", versionError ?? "");
      ensure(
        typeof input.commit === "string" && RELEASE_COMMIT.test(input.commit),
        "validation_failed",
        "提交必须是 40 位小写十六进制完整 SHA",
      );
      ensure(
        typeof input.target === "string" && RELEASE_TARGET.test(input.target),
        "validation_failed",
        "部署目标格式无效（小写字母、数字、.、_、-，例如 production）",
      );
      const at =
        typeof input.released_at === "string"
          ? Date.parse(input.released_at)
          : Number.NaN;
      ensure(
        Number.isFinite(at) && new Date(at).toISOString() === input.released_at,
        "validation_failed",
        "发布时间必须是 ISO 时间（例如 2026-12-29T08:00:00.000Z）",
      );
      ensure(
        input.released_at <= d.now,
        "validation_failed",
        "发布时间不能晚于现在",
      );
      const parsed = parseId("decision", input.decision_id);
      ensure(parsed.ok, "validation_failed", "批准拍板编号无效");
      const decision_id = parsed.value.id;
      const existing = externalReleases(d.state.events).find(
        (r) => r.version === input.version,
      );
      if (existing) {
        ensure(
          existing.commit === input.commit &&
            existing.decision_id === decision_id &&
            existing.released_at === input.released_at &&
            existing.target === input.target,
          "idempotency_conflict",
          `${input.version} 已登记为提交 ${existing.commit.slice(0, 12)}（${existing.target}，${existing.released_at}，${existing.decision_id}），不能改登`,
        );
        return { release: existing, changed: false };
      }
      ensure(
        !releasePublications(d.state.events).some(
          (p) => p.version === input.version,
        ),
        "validation_failed",
        "这个版本已经由 publish_artifact 发布，不能再登记外部部署",
      );
      const q = d.get("decisions", decision_id);
      ensure(
        q.status === "resolved",
        "validation_failed",
        "批准拍板必须已经结项",
      );
      const payload: ExternalReleaseRecorded = {
        version: input.version,
        commit: input.commit,
        decision_id,
        released_at: input.released_at,
        target: input.target,
      };
      d.emit(EXTERNAL_RELEASE_EVENT, undefined, { ...payload });
      const release = externalReleases(
        appendEvents(d.state.events, d.events),
      ).find((r) => r.version === input.version);
      ensure(release, "invariant_violation", "外部部署发布登记失败");
      return { release, changed: true };
    },
  );
}

export interface ReleaseNoteQuery {
  /** One version with its full revision history. */
  readonly version?: string;
}

export type ReleaseNoteListing =
  | { readonly entries: readonly ReleaseNoteEntry[] }
  | {
      readonly entry: ReleaseNoteEntry | null;
      readonly history: readonly ReleaseNoteRevision[];
      readonly merged_cards: ReleaseMergedCards;
    };

/** Read-only listing for PM (`list_release_notes`) and the Workbench. */
export function listReleaseNotes(
  state: CommandState,
  actor: Actor,
  query: ReleaseNoteQuery = {},
) {
  return command(
    state,
    actor,
    "list_release_notes",
    undefined,
    (d): ReleaseNoteListing => {
      d.pm();
      d.projectAccess();
      const entries = releaseNoteEntries(state.events);
      if (query.version === undefined) return { entries };
      const versionError = releaseNoteVersionError(query.version);
      ensure(!versionError, "validation_failed", versionError ?? "");
      return {
        entry: entries.find((e) => e.version === query.version) ?? null,
        history: releaseNoteHistory(state.events, query.version),
        merged_cards: releaseMergedCards(state, query.version),
      };
    },
  );
}
