import {
  type Actor,
  type AttachmentStore,
  type AttachmentTarget,
  authorView,
  type CardId,
  type Clock,
  type CommandEffect,
  type CommandState,
  CROSS_CARD_REFERENCE_NOTICE,
  decisionAuthorView,
  finishRun,
  heartbeat,
  listNeedsYou,
  listReleaseNotes,
  listRoles,
  listTemplates,
  prepareAttachment,
  RELEASE_NOTE_VERSION,
  type ReadRunCapacity,
  type Result,
  referenceProjectSnapshot,
  streamEventsBy,
  uploadAttachment,
} from "@cardigan/domain";
import { z } from "zod";
import { MAX_ARTIFACT_BYTES } from "../artifact-files.js";
import type { ArtifactUploads } from "../artifact-uploads.js";
import { formatAttachmentLimit } from "../attachment-limits.js";
import {
  attachmentTooLargeMessage,
  decodeAttachment,
  fileAttachmentStore,
  MAX_ATTACHMENT_BASE64,
  MAX_ATTACHMENT_BYTES,
} from "../attachments.js";
import { checkAudioContent } from "../audio-format.js";
import type { AssignmentActor } from "../auth.js";
import type { McpBackend } from "../backend.js";
import { ToolError } from "../errors.js";
import { readAttachmentTool } from "../tools/read-attachment.js";
import {
  auditProjectSnapshotRead,
  safeReferenceQuery,
} from "../tools/reference-read.js";
import { defineTool, type ToolContext } from "../tools/types.js";
import { checkVideoContent, isVideoMime } from "../video-format.js";
import type { VideoUploads } from "../video-uploads.js";
import {
  executeCommand,
  executePreparedCommand,
  loadCommandState,
  unwrap,
} from "./execute.js";
import { entryId, id, idempotency_key } from "./schemas.js";

export interface SupportToolOptions {
  readonly dataDir?: string;
  readonly artifactUploads?: ArtifactUploads;
  /** C-683: chunked, durable video uploads. */
  readonly videoUploads?: VideoUploads;
  /** Trusted host setting; never taken from tool arguments. */
  readonly attachmentInlineBytes?: number;
  readonly attachmentStore?: AttachmentStore;
  readonly clock?: Clock;
  readonly runCapacity?: ReadRunCapacity;
  readonly projectSettings?: (
    projectId: string,
  ) => CommandState["project_settings"];
  readonly readProjectSnapshot?: ProjectSnapshotReader;
}
export interface ProjectSnapshotInput {
  readonly read_audit_employee_id?: string;
}
export type ProjectSnapshotRead = ReturnType<typeof readProjectSnapshot>;
/** C-648: the host may run the read half on a private read-only connection. */
export type ProjectSnapshotReader = (
  context: ToolContext,
  input: ProjectSnapshotInput,
) => Promise<ProjectSnapshotRead>;

/**
 * The read half of project_snapshot: read transactions only, no audit write and
 * no run capacity. Authorization is derived from the transaction's state.
 */
export function readProjectSnapshot(
  store: Pick<McpBackend, "uow" | "streamEventsOfType">,
  actor: AssignmentActor,
  { read_audit_employee_id }: ProjectSnapshotInput,
  /** C-753: end of the seven-day owner-required window. */
  now: string = new Date().toISOString(),
) {
  const project = actor.project_id;
  const snapshot = safeReferenceQuery(() =>
    store.uow.read((tx) => {
      const result = referenceProjectSnapshot(
        loadCommandState(tx, project),
        actor,
        now,
      );
      if (!result.ok)
        throw new ToolError(result.error.code, result.error.message);
      return result.value.data;
    }),
  );
  const audit =
    read_audit_employee_id === undefined
      ? undefined
      : safeReferenceQuery(() =>
          store.uow.read((tx) =>
            // C-785: audit rows are not in the in-memory log; read the table.
            (
              store.streamEventsOfType?.(
                project,
                undefined,
                "cross_card_read",
              ) ??
              streamEventsBy(tx.events, project, undefined, "type", [
                "cross_card_read",
              ])
            ).flatMap((e) => {
              const p = e.payload;
              if (
                !p ||
                typeof p !== "object" ||
                Array.isArray(p) ||
                !("employee_id" in p) ||
                p.employee_id !== read_audit_employee_id
              )
                return [];
              return [
                {
                  at: e.created_at,
                  employee_id: p.employee_id,
                  assignment_id: p.assignment_id,
                  ...((p.tool === "project_snapshot" ||
                    p.tool === "list_group_cards") &&
                  Array.isArray(p.card_ids)
                    ? { card_ids: p.card_ids, card_count: p.card_count }
                    : { card_id: p.card_id }),
                  // C-1106: reads of same-group projects name those projects.
                  ...(Array.isArray(p.group_projects)
                    ? { group_projects: p.group_projects }
                    : {}),
                  tool: p.tool,
                },
              ];
            }),
          ),
        );
  return {
    snapshot: {
      ...snapshot,
      cards: snapshot.cards.map((card) => {
        const { repo: _path, ...safe } = card as typeof card & {
          repo?: string;
        };
        if ("merge_check" in safe && safe.merge_check) {
          const { log_ref: _logPath, ...check } = safe.merge_check;
          return { ...safe, merge_check: check };
        }
        return safe;
      }),
    },
    audit,
  };
}

