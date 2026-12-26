import type { IncomingMessage, ServerResponse } from "node:http";
import {
  type Actor,
  activateRole,
  activeOwner,
  autoMergeSchedule,
  builtinCardTemplatesForFlow,
  type Clock,
  type CommandEffect,
  type CommandPorts,
  type CommandState,
  cancelHumanAction,
  canRecheckMerge,
  completeHumanAction,
  confirmSourceMergeUnrelated,
  confirmStoryProposal,
  copyRole,
  createHumanCard,
  createRole,
  DEFAULT_MAX_RUN_LIMIT,
  type DomainError,
  deactivateRole,
  decideDistillation,
  editComment,
  isDecisionOther,
  issueInstruction,
  latestCardTemplate,
  MAX_REF_SLOT,
  MAX_VIDEO_POSTER_BYTES,
  MemoryError,
  manageCardTemplate,
  markCardDone,
  markNoticesRead,
  mergeOverrideReasonError,
  parseId,
  parseTimelineEntryId,
  postComment,
  prepareMergePlan,
  prepareStreamedAttachment,
  type ReadableIdKind,
  type Result,
  type RoleDefinition,
  type RoleEffect,
  type RolePatch,
  reassignHumanAction,
  recheckMerge,
  recordDecision,
  recordHelperUpgradeChecks,
  replacePrimaryWorkItem,
  requestDistillation,
  rollbackRole,
  runLimitMaximumMessage,
  type SystemReminderPolicy,
  setCardSensitive,
  setExperimentAbandoned,
  setHumanActionMergeBlocking,
  setMergeSolo,
  setMergeWindow,
  setProjectPreferences,
  setRunLimit,
  supersedeCard,
  type TemplateChange,
  updateCard,
  updateRole,
  updateWorkItem,
  uploadAttachment,
  workerHelperAction,
  writeReleaseNote,
} from "@cardigan/domain";
import {
  applyRoleDocument,
  effectiveRunLimit,
  type ProjectMergeGate,
  previewPorts,
  previewRoleDocument,
  RoleDocumentError,
  runCapacityMachines,
} from "@cardigan/host";
import {
  attachmentTooLargeMessage,
  base64Length,
  loadCommandState,
  MAX_ATTACHMENT_BASE64,
  MAX_MCP_BODY_BYTES,
  persistEffect,
  prepareAttachmentFile,
  preparePoster,
  projectRepositories,
  ToolError,
  uploadSessionsFor,
} from "@cardigan/mcp-server";
import {
  defaultRoleDefinition,
  exportRoleMarkdown,
  HARNESSES,
  isDefaultRoleId,
  RoleMarkdownError,
} from "@cardigan/roles";
import {
  distillationMemoryFacts,
  getRoleVersion,
  listRoleVersions,
  persistRoleEffect,
  persistRunLimitEffect,
  type ReadRepositories,
  type Store,
  type StoreTransactionContext,
  settleMemoryProposalsAsOwner,
  type WebSession,
} from "@cardigan/store";
import { z } from "zod";
import { requireEmployeeOwner, serveEmployees } from "./employees.js";
import {
  HttpRejection,
  MAX_JSON_BODY_BYTES,
  methodNotAllowed,
  readJsonBody,
  sendJson,
} from "./http.js";
import { sessionActor } from "./session-actor.js";
import { uploadError, uploadOwner } from "./uploads.js";

const text = z
  .string()
  .refine((s) => s.trim().length > 0, "Text must not be blank");
const id = <K extends ReadableIdKind>(kind: K) =>
  z
    .string()
    .refine((s) => parseId(kind, s).ok, `Invalid ${kind} ID`)
    .transform((s) => must(parseId(kind, s)).id);
const entryId = z
  .string()
  .refine((s) => parseTimelineEntryId(s).ok)
  .transform((s) => must(parseTimelineEntryId(s)).id);
// Transport shape only; all template rules stay in the V10a domain command.
const templateDefinition = z
  .object({
    id: z.string(),
    title: z.string(),
    // C-868: the domain limits it to the shapes the Workbench draws.
    icon: z.string().optional(),
    description: z.string(),
    requires_repo: z.boolean(),
    merge: z.enum(["none", "confirm", "auto"]),
    require_acceptance_criteria: z.boolean(),
    work_items: z.array(
      z
        .object({
          key: z.string(),
          title: z.string(),
          role_id: z.string(),
          required: z.boolean(),
          kind: z.enum(["produce", "verify"]),
          target_work_item_key: z.string().optional(),
          // C-612: keys of earlier same-template items; checked by the domain.
          depends_on: z.array(z.string()).optional(),
        })
        .strict(),
    ),
    primary_work_item_key: z.string().nullable(),
    completion: z.discriminatedUnion("mode", [
      z.object({ mode: z.literal("human_mark_done") }).strict(),
      z.object({ mode: z.literal("review"), reviewer: z.string() }).strict(),
    ]),
  })
  .strict();
const templateChange = z.discriminatedUnion("action", [
  z
    .object({ action: z.literal("add"), definition: templateDefinition })
    .strict(),
  z
    .object({ action: z.literal("update"), definition: templateDefinition })
    .strict(),
  z
    .object({
      action: z.literal("copy"),
      template_id: z.string(),
      new_id: z.string(),
      version: z.number().int().positive().optional(),
    })
    .strict(),
  z.object({ action: z.literal("activate"), template_id: z.string() }).strict(),
  z
    .object({ action: z.literal("deactivate"), template_id: z.string() })
    .strict(),
  z
    .object({
      action: z.literal("rollback"),
      template_id: z.string(),
      version: z.number().int().positive(),
    })
    .strict(),
]);
const requiredKey = z
  .string()
  .min(1)
  .max(256)
  .refine((s) => s.trim().length > 0);
const comment = z.object({
  body: text,
  work_item_id: id("work_item").optional(),
  mentions: z.array(text).optional(),
  reply_to: entryId.optional(),
  supersedes: entryId.optional(),
});
const cardComment = comment.extend({
  story_discussion: z
    .discriminatedUnion("action", [
      z
        .object({
          action: z.literal("answer"),
          group_id: entryId,
          number: z.number().int().positive(),
          answer: text,
        })
        .strict(),
      z
        .object({ action: z.literal("accept_defaults"), group_id: entryId })
        .strict(),
      z
        .object({
          action: z.literal("accept_recommended"),
          group_id: entryId,
          number: z.number().int().positive(),
        })
        .strict(),
      z
        .object({
          action: z.literal("submit_answers"),
          group_id: entryId,
          answers: z.array(
            z
              .object({ number: z.number().int().positive(), answer: text })
              .strict(),
          ),
        })
        .strict(),
    ])
    .optional(),
});
/** C-994: the human's edit of their own comment. */
const commentEdit = z
  .object({
    entry_id: entryId,
    body: text,
    mentions: z.array(text).optional(),
  })
  .strict();
const instruction = z.object({
  body: text,
  work_item_id: id("work_item"),
  decision_id: id("decision").optional(),
});
const cardUpdate = z
  .object({
    hold: z
      .object({ reason: text, resume_condition: text })
      .strict()
      .nullable()
      .optional(),
    high_risk: z.boolean().optional(),
    title: text.optional(),
    goal: text.optional(),
    // C-858: whether a card may have no criteria is its template's rule.
    acceptance_criteria: z.array(text).optional(),
    priority: z.number().int().min(0).max(4).optional(),
    risk_tags: z
      .array(z.enum(["security", "permission", "numeric_rule"]))
      .optional(),
  })
  .strict()
  .refine((p) => Object.keys(p).length > 0);
const cardCancel = z
  .object({
    reason: z.string().optional(),
    story_children: z
      .object({
        action: z.enum(["cancel", "detach"]),
        ids: z.array(id("card")),
      })
      .strict()
      .optional(),
  })
  .strict();
const cardSupersede = z.object({ superseded_by: id("card") }).strict();
/** C-1086: the owner gives up a finished experiment, or takes that back. */
const experimentAbandon = z.object({ abandoned: z.boolean() }).strict();
/** C-955: “按设计开实现卡” links the new card as the design's follow-up. */
const designFollowup = z.object({ implementation_card: id("card") }).strict();
const primaryReplacement = z
  .object({
    replacement_work_item_id: id("work_item"),
    card_id: id("card"),
    template_key: text,
    reason: text,
  })
  .strict();
const workItemCancellation = z
  .object({
    reason: text,
    replaced_by_work_item_id: id("work_item").optional(),
  })
  .strict();