function readProject(
  context: ToolContext,
  query: (state: CommandState, actor: Actor) => Result<CommandEffect<unknown>>,
) {
  const { actor } = context.identity;
  return context.store.uow.read(
    (tx) => unwrap(query(loadCommandState(tx, actor.project_id), actor)).data,
  );
}

export function supportTools(options: SupportToolOptions = {}) {
  const attachments =
    options.attachmentStore ?? fileAttachmentStore(options.dataDir);
  return [
    readAttachmentTool(
      attachments,
      options.attachmentInlineBytes,
      options.dataDir,
    ),
    defineTool({
      name: "upload_attachment",
      description: `Upload a base64 attachment (${formatAttachmentLimit(MAX_ATTACHMENT_BYTES)}), or omit file and provide artifact_size and sha256 to request a one-use raw artifact upload (2 GiB) on the configured MCP endpoint. Videos (video/mp4, video/quicktime, video/webm, video/x-m4v) with artifact_size and sha256 get a resumable chunked upload and become ordinary attachments; their content must match the type. Audio (audio/wav, audio/ogg, audio/mpeg) goes as an ordinary base64 file and its content must match the type too. The stored sha256 is computed by the server, so a stored attachment needs no read-back download.`,
      input: z.object({
        idempotency_key,
        card_id: id("card"),
        file: z
          .string()
          .max(MAX_ATTACHMENT_BASE64, attachmentTooLargeMessage())
          .describe("Canonical padded base64 file content.")
          .optional(),
        artifact_size: z
          .number()
          .int()
          .min(0)
          .max(MAX_ARTIFACT_BYTES)
          .optional(),
        sha256: z
          .string()
          .regex(/^[a-f0-9]{64}$/u)
          .optional(),
        mime: z.string().min(1),
        original_filename: z
          .string()
          .optional()
          .describe(
            "Original filename for display; directory components are removed, max 200 characters, no control characters.",
          ),
        note: z
          .string()
          .optional()
          .describe(
            "One-line attachment description, max 200 characters, no control characters.",
          ),
        kind: z.enum(["artifact", "evidence"]),
        attach_to: z.discriminatedUnion("kind", [
          z.object({ kind: z.literal("timeline_entry"), id: entryId }),
          z.object({ kind: z.literal("delivery"), id: id("delivery") }),
        ]),
        basis: id("decision").optional(),
        supersedes: z.string().min(1).optional(),
        video: z
          .object({
            duration_seconds: z.number().min(0).optional(),
            width: z.number().int().min(0).optional(),
            height: z.number().int().min(0).optional(),
            video_codec: z.string().max(32).optional(),
            audio_codec: z.string().max(32).optional(),
          })
          .strict()
          .optional()
          .describe(
            "Videos only: what you measured (e.g. ffprobe on your worker); shown to readers.",
          ),
        audio: z
          .object({
            duration_seconds: z.number().min(0).optional(),
            sample_rate: z.number().int().positive().optional(),
            channels: z.number().int().positive().optional(),
          })
          .strict()
          .optional()
          .describe(
            "Audio (wav, ogg, mp3) only: duration, sample rate and channels you measured (e.g. ffprobe on your worker); shown to readers.",
          ),
      }),
      handler: (
        { idempotency_key, artifact_size, file, ...target },
        context,
      ) => {
        if (artifact_size !== undefined) {
          if (file !== undefined || !target.sha256 || !options.artifactUploads)
            throw ToolError.validation(
              "Provide artifact_size and sha256 without file",
            );
          if (isVideoMime(target.mime) && options.videoUploads)
            return options.videoUploads.reserve(context, idempotency_key, {
              ...(target as AttachmentTarget),
              sha256: target.sha256,
              artifact_size,
            });
          return options.artifactUploads.reserve(context, idempotency_key, {
            ...(target as AttachmentTarget),
            sha256: target.sha256,
            artifact_size,
          });
        }
        if (file === undefined)
          throw ToolError.validation("Attachment file required");
        const params = { ...target, file };
        return executePreparedCommand(
          context,
          "upload_attachment",
          idempotency_key,
          params,
          async (_state, _actor, p) => {
            const { content, digest } = decodeAttachment(p.file, p.sha256);
            checkVideoContent(p.mime, content);
            checkAudioContent(p.mime, content);
            return unwrap(
              await prepareAttachment(digest, content, attachments),
            );
          },
          (
            state,
            actor,
            { file: _file, sha256: _digest, ...p },
            receipt,
            ports,
          ) =>
            uploadAttachment(
              state,
              actor,
              p as Parameters<typeof uploadAttachment>[2],
              receipt,
              ports,
            ),
          options.clock,
        );
      },
    }),
    defineTool({
      name: "heartbeat",
      description: "Update the heartbeat of your running Run.",
      input: z.object({
        idempotency_key,
        run_id: id("run"),
        note: z.string().optional(),
      }),
      handler: ({ idempotency_key, ...params }, context) =>
        executeCommand(
          context,
          "heartbeat",
          idempotency_key,
          params as Parameters<typeof heartbeat>[2],
          heartbeat,
          options.clock,
        ),
    }),
    defineTool({
      name: "finish_run",
      description: "Finish your Run with an outcome and summary.",
      input: z.object({
        idempotency_key,
        run_id: id("run"),
        outcome: z.enum(["completed", "blocked", "failed"]),
        summary: z.string().min(1),
        wait_for: z
          .discriminatedUnion("kind", [
            z.object({ kind: z.literal("baseline_updated") }),
            z.object({
              kind: z.literal("deployment_ready"),
              target_id: z.string().regex(/^[a-f0-9]{40}$/u),
            }),
            z.object({
              kind: z.literal("resource_available"),
              target_id: z.string().min(1).max(64),
            }),
            z.object({
              kind: z.literal("card_merged"),
              target_id: z.string().min(1).max(100),
            }),
          ])
          .optional()
          .describe(
            "Wake this producer once the host baseline of its card's own branch differs from its registered baseline, the specified full SHA is deployed successfully, the named same-project card is merged (card_merged), or (resource_available) in a new Run that holds the named resource this work item requires. Delivered or accepted producers may wait for the baseline, a card's merge or a resource without changing state. Omit for normal finish.",
          ),
      }),
      handler: ({ idempotency_key, ...params }, context) => {
        const run = executeCommand(
          context,
          "finish_run",
          idempotency_key,
          params,
          (state, actor, p, ports) =>
            finishRun(state, actor, p as Parameters<typeof finishRun>[2], {
              ...ports,
              run_token: context.identity.token,
            }),
          options.clock,
        );
        // C-1064: success means the Run has ended (run_finished written). A
        // finish accepted while the session is disconnected (C-219) is kept
        // for settlement, but the caller is told the Run has not ended yet.
        // A replay after the host settled it reports the ended Run instead.
        if (run.status !== "unknown" || !run.pending_finish) return run;
        const now = context.store.uow.read((tx) =>
          tx.runs.get(context.identity.actor.project_id, run.id),
        );
        if (
          now &&
          ["completed", "failed"].includes(now.status) &&
          !now.pending_finish
        )
          return now;
        throw new ToolError(
          "illegal_transition",
          now?.status === "cancelled"
            ? `执行 ${run.id} 已被取消，登记的结束请求没有生效。`
            : `执行 ${run.id} 的结束请求已登记，但会话连接还没有确认恢复，Run 仍未结束（${now?.status ?? run.status}）。主机确认原终端在线后会按本次结果自动结束；不要改用别的结果或摘要重提。`,
          {
            run_id: run.id,
            status: now?.status ?? run.status,
            finish_deferred: true,
            outcome: run.pending_finish.outcome,
          },
        );
      },
    }),
    defineTool({
      name: "project_snapshot",
      description:
        "Read same-project card references. Sensitive cards expose only id/title/status. Optional read_audit_employee_id returns that employee's cross-card read audit; no card timeline is written. Existing standing PM capacity visibility is unchanged.",
      input: z.object({ read_audit_employee_id: z.string().min(1).optional() }),
      handler: ({ read_audit_employee_id }, context) => {
        try {
          context.revalidateToken?.();
        } catch {
          throw new ToolError("unauthorized", "Token 已失效。");
        }
        const input =
          read_audit_employee_id === undefined
            ? {}
            : { read_audit_employee_id };
        const respond = ({ snapshot, audit }: ProjectSnapshotRead) => {
          const pm =
            context.identity.assignment.scope === "standing" &&
            context.identity.actor.role_id === "pm";
          let run_capacity: ReturnType<ReadRunCapacity> = null;
          if (pm) {
            try {
              run_capacity = options.runCapacity?.() ?? null;
            } catch {
              throw ToolError.validation("Run capacity is unavailable");
            }
          }
          // Recheck and record references before exposing the response. Summary
          // records carry no body and are allowed through the same audit path.
          auditProjectSnapshotRead(
            context,
            snapshot.cards.map((card) => ({
              id: card.id as CardId,
              full: "goal" in card,
            })),
          );
          return {
            ...snapshot,
            ...(pm ? { run_capacity } : {}),
            ...(audit
              ? {
                  read_audit: audit,
                  reference_notice: CROSS_CARD_REFERENCE_NOTICE,
                }
              : {}),
          };
        };
        // Without a host reader the original synchronous path is unchanged.
        return options.readProjectSnapshot
          ? options.readProjectSnapshot(context, input).then(respond)
          : respond(
              readProjectSnapshot(
                context.store,
                context.identity.actor,
                input,
                options.clock?.now(),
              ),
            );
      },
    }),
    defineTool({
      name: "list_templates",
      description:
        "List the latest active card templates of this project with their work items (PM only, read-only).",
      input: z.object({}),
      handler: (_params, context) => readProject(context, listTemplates),
    }),
    defineTool({
      name: "list_release_notes",
      description:
        "List this project's release notes by version, newest first, including published versions without a note (note: null); an externally deployed release also carries its commit and target. Pass version for one version's full revision history and the cards merged for it (read-only).",
      input: z.object({
        version: z
          .string()
          .max(80)
          .regex(RELEASE_NOTE_VERSION)
          .optional()
          .describe("One version: its revisions and merged cards"),
      }),
      handler: (params, context) =>
        readProject(context, (state, actor) =>
          listReleaseNotes(
            state,
            actor,
            params.version === undefined ? {} : { version: params.version },
          ),
        ),
    }),
    defineTool({
      name: "list_roles",
      description:
        "List the latest active roles of this project with kind, capabilities and abilities; prompts are not included (PM only, read-only).",
      input: z.object({}),
      handler: (_params, context) => readProject(context, listRoles),
    }),
    defineTool({
      name: "list_needs_you",
      description:
        "List open human decisions and actions in this project (PM only).",
      input: z.object({}),
      handler: (_params, context) =>
        readProject(context, (state, actor) => {
          const result = listNeedsYou(
            {
              ...state,
              project_settings:
                options.projectSettings?.(state.project_id) ?? {},
            },
            actor,
            options.clock ?? { now: () => new Date().toISOString() },
          );
          if (!result.ok) return result;
          return {
            ...result,
            value: {
              ...result.value,
              data: {
                ...result.value.data,
                decisions: result.value.data.decisions.map((decision) => {
                  const stored = state.decisions.find(
                    (d) => d.id === decision.id,
                  );
                  return {
                    ...decision,
                    ...(stored ? decisionAuthorView(state, stored) : {}),
                  };
                }),
                human_actions: result.value.data.human_actions.map(
                  (action) => ({
                    ...action,
                    ...authorView(
                      state,
                      state.human_actions.find((a) => a.id === action.id)
                        ?.requested_by ?? "system",
                    ),
                  }),
                ),
              },
            },
          };
        }),
    }),
  ];
}