const cardSensitive = z.object({ sensitive: z.boolean() }).strict();
const decision = z.object({
  option: text,
  merge_override_reason: z
    .string()
    .superRefine((reason, context) => {
      const message = mergeOverrideReasonError(reason);
      if (message) context.addIssue({ code: "custom", message });
    })
    .optional(),
  /** C-760: with merge_override_reason, turn open holds into follow-ups. */
  merge_override_follow_up: z.boolean().optional(),
  rationale: z.string().optional(),
  snooze_until: z.string().optional(),
  raw_quote: z.string().optional(),
  delegate_future: z.boolean().optional(),
  /** C-192: "按建议处理"; the domain accepts it only from a human Actor. */
  via_suggestion: z.boolean().optional(),
  suggestion_progress_token: z.string().optional(),
  suggestion_version: z.number().int().nonnegative().optional(),
  /** C-899: files uploaded first (e.g. to this decision) given with the answer. */
  attachments: z.array(text).optional(),
  /** C-1077: the owner carries out (or revises) their own "其他" answer. */
  other_reading: z.literal(true).optional(),
});
const clarification = z.object({
  action: z.enum(["request_information", "explain"]),
  body: text.optional(),
});
const action = z
  .object({
    // C-890: free text, or one of the action's quick result keys.
    text: text.optional(),
    option: z.string().min(1).max(64).optional(),
    // C-899: extra words added to the chosen quick result.
    supplement: z.string().optional(),
    conclusion: z.enum(["false_alarm", "exited", "unconfirmed"]).optional(),
    attachments: z.array(text).optional(),
  })
  .strict()
  .refine(
    (p) => p.text !== undefined || p.option !== undefined,
    "text or option is required",
  );
const attachment = z.object({
  file: z
    .string()
    .max(MAX_ATTACHMENT_BASE64, attachmentTooLargeMessage())
    .optional(),
  // C-683: a complete resumable upload (videos) instead of `file`.
  upload_id: z.string().min(1).max(64).optional(),
  // C-683: what the browser measured and its cover frame (base64 JPEG).
  video: z
    .object({
      duration_seconds: z.number().min(0).optional(),
      width: z.number().int().min(0).optional(),
      height: z.number().int().min(0).optional(),
      video_codec: z.string().max(32).optional(),
      audio_codec: z.string().max(32).optional(),
    })
    .strict()
    .optional(),
  poster: z.string().max(base64Length(MAX_VIDEO_POSTER_BYTES)).optional(),
  // C-967: what the browser measured about an audio file.
  audio: z
    .object({
      duration_seconds: z.number().min(0).optional(),
      sample_rate: z.number().int().positive().optional(),
      channels: z.number().int().positive().optional(),
    })
    .strict()
    .optional(),
  mime: text,
  original_filename: z.string().optional(),
  note: z.string().optional(),
  kind: z.enum(["artifact", "evidence"]),
  attach_to: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("delivery"), id: id("delivery") }),
    z.object({ kind: z.literal("timeline_entry"), id: entryId }),
    // C-899: upload first, then name it when answering or completing.
    z.object({ kind: z.literal("decision"), id: id("decision") }),
    z.object({ kind: z.literal("human_action"), id: id("human_action") }),
  ]),
  basis: id("decision").optional(),
  sha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/u)
    .optional(),
  supersedes: text.optional(),
  // C-615: the `attachment-new-N` of the comment this file fills.
  ref_slot: z.number().int().min(1).max(MAX_REF_SLOT).optional(),
});
// Zod's optional fields include undefined in their inferred value types; domain omits them.
function defined<T extends object>(
  input: T,
): { [K in keyof T]: Exclude<T[K], undefined> } {
  return Object.fromEntries(
    Object.entries(input).filter(([, v]) => v !== undefined),
  ) as { [K in keyof T]: Exclude<T[K], undefined> };
}
function parsed<T>(
  schema: z.ZodType<T>,
  input: unknown,
  message = "Invalid request parameters",
): T {
  const result = schema.safeParse(input);
  if (!result.success)
    throw new HttpRejection(
      400,
      "validation_failed",
      message,
      result.error.issues,
    );
  return result.data;
}
function rejected(error: DomainError): never {
  const status =
    error.code === "not_found"
      ? 404
      : ["unauthorized", "forbidden_tool"].includes(error.code)
        ? 403
        : error.code === "validation_failed"
          ? 400
          : 409;
  throw new HttpRejection(status, error.code, error.message);
}
function must<T>(result: Result<T>): T {
  if (!result.ok) return rejected(result.error);
  return result.value;
}
export interface WriteContext {
  readonly checks?: import("./machine-checks.js").MachineChecks;
  readonly roleLaunchConfig?:
    | (() => import("@cardigan/roles").LaunchConfig | undefined)
    | undefined;
  readonly launchProfiles?: (() => readonly string[]) | undefined;
  readonly runLimit?: ((machine: string) => number) | undefined;
  readonly runLimitMaximum?: ((machine: string) => number) | undefined;
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly store: Store;
  readonly project_id: string;
  readonly clock: Clock;
  readonly dataDir: string;
  readonly mergeGate?: ProjectMergeGate | undefined;
  /**
   * Recheck the session after body/file IO and inside the command
   * transaction. C-988: the administrator only, for every route not listed
   * in `MEMBER_OPERATIONS` (default deny).
   */
  readonly authorize: () => unknown;
  /**
   * C-988 (ADR 0013 §7.1): the session check of the member-level routes:
   * any member or owner granted this project. The command's tier table and
   * `adminOnlyReason` decide again inside the write transaction. Absent:
   * member routes fall back to `authorize`.
   */
  readonly authorizeMember?: () => unknown;
  /** C-988: any role granted this project (observer-level commands). */
  readonly authorizeReader?: () => unknown;
  /** C-988: the viewer's granted projects (employee list); undefined = all. */
  readonly visibleProjects?: () => ReadonlySet<string> | undefined;
}

/**
 * C-988 (ADR 0013 §7.1): the write routes a member may reach, per group. A
 * route missing here keeps the administrator's `authorize`, so a new route
 * never widens access by being forgotten. Inside, the command tier table and
 * `adminOnlyReason` still refuse the administrator-only branches (cancelling
 * a card, sensitive flags, the five categories…).
 */
const MEMBER_OPERATIONS: Readonly<Record<string, readonly string[]>> = {
  cards: [
    "comments",
    "comment-edit",
    "instructions",
    "attachments",
    "update",
    "mark-done",
    "story-confirm",
  ],
  decisions: ["comments", "resolve", "source-unrelated"],
  "human-actions": ["complete", "cancel", "merge-blocking"],
};

/** The context of a member-level route (see `MEMBER_OPERATIONS`). */
function memberRoute(c: WriteContext): WriteContext {
  return c.authorizeMember ? { ...c, authorize: c.authorizeMember } : c;
}
interface CommandContext extends WriteContext {
  readonly idempotency?: { readonly key: string; readonly request: unknown };
}
function execute<T>(
  c: CommandContext,
  operation: (tx: StoreTransactionContext) => T,
): T {
  // This synchronous check also applies to cached responses and conflicts.
  c.authorize();
  if (!c.idempotency) return c.store.uow.run(operation);
  const result = c.store.runHumanIdempotent(
    { project_id: c.project_id, ...c.idempotency },
    operation,
  );
  if (!result.ok && result.error.code === "idempotency_conflict")
    throw new HttpRejection(
      409,
      "idempotency_conflict",
      "这次操作的幂等键已用于不同的请求内容，请恢复原内容后重试。",
    );
  return must(result).value;
}
/** One human command, one fresh project snapshot and one atomic effect; failures roll back. */
function run<T>(
  c: CommandContext,
  reduce: (
    s: CommandState,
    a: Actor,
    p: CommandPorts,
  ) => Result<CommandEffect<T>>,
): T {
  return execute(c, (tx) => applyCommand(c, tx, reduce));
}
function applyCommand<T>(
  c: CommandContext,
  tx: StoreTransactionContext,
  reduce: (
    s: CommandState,
    a: Actor,
    p: CommandPorts,
  ) => Result<CommandEffect<T>>,
): T {
  // C-987: the session's member, re-read in this write transaction.
  const actor = sessionActor(c, tx);
  const effect = must(
    reduce(
      loadCommandState(
        tx,
        c.project_id,
        {
          ...(c.mergeGate?.status === "enabled" && c.mergeGate.queue
            ? {
                merge_queue: { max_batch_size: c.mergeGate.queue.maxBatchSize },
              }
            : {}),
          merge_gate_enabled:
            c.mergeGate !== undefined && c.mergeGate.status !== "disabled",
        },
        // C-639/C-671: like MCP commands, the cards the request names (path
        // segments and the idempotent body) keep their whole history.
        { targets: [requestPath(c.req.url), c.idempotency?.request] },
      ),
      actor,
      { clock: c.clock, ids: tx.ids },
    ),
  );
  persistEffect(tx, c.project_id, effect);
  return effect.data;
}
/**
 * C-703: a write whose host work is asynchronous (outside this file's routes).
 * `replay` returns the result already recorded under the Idempotency-Key,
 * `record` stores this request's result under it, `run` applies one command
 * as part of the keyed request and `apply` one more command without the key.
 */
export function keyedHumanWrite(
  c: WriteContext,
  key: string,
  request: unknown,
) {
  const context: CommandContext = { ...c, idempotency: { key, request } };
  const missing = Symbol("uncached request");
  return {
    replay(): { readonly value: unknown } | undefined {
      try {
        // `execute` returns without running the operation only on a hit.
        return {
          value: execute<unknown>(context, () => {
            throw missing;
          }),
        };
      } catch (error) {
        if (error !== missing) throw error;
        return undefined;
      }
    },
    record: <T>(value: T): T => execute(context, () => value),
    run: <T>(
      reduce: (
        s: CommandState,
        a: Actor,
        p: CommandPorts,
      ) => Result<CommandEffect<T>>,
    ): T => run(context, reduce),
    apply: <T>(
      reduce: (
        s: CommandState,
        a: Actor,
        p: CommandPorts,
      ) => Result<CommandEffect<T>>,
    ): T => run(c, reduce),
  };
}
/** Decoded path segments of a request URL (query excluded). */
function requestPath(url: string | undefined): string[] {
  return (url ?? "")
    .replace(/\?.*$/su, "")
    .split("/")
    .flatMap((segment) => {
      try {
        return [decodeURIComponent(segment)];
      } catch {
        return [];
      }
    });
}
function cardResult<T>(result: Result<T>, operation: string): Result<T> {
  if (
    result.ok ||
    (operation === "cancel" && /[\u3400-\u9fff]/u.test(result.error.message))
  )
    return result;
  const code = result.error.code;
  const message =
    code === "not_found"
      ? "卡片在当前项目中不存在，请核对卡片编号。"
      : code === "illegal_transition"
        ? operation === "cancel"
          ? "已完成卡片不能取消；请建新卡，再把旧卡标记为被取代。"
          : "只有已完成或已取消的卡片才能标记为被取代。"
        : code === "validation_failed" && operation === "supersede"
          ? "卡片不能被自身取代，请填写同项目的另一张卡片编号。"
          : "卡片操作被拒绝，请检查填写的内容和卡片状态。";
  return { ok: false, error: { ...result.error, message } };
}
const ROLE_FIELD_LABELS: Readonly<Record<string, string>> = {
  role_id: "角色编号",
  display_name: "显示名",
  launch_profile_ref: "启动配置",
  "core_prompt 或 instructions": "角色说明（instructions）",
};
/** Domain role errors are partly English; the Workbench always answers in Chinese. */
function roleResult<T>(result: Result<T>, role_id: string): Result<T> {
  if (result.ok || /\p{Script=Han}/u.test(result.error.message)) return result;
  const { code, message } = result.error;
  const required = /^(.+) is required$/u.exec(message)?.[1];
  const text =
    code === "not_found"
      ? `角色 ${role_id} 或指定版本不存在，请刷新后重试。`
      : /already exists/u.test(message)
        ? `角色编号 ${role_id} 已存在，请换一个编号。`
        : required !== undefined
          ? `${ROLE_FIELD_LABELS[required] ?? required} 不能为空。`
          : "角色内容不符合要求，请检查后重试。";
  return { ok: false, error: { ...result.error, message: text } };
}
/** Project and role identifiers, as the CLI accepts them. */
const IDENTIFIER = /^[a-z0-9][a-z0-9._-]*$/u;
const roleList = z.array(z.string());
const roleFields = {
  display_name: z.string(),
  kind: z.enum(["produce", "verify", "standing"]),
  instructions: z.string(),
  harness: z.enum(HARNESSES),
  launch_profile_ref: z.string(),
  allowed_tools: roleList,
  capabilities: roleList,
  abilities: roleList,
  worktree: z.enum(["none", "readonly", "write"]),
  required_machine_tags: roleList,
};
// No actor, version or status fields: the human session is the only actor.
const roleCreate = z.object({ role_id: z.string(), ...roleFields }).strict();
const rolePatch = z
  .object(roleFields)
  .partial()
  .strict()
  .refine((p) => Object.keys(p).length > 0);
const roleCopy = z
  .object({
    role_id: z.string(),
    display_name: z.string().optional(),
    source: z.discriminatedUnion("kind", [
      z
        .object({
          kind: z.literal("default"),
          role_id: z.string(),
          harness: z.enum(HARNESSES),
          launch_profile_ref: text,
        })
        .strict(),
      z
        .object({
          kind: z.literal("project"),
          project_id: z.string().optional(),
          role_id: z.string(),
          version: z.number().int().positive().optional(),
        })
        .strict(),
    ]),
  })
  .strict();
const roleRoute =
  /^\/roles(?:\/(copy)|\/([^/]+)\/(update|activate|deactivate|rollback))?$/u;
const ROLE_INPUT_MESSAGE =
  "角色内容格式不正确：请检查字段名称、类型（产出、验证或常驻）、worktree 模式和列表字段。";

/** V9b: role writes call V9a's domain commands as the logged-in human, idempotently. */
async function serveRoleWrite(c: WriteContext, rest: string): Promise<boolean> {
  const match = roleRoute.exec(rest);
  if (!match || c.req.method === "GET") return false;
  if (c.req.method !== "POST") methodNotAllowed(["GET", "POST"]);
  const [, copy, encoded, operation] = match;
  if (!copy && !operation && rest !== "/roles") return false;
  c.authorize();
  const body = await readJsonBody(c.req);
  c.authorize();
  const key = parsed(
    z
      .string()
      .min(1)
      .max(256)
      .refine((s) => s.trim().length > 0),
    c.req.headers["idempotency-key"],
    "角色写入需要 Idempotency-Key",
  );
  let target: string;
  try {
    target = decodeURIComponent(encoded ?? "");
  } catch {
    throw new HttpRejection(400, "validation_failed", "角色编号编码不正确");
  }
  const context: CommandContext = {
    ...c,
    idempotency: { key, request: { method: "POST", rest, body } },
  };
  let role_id: string;
  let command: (
    state: { project_id: string; roles: ReturnType<typeof listRoleVersions> },
    actor: Actor,
    ports: CommandPorts,
    tx: StoreTransactionContext,
  ) => Result<RoleEffect>;
  if (copy) {
    const input = parsed(roleCopy, body, ROLE_INPUT_MESSAGE);
    // Same identifier rule as `cardigan project create`; checked before any lookup.
    if (
      input.source.kind === "project" &&
      input.source.project_id !== undefined &&
      !IDENTIFIER.test(input.source.project_id)
    )
      throw new HttpRejection(
        400,
        "validation_failed",
        "来源项目编号不合法：只能用小写字母、数字、点、下划线和短横线，且以字母或数字开头。",
      );
    role_id = input.role_id;
    command = (state, actor, ports, tx) => {
      let source: RoleDefinition;
      if (input.source.kind === "default") {
        if (!isDefaultRoleId(input.source.role_id))
          throw new HttpRejection(
            404,
            "not_found",
            `默认角色包没有 ${input.source.role_id}`,
          );
        source = defaultRoleDefinition(input.source.role_id, {
          harness: input.source.harness,
          launch_profile_ref: input.source.launch_profile_ref,
        });
      } else {
        const project = input.source.project_id ?? c.project_id;
        if (!c.store.getProject(project))
          throw new HttpRejection(
            404,
            "not_found",
            `来源项目 ${project} 不存在`,
          );
        const found = getRoleVersion(
          tx,
          project,
          input.source.role_id,
          input.source.version,
        );
        if (!found)
          throw new HttpRejection(
            404,
            "not_found",
            `来源角色 ${input.source.role_id} 的指定版本不存在`,
          );
        source = found;
      }
      return copyRole(
        state,
        actor,
        {
          source,
          role_id,
          ...(input.display_name?.trim()
            ? { display_name: input.display_name }
            : {}),
        },
        ports,
      );
    };
  } else if (!operation) {
    const input = parsed(roleCreate, body, ROLE_INPUT_MESSAGE);
    role_id = input.role_id;
    command = (state, actor, ports) =>
      createRole(state, actor, input as RoleDefinition, ports);
  } else {
    role_id = target;
    if (operation === "update") {
      const patch = parsed(rolePatch, body, ROLE_INPUT_MESSAGE) as RolePatch;
      command = (state, actor, ports) =>
        updateRole(state, actor, role_id, patch, ports);
    } else if (operation === "rollback") {
      const { version } = parsed(
        z.object({ version: z.number().int().positive() }).strict(),
        body,
        "回退需要填写正整数版本号。",
      );
      command = (state, actor, ports) =>
        rollbackRole(state, actor, role_id, version, ports);
    } else {
      parsed(z.object({}).strict(), body, "启用或停用不接受其他参数。");
      command = (state, actor, ports) =>
        (operation === "activate" ? activateRole : deactivateRole)(
          state,
          actor,
          role_id,
          ports,
        );
    }
  }
  const output = execute(context, (tx) => {
    const actor = sessionActor(c, tx);
    const effect = must(
      roleResult(
        command(
          {
            project_id: c.project_id,
            roles: listRoleVersions(tx, c.project_id),
          },
          actor,
          { clock: c.clock, ids: tx.ids },
          tx,
        ),
        role_id,
      ),
    );
    const ref = effect.data.launch_profile_ref;
    if (operation !== "deactivate" && !c.launchProfiles?.().includes(ref))
      throw new HttpRejection(
        400,
        "validation_failed",
        `角色 ${role_id} 引用的启动配置 ${ref} 不存在于 launch.yaml`,
      );
    persistRoleEffect(tx, c.project_id, effect);
    return effect.data;
  });
  sendJson(c.res, 200, output);
  return true;
}
const routes =
  /^\/(cards|decisions|human-actions)\/([^/]+)\/(comments|comment-edit|instructions|attachments|resolve|complete|update|cancel|reassign|merge-blocking|supersede|recheck-merge|mark-done|story-confirm|sensitive|merge-solo|merge-window|design-followup|experiment-abandon|distill|distillation-decision|source-unrelated)$/u;
/** Returns false for read routes, leaving M5.1's handlers and method checks intact. */
export async function serveWrite(
  admin: WriteContext,
  rest: string,
): Promise<boolean> {
  // C-988: rebound to the member check for the routes in MEMBER_OPERATIONS.
  let c = admin;
  const exportId = /^\/roles\/([a-z0-9][a-z0-9._-]*)\/export$/u.exec(rest)?.[1];
  if (exportId) {
    if (c.req.method !== "GET") methodNotAllowed(["GET"]);
    c.authorize();
    const role = c.store.uow.read((tx) =>
      getRoleVersion(tx, c.project_id, exportId),
    );
    if (!role) throw new HttpRejection(404, "not_found", "角色不存在");
    sendJson(c.res, 200, { markdown: exportRoleMarkdown(role) });
    return true;
  }
  if (rest === "/role-document/preview" || rest === "/role-document/apply") {
    if (c.req.method !== "POST") methodNotAllowed(["POST"]);
    c.authorize();
    if (c.req.headers.authorization !== undefined)
      throw new HttpRejection(403, "unauthorized", "仅支持人类会话");
    // The document ceiling is measured after JSON decoding. An escaped byte can take
    // six wire bytes; reserve the snapshot envelope separately so preview remains applicable.
    const apply = rest.endsWith("/apply");
    const envelopeBytes = Buffer.byteLength(
      JSON.stringify(
        apply ? { markdown: "", snapshot: "0".repeat(64) } : { markdown: "" },
      ),
    );
    const body = await readJsonBody(
      c.req,
      6 * MAX_JSON_BODY_BYTES + envelopeBytes,
    );
    if (
      typeof body.markdown === "string" &&
      Buffer.byteLength(body.markdown) > MAX_JSON_BODY_BYTES
    )
      throw new HttpRejection(
        413,
        "payload_too_large",
        "Markdown 文件不能超过 64 KiB",
      );
    const context = {
      ...c,
      actor: c.store.uow.read((tx) => sessionActor(c, tx)),
      launchConfig: c.roleLaunchConfig ?? (() => undefined),
      authorize: (
        tx: Pick<ReadRepositories, "members">,
        employees: boolean,
      ) => {
        if (employees) requireEmployeeOwner(c, tx);
        else c.authorize();
      },
    };
    const schema = z.strictObject({ markdown: z.string() });
    try {
      if (!apply)
        sendJson(
          c.res,
          200,
          previewRoleDocument(context, parsed(schema, body).markdown),
        );
      else {
        const { markdown, snapshot } = parsed(
          schema.extend({ snapshot: z.string() }),
          body,
        );
        const key = parsed(
          requiredKey,
          c.req.headers["idempotency-key"],
          "应用需要 Idempotency-Key",
        );
        sendJson(
          c.res,
          200,
          applyRoleDocument(context, markdown, snapshot, key),
        );
      }
    } catch (e) {
      if (e instanceof RoleDocumentError) rejected(e);
      if (e instanceof RoleMarkdownError)
        throw new HttpRejection(400, "validation_failed", e.message);
      throw e;
    }
    return true;
  }
  if (await serveEmployees(c, rest)) return true;
  if (rest === "/cards" && c.req.method === "POST") {
    // ADR 0013 §7.1: `create_card` is member level.
    c = memberRoute(admin);
    c.authorize();
    const body = await readJsonBody(c.req);
    const key = parsed(
      requiredKey,
      c.req.headers["idempotency-key"],
      "创建卡片需要 Idempotency-Key",
    );
    const input = parsed(
      z
        .object({
          template_id: text,
          title: text,
          goal: text,
          acceptance_criteria: z.array(text).optional(),
          parent_card_id: id("card").optional(),
          related_cards: z.array(id("card")).max(20).optional(),
          adopt_experiment: z
            .object({
              card_id: id("card"),
              mode: z.enum(["redo", "promote"]),
            })
            .strict()
            .optional(),
          state_and_save: z
            .union([
              z.literal("无写入"),
              z
                .object({
                  save_timing: text,
                  leave_behavior: text,
                  failure_feedback: text,
                  consistency: text,
                })
                .strict(),
            ])
            .optional(),
        })
        .strict(),
      body,
    );
    const card = run(
      { ...c, idempotency: { key, request: { method: "POST", rest, body } } },
      (state, actor, ports) => {
        const template = latestCardTemplate(
          [
            ...(state.card_templates ?? []),
            ...builtinCardTemplatesForFlow(
              state.project_preferences?.find((p) => p.id === state.project_id)
                ?.flow_version,
            ),
          ],
          input.template_id,
        );
        const project = template?.requires_repo
          ? c.store.getProject(c.project_id)
          : undefined;
        // C-684: the person may only use templates the project opened to people.
        const result = createHumanCard(
          state,
          actor,
          {
            title: input.title,
            goal: input.goal,
            template_id: input.template_id,
            acceptance_criteria: input.acceptance_criteria ?? [],
            source: { kind: "quote", text: input.goal },
            ...(input.parent_card_id
              ? { parent_card_id: input.parent_card_id }
              : {}),
            ...(input.related_cards?.length
              ? { related_cards: input.related_cards }
              : {}),
            ...(input.adopt_experiment
              ? { adopt_experiment: input.adopt_experiment }
              : {}),
            ...(input.state_and_save
              ? { state_and_save: input.state_and_save }
              : {}),
            ...(project?.repo_path && project.base_branch
              ? { repo: project.repo_path, base_branch: project.base_branch }
              : {}),
          },
          ports,
        );
        if (!result.ok) return result;
        // The creation entry, so the dialog can attach its files to it.
        const created = result.value.events.find(
          (e) =>
            e.type === "card_created" && e.card_id === result.value.data.id,
        );
        const entry = result.value.timeline.find(
          (e) =>
            e.card_id === result.value.data.id && e.event_seq === created?.seq,
        );
        return {
          ok: true as const,
          value: {
            ...result.value,
            data: { id: result.value.data.id, entry_id: entry?.id ?? null },
          },
        };
      },
    );
    sendJson(c.res, 201, card);
    return true;
  }
  if (rest === "/card-templates" || rest === "/card-templates/validate") {
    // "validate" is also a legal template ID: GET reads its details, POST previews.
    if (c.req.method === "GET") return false;
    if (c.req.method !== "POST") methodNotAllowed(["GET", "POST"]);
    c.authorize();
    const body = await readJsonBody(c.req);
    // Zod checks transport types; domain rejects invalid unions, references and lifecycle changes.
    const input = parsed(
      templateChange,
      body,
      "模板字段格式不正确，请检查表单。",
    ) as TemplateChange;
    if (rest.endsWith("/validate")) {
      const result = c.store.uow.read((tx) =>
        manageCardTemplate(
          loadCommandState(tx, c.project_id),
          sessionActor(c, tx),
          input,
          previewPorts(c.clock.now()),
        ),
      );
      sendJson(c.res, 200, {
        valid: result.ok,
        reason: result.ok ? null : result.error.message,
      });
    } else {
      const key = parsed(
        requiredKey,
        c.req.headers["idempotency-key"],
        "模板写入需要 Idempotency-Key",
      );
      const output = run(
        { ...c, idempotency: { key, request: { method: "POST", rest, body } } },
        (s, a, ports) => manageCardTemplate(s, a, input, ports),
      );
      sendJson(c.res, 200, output);
    }
    return true;
  }
  if (rest === "/release-notes") {
    if (c.req.method === "GET") return false;
    if (c.req.method !== "POST") methodNotAllowed(["GET", "POST"]);
    c.authorize();
    const body = await readJsonBody(c.req);
    const key = parsed(
      requiredKey,
      c.req.headers["idempotency-key"],
      "保存发版说明需要 Idempotency-Key",
    );
    // Shapes only; the domain checks the version, body length and links.
    const input = parsed(
      z
        .object({
          version: z.string(),
          body: z.string(),
          decision_id: z.string().optional(),
          base_revision: z.number().int().min(0).optional(),
        })
        .strict(),
      body,
      "发版说明字段格式不正确",
    );
    sendJson(
      c.res,
      200,
      run(
        { ...c, idempotency: { key, request: { method: "POST", rest, body } } },
        (s, a, ports) => writeReleaseNote(s, a, input, ports),
      ),
    );
    return true;
  }
  if (rest === "/roles" || rest.startsWith("/roles/"))
    return serveRoleWrite(c, rest);
  if (rest === "/execution/capacity") {
    if (c.req.method === "GET") return false;
    if (c.req.method !== "POST") methodNotAllowed(["GET", "POST"]);
    c.authorize();
    const body = await readJsonBody(c.req);
    const key = parsed(
      requiredKey,
      c.req.headers["idempotency-key"],
      "并发上限写入需要 Idempotency-Key",
    );
    const input = parsed(
      z
        .object({
          machine_id: text,
          limit: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
        })
        .strict(),
      body,
    );
    const maximum =
      c.runLimitMaximum?.(input.machine_id) ?? DEFAULT_MAX_RUN_LIMIT;
    parsed(
      z.number().max(maximum),
      input.limit,
      runLimitMaximumMessage(maximum),
    );
    const output = execute(
      { ...c, idempotency: { key, request: { method: "POST", rest, body } } },
      (tx) => {
        const session = c.authorize();
        const member = activeOwner(tx.members.list());
        if (
          !member ||
          !session ||
          typeof session !== "object" ||
          !("member_id" in session) ||
          session.member_id !== member.id
        )
          throw new HttpRejection(403, "unauthorized", "没有有效的人成员身份");
        const effect = must(
          setRunLimit({ kind: "human", project_id: c.project_id }, input, {
            machines: runCapacityMachines(c.store, tx),
            previous: effectiveRunLimit(
              c.store,
              input.machine_id,
              c.runLimit,
              c.runLimitMaximum,
            ),
            maximum,
            member_id: member.id,
            clock: c.clock,
            ids: tx.global_ids,
          }),
        );
        persistRunLimitEffect(c.store.database, tx, effect);
        return effect.setting;
      },
    );
    sendJson(c.res, 200, output);
    return true;
  }
  const manualWorkItem = /^\/work-items\/(W-[0-9]+)\/manual-assign$/.exec(rest);
  if (manualWorkItem) {
    if (c.req.method !== "POST") methodNotAllowed(["POST"]);
    c.authorize();
    const input = parsed(
      z.object({ manual_assign: z.boolean() }).strict(),
      await readJsonBody(c.req),
    );
    const work_item_id = parsed(id("work_item"), manualWorkItem[1]);
    const key = parsed(
      text,
      c.req.headers["idempotency-key"],
      "工作项写入需要 Idempotency-Key",
    );
    const context: CommandContext = {
      ...c,
      idempotency: { key, request: { rest, input } },
    };
    sendJson(
      c.res,
      200,
      run(context, (s, a, ports) =>
        updateWorkItem(
          s,
          a,
          { work_item_id, manual_assign: input.manual_assign },
          ports,
        ),
      ),
    );
    return true;
  }
  // C-778: the human hands a mis-assigned primary slot to another producer.
  const primaryWorkItem = /^\/work-items\/(W-[0-9]+)\/replace-primary$/.exec(
    rest,
  );
  if (primaryWorkItem) {
    if (c.req.method !== "POST") methodNotAllowed(["POST"]);
    c.authorize();
    const input = parsed(primaryReplacement, await readJsonBody(c.req));
    const work_item_id = parsed(id("work_item"), primaryWorkItem[1]);
    const key = parsed(
      text,
      c.req.headers["idempotency-key"],
      "工作项写入需要 Idempotency-Key",
    );
    const context: CommandContext = {
      ...c,
      idempotency: { key, request: { rest, input } },
    };
    sendJson(
      c.res,
      200,
      run(context, (s, a, ports) =>
        replacePrimaryWorkItem(s, a, { work_item_id, ...input }, ports),
      ),
    );
    return true;
  }
  // C-853: the human retires a superseded work item.
  const cancelledWorkItem = /^\/work-items\/(W-[0-9]+)\/cancel$/.exec(rest);
  if (cancelledWorkItem) {
    if (c.req.method !== "POST") methodNotAllowed(["POST"]);
    c.authorize();
    const input = parsed(workItemCancellation, await readJsonBody(c.req));
    const work_item_id = parsed(id("work_item"), cancelledWorkItem[1]);
    const key = parsed(
      text,
      c.req.headers["idempotency-key"],
      "工作项写入需要 Idempotency-Key",
    );
    const context: CommandContext = {
      ...c,
      idempotency: { key, request: { rest, input } },
    };
    sendJson(
      c.res,
      200,
      run(context, (s, a, ports) =>
        updateWorkItem(
          s,
          a,
          {
            work_item_id,
            status: "cancelled",
            reason: input.reason,
            ...(input.replaced_by_work_item_id === undefined
              ? {}
              : { replaced_by_work_item_id: input.replaced_by_work_item_id }),
          },
          ports,
        ),
      ),
    );
    return true;
  }
  if (rest === "/preferences") {
    if (c.req.method === "GET") return false;
    if (c.req.method !== "POST") methodNotAllowed(["GET", "POST"]);
    c.authorize();
    const body = await readJsonBody(c.req);
    const key = parsed(
      z
        .string()
        .min(1)
        .max(256)
        .refine((s) => s.trim().length > 0),
      c.req.headers["idempotency-key"],
      "偏好写入需要 Idempotency-Key",
    );
    const context: CommandContext = {
      ...c,
      idempotency: { key, request: { method: "POST", rest, body } },
    };
    const input = parsed(
      z
        .object({
          system_auto_assign_verifiers: z.boolean().optional(),
          system_reminders: z.boolean().optional(),
          pm_owner_messages: z.boolean().optional(),
          system_reminder_policy: z.unknown().optional(),
          cross_card_read: z.boolean().optional(),
          // C-685: values are checked by the domain.
          shared_files_access: z
            .record(z.string().max(64), z.enum(["read_write", "read", "none"]))
            .optional(),
          auto_merge_paused: z.boolean().optional(),
          auto_merge: z.enum(["off", "on"]).optional(),
          high_risk_paths: z.array(z.string()).optional(),
          auto_merge_after_minutes: z
            .number()
            .int()
            .min(1)
            .max(1440)
            .nullable()
            .optional(),
          merge_confirm_snooze_default_minutes: z
            .number()
            .int()
            .min(1)
            .max(1440)
            .optional(),
          merge_confirm_snooze_max_minutes: z
            .number()
            .int()
            .min(60)
            .max(10080)
            .optional(),
          merge_confirm_stall_after_minutes: z
            .number()
            .int()
            .min(1)
            .max(1440)
            .optional(),
          decision_delegation: z.record(z.string(), z.boolean()).optional(),
          pm_merge_confirmation: z.boolean().optional(),
          pm_confirm_role_rule_implementations: z.boolean().optional(),
          pm_confirm_human_decided_merges: z.boolean().optional(),
          // C-253: the range (integers 1..REVIEW_MAX_ROUNDS_CEILING) is checked by the domain.
          review_max_rounds: z.number().optional(),
          independent_review_max_rounds: z.number().optional(),
          independent_review_limit_delegation: z.boolean().optional(),
          independent_review_limit_delegation_max: z
            .number()
            .nullable()
            .optional(),
          board_collapsed_lanes: z
            .record(z.string().max(64), z.boolean().nullable())
            .optional(),
          human_card_templates: z
            .record(z.string().max(64), z.boolean())
            .optional(),
        })
        .strict(),
      body,
    );
    const output = run(context, (s, a, ports) =>
      setProjectPreferences(
        s,
        a,
        {
          ...(input.system_auto_assign_verifiers !== undefined
            ? {
                system_auto_assign_verifiers:
                  input.system_auto_assign_verifiers,
              }
            : {}),
          ...(input.pm_owner_messages !== undefined
            ? { pm_owner_messages: input.pm_owner_messages }
            : {}),
          ...(input.system_reminders !== undefined
            ? { system_reminders: input.system_reminders }
            : {}),
          ...(input.system_reminder_policy !== undefined
            ? {
                system_reminder_policy:
                  input.system_reminder_policy as SystemReminderPolicy | null,
              }
            : {}),
          ...(input.cross_card_read !== undefined
            ? { cross_card_read: input.cross_card_read }
            : {}),
          ...(input.shared_files_access !== undefined
            ? { shared_files_access: input.shared_files_access }
            : {}),
          ...(input.auto_merge !== undefined
            ? { auto_merge: input.auto_merge }
            : {}),
          ...(input.high_risk_paths !== undefined
            ? { high_risk_paths: input.high_risk_paths }
            : {}),
          ...(input.auto_merge_paused !== undefined
            ? { auto_merge_paused: input.auto_merge_paused }
            : {}),
          ...(input.auto_merge_after_minutes !== undefined
            ? { auto_merge_after_minutes: input.auto_merge_after_minutes }
            : {}),
          ...(input.merge_confirm_stall_after_minutes !== undefined
            ? {
                merge_confirm_stall_after_minutes:
                  input.merge_confirm_stall_after_minutes,
              }
            : {}),
          ...(input.merge_confirm_snooze_default_minutes !== undefined
            ? {
                merge_confirm_snooze_default_minutes:
                  input.merge_confirm_snooze_default_minutes,
              }
            : {}),
          ...(input.merge_confirm_snooze_max_minutes !== undefined
            ? {
                merge_confirm_snooze_max_minutes:
                  input.merge_confirm_snooze_max_minutes,
              }
            : {}),
          ...(input.decision_delegation !== undefined
            ? { decision_delegation: input.decision_delegation }
            : {}),
          ...(input.pm_confirm_role_rule_implementations !== undefined
            ? {
                pm_confirm_role_rule_implementations:
                  input.pm_confirm_role_rule_implementations,
              }
            : {}),
          ...(input.pm_confirm_human_decided_merges !== undefined
            ? {
                pm_confirm_human_decided_merges:
                  input.pm_confirm_human_decided_merges,
              }
            : {}),
          ...(input.pm_merge_confirmation !== undefined
            ? { pm_merge_confirmation: input.pm_merge_confirmation }
            : {}),
          ...(input.board_collapsed_lanes !== undefined
            ? { board_collapsed_lanes: input.board_collapsed_lanes }
            : {}),
          ...(input.human_card_templates !== undefined
            ? { human_card_templates: input.human_card_templates }
            : {}),
          ...(input.review_max_rounds !== undefined
            ? { review_max_rounds: input.review_max_rounds }
            : {}),
          ...(input.independent_review_max_rounds !== undefined
            ? {
                independent_review_max_rounds:
                  input.independent_review_max_rounds,
              }
            : {}),
          ...(input.independent_review_limit_delegation !== undefined
            ? {
                independent_review_limit_delegation:
                  input.independent_review_limit_delegation,
              }
            : {}),
          ...(input.independent_review_limit_delegation_max !== undefined
            ? {
                independent_review_limit_delegation_max:
                  input.independent_review_limit_delegation_max,
              }
            : {}),
        },
        ports,
      ),
    );
    sendJson(c.res, 200, output);
    return true;
  }
  if (rest === "/notices/read") {
    if (c.req.method !== "POST") methodNotAllowed(["POST"]);
    // ADR 0013 §7.1: observer level — only one's own read marks; the session
    // check is the project grant, the command tier admits every role.
    c = { ...admin, authorize: admin.authorizeReader ?? admin.authorize };
    c.authorize();
    const body = await readJsonBody(c.req);
    const input = parsed(
      z
        .object({
          notice_ids: z.array(z.string().min(1).max(64)).min(1).max(200),
        })
        .strict(),
      body,
    );
    const output = run(c, (s, a, ports) => markNoticesRead(s, a, input, ports));
    sendJson(c.res, 200, output);
    return true;
  }
  const match = routes.exec(rest);
  if (!match) return false;
  const [, group, encoded, operation] = match;
  let key: string;
  try {
    key = decodeURIComponent(encoded ?? "");
  } catch {
    throw new HttpRejection(
      400,
      "validation_failed",
      "Malformed identifier encoding",
    );
  }
  const supported =
    group === "cards"
      ? [
          "comments",
          "comment-edit",
          "instructions",
          "attachments",
          "update",
          "cancel",
          "supersede",
          "recheck-merge",
          "mark-done",
          "story-confirm",
          "sensitive",
          "merge-solo",
          "merge-window",
          "design-followup",
          "experiment-abandon",
          "distill",
          "distillation-decision",
        ]
      : group === "decisions"
        ? ["comments", "resolve", "source-unrelated"]
        : ["complete", "cancel", "reassign", "merge-blocking"];
  if (!supported.includes(operation ?? "")) return false;
  if (MEMBER_OPERATIONS[group ?? ""]?.includes(operation ?? ""))
    c = memberRoute(admin);
  if (c.req.method !== "POST") methodNotAllowed(["POST"]);
  c.authorize();
  const body =
    operation === "attachments"
      ? await readJsonBody(
          c.req,
          MAX_MCP_BODY_BYTES,
          attachmentTooLargeMessage(),
        )
      : await readJsonBody(c.req);
  c.authorize();
  const header = c.req.headers["idempotency-key"];
  if (operation === "mark-done")
    parsed(requiredKey, header, "标记完成需要 Idempotency-Key");
  if (operation === "story-confirm")
    parsed(requiredKey, header, "确认开卡需要 Idempotency-Key");
  const context: CommandContext = {
    ...c,
    ...(header === undefined
      ? {}
      : {
          idempotency: {
            key: parsed(
              z
                .string()
                .min(1)
                .max(256)
                .refine((s) => s.trim().length > 0),
              header,
            ),
            request: { method: "POST", group, key, operation, body },
          },
        }),
  };
  const missing = Symbol("uncached request");
  const replay = () => {
    if (!context.idempotency) return missing;
    try {
      return execute<unknown>(context, () => {
        throw missing;
      });
    } catch (error) {
      if (error !== missing) throw error;
      return missing;
    }
  };
  const cached = replay();
  if (cached !== missing) {
    sendJson(c.res, 200, cached);
    return true;
  }
  let output: unknown;
  if (group === "cards") {
    const card_id = parsed(id("card"), key);
    if (operation === "mark-done") {
      const input = defined(
        parsed(
          z
            .object({
              result: text,
              attachments: z.array(z.string()).optional(),
              // C-503: the story summary the person confirmed against.
              story_summary_entry_id: entryId.optional(),
              // C-863: the end type; the domain allows done, wontdo, duplicate.
              resolution: z.string().optional(),
            })
            .strict(),
          body,
          "请填写非空完成结果，并选择同卡证据附件。",
        ),
      );
      output = run(context, (s, a, ports) =>
        markCardDone(s, a, { card_id, ...input }, ports),
      );
    } else if (operation === "story-confirm") {
      // C-503: the human session confirms the version it saw; the domain opens
      // every child in this one transaction or none.
      const input = parsed(
        z.object({ version: z.number().int().positive() }).strict(),
        body,
        "请提交所确认的拆解方案版本号。",
      );
      output = run(context, (s, a, ports) =>
        confirmStoryProposal(
          s,
          a,
          { card_id, version: input.version },
          {
            ...ports,
            project_repositories: projectRepositories(c.store, a.project_id),
          },
        ),
      );
    } else if (operation === "recheck-merge") {
      const input = parsed(
        z.object({ completion_id: id("delivery") }).strict(),
        body,
      );
      if (c.mergeGate?.status !== "enabled")
        throw new HttpRejection(
          409,
          "illegal_transition",
          c.mergeGate?.status === "invalid"
            ? c.mergeGate.reason
            : "该项目未启用合并闸门，不能重新检查。",
        );
      output = run(context, (s, a, ports) => {
        const plan = prepareMergePlan(s, card_id);
        if (!plan.ok)
          throw new HttpRejection(
            409,
            "illegal_transition",
            "暂时无法重新检查：请确认卡片仍待合并、当前完成申请已通过审核，且没有待处理的阻塞事项。",
          );
        if (plan.value.completion_id !== input.completion_id)
          throw new HttpRejection(
            409,
            "illegal_transition",
            "完成申请已更新，请刷新后重新检查。",
          );
        if (!canRecheckMerge(s.events, card_id, plan.value.completion_id))
          throw new HttpRejection(
            409,
            "illegal_transition",
            "当前完成申请没有失败或超时的检查结果，也没有失败的合并执行，不能重新检查。",
          );
        return recheckMerge(
          {
            ...s,
            project_settings: {
              ...s.project_settings,
              merge_gate_enabled: true,
            },
          },
          a,
          { card_id },
          ports,
        );
      });
    } else if (operation === "update") {
      const p = defined(
        parsed(
          cardUpdate,
          body,
          "请填写非空标题、目标、验收标准及有效的数字优先级。",
        ),
      );
      output = run(context, (s, a, ports) =>
        cardResult(updateCard(s, a, { ...p, card_id }, ports), "update"),
      );
    } else if (operation === "cancel") {
      const { reason, story_children } = parsed(
        cardCancel,
        body,
        "取消原因须为文字，可留空。",
      );
      // Cancellation and its optional explanation share the idempotent transaction.
      output = execute(context, (tx) => {
        const card = applyCommand(context, tx, (s, a, ports) =>
          cardResult(
            updateCard(
              s,
              a,
              {
                card_id,
                status: "cancelled",
                ...(story_children ? { story_children } : {}),
              },
              ports,
            ),
            "cancel",
          ),
        );
        if (reason?.trim())
          applyCommand(context, tx, (s, a, ports) =>
            postComment(
              s,
              a,
              { card_id, body: `取消卡片原因：${reason}` },
              ports,
            ),
          );
        return card;
      });
    } else if (operation === "merge-solo") {
      const p = parsed(
        z.object({ solo: z.boolean() }).strict(),
        body,
        "solo 须为布尔值。",
      );
      output = run(context, (s, a, ports) =>
        setMergeSolo(
          s,
          a,
          { ...p, card_id, reason: "人在卡片详情设置" },
          ports,
        ),
      );
    } else if (operation === "merge-window") {
      const p = parsed(
        z.object({ open: z.boolean(), reason: z.string().min(1) }).strict(),
        body,
        "需要窗口状态和理由。",
      );
      output = run(context, (s, a, ports) =>
        setMergeWindow(s, a, { ...p, card_id }, ports),
      );
    } else if (operation === "sensitive") {
      // C-65: human-only; the domain rejects any agent actor.
      const p = parsed(cardSensitive, body, "sensitive 须为 true 或 false。");
      // C-72: tell the Workbench whether the flag actually changed, so a
      // no-op unmark does not promise a restarted auto-merge timeout.
      output = run(context, (s, a, ports) => {
        const result = setCardSensitive(s, a, { ...p, card_id }, ports);
        if (!result.ok) return result;
        const changed = result.value.events.some(
          (e) => e.type === "card_sensitivity_changed",
        );
        let auto_merge_due_at: string | null = null;
        if (!changed)
          for (const q of s.decisions) {
            if (q.trigger !== "merge_confirmation" || q.card_id !== card_id)
              continue;
            const schedule = autoMergeSchedule(s, q.id);
            if (
              schedule.ok &&
              (auto_merge_due_at === null ||
                Date.parse(schedule.value.due_at) <
                  Date.parse(auto_merge_due_at))
            )
              auto_merge_due_at = schedule.value.due_at;
          }
        return {
          ok: true as const,
          value: {
            ...result.value,
            data: { card: result.value.data, changed, auto_merge_due_at },
          },
        };
      });
    } else if (operation === "distill") {
      // C-958: the owner asks PM Office to distill this card into a rule.
      const p = parsed(
        z.object({ note: z.string().max(500).optional() }).strict(),
        body,
        "提炼要求最多 500 字。",
      );
      output = run(context, (s, a, ports) =>
        requestDistillation(
          s,
          a,
          { card_id, ...(p.note === undefined ? {} : { note: p.note }) },
          ports,
        ),
      );
    } else if (operation === "distillation-decision") {
      // C-958: the owner's confirmation settles the draft's memory proposals
      // in the same transaction; a failure rolls both back.
      const p = parsed(
        z
          .object({
            number: z.number().int().positive(),
            verdict: z.enum(["confirm", "return", "discard"]),
            note: z.string().max(500).optional(),
          })
          .strict(),
        body,
        "请提交提炼编号和处理结果（confirm、return 或 discard）。",
      );
      const now = c.clock.now();
      output = execute(context, (tx) => {
        const result = applyCommand(context, tx, (s, a, ports) =>
          decideDistillation(
            s,
            a,
            {
              card_id,
              number: p.number,
              verdict: p.verdict,
              ...(p.note === undefined ? {} : { note: p.note }),
            },
            {
              ...ports,
              memory_revisions: (refs) =>
                distillationMemoryFacts(c.store, c.project_id, refs),
            },
          ),
        );
        try {
          settleMemoryProposalsAsOwner(
            c.store,
            c.project_id,
            {
              confirm: result.confirm_revision_ids,
              reject: result.reject_revision_ids,
              note: `提炼 ${card_id} #${p.number}`,
            },
            now,
            (c.authorize() as WebSession).member_id,
          );
        } catch (error) {
          if (error instanceof MemoryError)
            rejected({ code: error.code, message: error.message });
          throw error;
        }
        return result;
      });
    } else if (operation === "design-followup") {
      const p = parsed(
        designFollowup,
        body,
        "请填写同项目的实现卡编号，例如 C-123。",
      );
      // Append inside the write, on the stored follow-ups: a PM edit made
      // while the dialog was open is kept, and a retry adds nothing twice.
      output = run(context, (s, a, ports) => {
        const current = s.cards.find((c) => c.id === card_id);
        const followups = current?.design_outcome?.followups ?? [];
        const result = updateCard(
          s,
          a,
          {
            card_id,
            design_outcome: {
              followups: [
                ...followups,
                { kind: "implementation_card", card_id: p.implementation_card },
              ],
            },
          },
          ports,
        );
        return result.ok || /\p{Script=Han}/u.test(result.error.message)
          ? result
          : cardResult(result, "design-followup");
      });
    } else if (operation === "supersede") {
      const p = parsed(
        cardSupersede,
        body,
        "请填写同项目的卡片编号，例如 C-123。",
      );
      output = run(context, (s, a, ports) =>
        cardResult(supersedeCard(s, a, { ...p, card_id }, ports), "supersede"),
      );
    } else if (operation === "experiment-abandon") {
      const p = parsed(experimentAbandon, body);
      output = run(context, (s, a, ports) =>
        setExperimentAbandoned(s, a, { ...p, card_id }, ports),
      );
    } else if (operation === "comments") {
      const p = defined(parsed(cardComment, body));
      output = run(context, (s, a, ports) =>
        postComment(s, a, { ...p, card_id }, ports),
      );
    } else if (operation === "comment-edit") {
      const p = defined(parsed(commentEdit, body));
      output = run(context, (s, a, ports) =>
        editComment(s, a, { ...p, card_id }, ports),
      );
    } else if (operation === "instructions") {
      const p = parsed(instruction, body);
      output = run(context, (s, a, ports) =>
        issueInstruction(s, a, { ...p, card_id }, ports),
      );
    } else {
      // Name the configured limit instead of a generic schema failure (C-616).
      if (
        typeof body.file === "string" &&
        body.file.length > MAX_ATTACHMENT_BASE64
      )
        throw new HttpRejection(
          413,
          "payload_too_large",
          attachmentTooLargeMessage(),
        );
      const { file, upload_id, sha256, poster, video, audio, ...rest } =
        defined(parsed(attachment, body));
      const p = {
        ...rest,
        ...(video ? { video: defined(video) } : {}),
        ...(audio ? { audio: defined(audio) } : {}),
      };
      if ((file === undefined) === (upload_id === undefined))
        throw new HttpRejection(
          400,
          "validation_failed",
          "Provide exactly one of file and upload_id",
        );
      // C-683: the cover frame is stored first, as its own blob; the host
      // only checks it is a JPEG of bounded size, never decodes it.
      let cover: Awaited<ReturnType<typeof prepareAttachmentFile>> | undefined;
      if (poster !== undefined)
        try {
          cover = await preparePoster(poster, c.dataDir);
        } catch (error) {
          if (error instanceof ToolError) rejected(error.toDomainError());
          throw error;
        }
      if (upload_id !== undefined) {
        // The upload stays until the record is written, so a retry of this
        // request (same Idempotency-Key) can still find it.
        const owner = uploadOwner(c.project_id, c.authorize() as WebSession);
        const sessions = uploadSessionsFor(c.dataDir);
        let receipt:
          | Awaited<ReturnType<typeof prepareAttachmentFile>>
          | undefined;
        try {
          const status = await sessions.status(owner, upload_id);
          if (!status.complete || status.sha256 === undefined)
            throw ToolError.validation("Upload is not complete yet", {
              received: status.received,
              size: status.size,
            });
          if (
            status.mime !== p.mime ||
            (sha256 !== undefined && sha256 !== status.sha256)
          )
            throw ToolError.validation(
              "The upload's type or sha256 differs from this request",
            );
          receipt = must(
            await prepareStreamedAttachment(
              status.sha256,
              status.size,
              async () => sessions.publish(owner, upload_id),
            ),
          );
        } catch (error) {
          // A keyed retry after the record was written (and the upload
          // removed) gets the recorded reply; anything else is refused.
          if (
            !(error instanceof ToolError) ||
            error.code !== "not_found" ||
            !context.idempotency
          ) {
            if (error instanceof ToolError) uploadError(error);
            throw error;
          }
          const missing = error.toDomainError();
          output = run(context, () => ({ ok: false, error: missing }));
        }
        if (receipt) {
          const stored = receipt;
          output = run(context, (s, a, ports) =>
            uploadAttachment(s, a, { ...p, card_id }, stored, ports, cover),
          );
          await sessions.remove(owner, upload_id).catch(() => undefined);
        }
      } else {
        let receipt: Awaited<ReturnType<typeof prepareAttachmentFile>>;
        try {
          receipt = await prepareAttachmentFile(
            file as string,
            c.dataDir,
            sha256,
            p.mime,
          );
        } catch (error) {
          if (error instanceof ToolError) rejected(error.toDomainError());
          throw error;
        }
        // Published content-addressed blobs remain on rejection: another upload may already share them.
        output = run(context, (s, a, ports) =>
          uploadAttachment(s, a, { ...p, card_id }, receipt, ports, cover),
        );
      }
    }
  } else if (group === "decisions") {
    const decision_id = parsed(id("decision"), key);
    if (operation === "source-unrelated") {
      const p = parsed(
        z
          .object({
            card_id: id("card"),
            source_decision_id: id("decision"),
            version: z.number().int().positive(),
          })
          .strict(),
        body,
      );
      output = run(context, (s, a, ports) =>
        confirmSourceMergeUnrelated(
          s,
          a,
          { ...p, decision_id },
          { ...ports, human_confirmation: "workbench" },
        ),
      );
    } else if (operation === "resolve") {
      const p = parsed(decision, body);
      output = run(context, (s, a, ports) => {
        const returning =
          ["request_changes", "hold"].includes(p.option) &&
          s.decisions.find((q) => q.id === decision_id)?.trigger ===
            "merge_confirmation";
        const scopeRequired =
          ["narrow_scope", "split_card"].includes(p.option) &&
          s.decisions.find((q) => q.id === decision_id)?.trigger ===
            "review_limit";
        // C-682: "其他" is the owner's own words; never substitute a default.
        const raw_quote =
          (p.option === "hold" && returning) ||
          scopeRequired ||
          isDecisionOther(p.option) ||
          p.other_reading
            ? p.raw_quote?.trim() || p.rationale?.trim() || ""
            : p.raw_quote?.trim() || returning
              ? (p.raw_quote ?? "")
              : `在 Needs You 选择了 ${p.option}`;
        if (p.via_suggestion)
          // The domain writes "按建议处理" into the record and falls back to
          // the suggestion's reason; a return keeps the (edited) reason.
          return recordDecision(
            s,
            a,
            {
              decision_id,
              option: p.option,
              via_suggestion: true,
              ...(p.suggestion_version !== undefined
                ? { suggestion_version: p.suggestion_version }
                : {}),
              ...(p.suggestion_progress_token !== undefined
                ? { suggestion_progress_token: p.suggestion_progress_token }
                : {}),
              ...(p.merge_override_reason !== undefined
                ? { merge_override_reason: p.merge_override_reason }
                : {}),
              raw_quote: p.raw_quote ?? "",
              rationale:
                p.rationale?.trim() || (returning ? (p.raw_quote ?? "") : ""),
              ...(p.attachments ? { attachments: p.attachments } : {}),
            },
            { ...ports, human_confirmation: "workbench" },
          );
        return recordDecision(
          s,
          a,
          {
            decision_id,
            option: p.option,
            ...(p.merge_override_reason !== undefined
              ? { merge_override_reason: p.merge_override_reason }
              : {}),
            ...(p.merge_override_follow_up !== undefined
              ? { merge_override_follow_up: p.merge_override_follow_up }
              : {}),
            ...(p.snooze_until !== undefined
              ? { snooze_until: p.snooze_until }
              : {}),
            ...(p.delegate_future ? { delegate_future: true } : {}),
            ...(p.attachments ? { attachments: p.attachments } : {}),
            ...(p.other_reading ? { other_reading: true } : {}),
            raw_quote,
            rationale: p.rationale?.trim() ? p.rationale : raw_quote,
          },
          { ...ports, human_confirmation: "workbench" },
        );
      });
    } else {
      const p = parsed(clarification, body);
      output = run(context, (s, a, ports) => {
        const q = s.decisions.find((q) => q.id === decision_id);
        if (!q) throw new HttpRejection(404, "not_found", "Decision not found");
        if (!q.card_id)
          throw new HttpRejection(
            400,
            "validation_failed",
            "A project-level decision has no card timeline for comments",
          );
        const target =
          p.action === "explain"
            ? s.assignments.find(
                (x) =>
                  x.scope === "standing" &&
                  x.standing_mode === "office" &&
                  x.role_id === "pm" &&
                  x.status === "active",
              )?.id
            : q.raised_by.startsWith("assignment:")
              ? q.raised_by.slice(11)
              : undefined;
        if (!target)
          throw new HttpRejection(
            400,
            "validation_failed",
            "No Assignment is available for this clarification",
          );
        return postComment(
          s,
          a,
          {
            card_id: q.card_id,
            body:
              p.body ??
              (p.action === "explain"
                ? "请 PM 解释各选项的后果。"
                : "请补充这项决策所需的信息。"),
            refs: [{ kind: "decision", id: q.id }],
            mentions: [`@${target}`],
          },
          ports,
        );
      });
    }
  } else {
    const human_action_id = parsed(id("human_action"), key);
    if (operation === "cancel") {
      const p = parsed(z.object({ reason: text }).strict(), body);
      output = run(context, (s, a, ports) =>
        cancelHumanAction(s, a, { ...p, human_action_id }, ports),
      );
    } else if (operation === "merge-blocking") {
      // C-760: the owner moves an action between holding the merge and
      // post-merge follow-up, in either direction.
      const p = parsed(
        z
          .object({
            blocks_merge: z.boolean(),
            prerequisite: z.enum(["credential", "external_account"]).optional(),
            reason: text,
            decision_id: id("decision").optional(),
          })
          .strict(),
        body,
      );
      output = run(context, (s, a, ports) =>
        setHumanActionMergeBlocking(
          s,
          a,
          {
            human_action_id,
            blocks_merge: p.blocks_merge,
            reason: p.reason,
            ...(p.prerequisite ? { prerequisite: p.prerequisite } : {}),
            ...(p.decision_id ? { decision_id: p.decision_id } : {}),
          },
          ports,
        ),
      );
    } else if (operation === "reassign") {
      // C-742: the owner can take an operator action back, never complete it.
      const p = parsed(
        z
          .object({ executor: z.enum(["owner", "operator"]), reason: text })
          .strict(),
        body,
      );
      output = run(context, (s, a, ports) =>
        reassignHumanAction(s, a, { ...p, human_action_id }, ports),
      );
    } else {
      const p = defined(parsed(action, body));
      const readUpgrade = () =>
        c.store.uow.read((tx) => {
          const stored = tx.human_actions.get(c.project_id, human_action_id);
          if (stored?.status !== "open" || stored.requested_by !== "system")
            return undefined;
          const target = workerHelperAction(
            loadCommandState(tx, c.project_id),
            stored,
          );
          if (!target) return undefined;
          const machine =
            target.machine_id &&
            tx.machines.get(c.project_id, target.machine_id);
          const binding = stored.helper_upgrade
            ? stored.helper_upgrade.binding
            : (machine && c.checks?.currentBinding(c.project_id, machine)) ||
              null;
          return { machine_id: target.machine_id, binding };
        });
      if (readUpgrade()) {
        if (c.req.headers.authorization !== undefined)
          throw new HttpRejection(403, "unauthorized", "仅限人类登录会话");
        const authorizeCheck = (tx: StoreTransactionContext) => {
          const session = c.authorize(),
            member = activeOwner(tx.members.list());
          if (
            !member ||
            !session ||
            typeof session !== "object" ||
            !("member_id" in session) ||
            session.member_id !== member.id
          )
            throw new HttpRejection(
              403,
              "unauthorized",
              "需要有效的人成员身份",
            );
          return member.id;
        };
        if (!c.checks)
          throw new HttpRejection(503, "unavailable", "检查服务不可用");
        const service = c.checks;
        output = await service.withHelperConfirmation(
          c.project_id,
          human_action_id,
          async () => {
            c.store.uow.run(authorizeCheck);
            const cached = replay();
            if (cached !== missing) return cached;
            const upgrade = readUpgrade();
            if (!upgrade)
              throw new HttpRejection(
                409,
                "illegal_transition",
                "升级待办已变化",
              );
            const checks = await service.verifyHelper(
              c.project_id,
              upgrade.machine_id,
              upgrade.binding,
              authorizeCheck,
            );
            return run(context, (s, a, ports) => {
              const registered = s.machines?.find(
                (m) => m.id === upgrade.machine_id,
              );
              const current = c.checks?.currentBinding(
                c.project_id,
                registered,
              );
              const changed = {
                status: "failed",
                failed_steps: ["无法确认当前机器绑定"],
              } as const;
              return recordHelperUpgradeChecks(
                s,
                a,
                {
                  ...p,
                  human_action_id,
                  ...upgrade,
                  checks:
                    current === upgrade.binding
                      ? checks
                      : { worker: changed, machine: changed },
                },
                ports,
              );
            });
          },
        );
      } else
        output = run(context, (s, a, ports) =>
          completeHumanAction(s, a, { ...p, human_action_id }, ports),
        );
    }
  }
  sendJson(c.res, 200, output);
  return true;
}
