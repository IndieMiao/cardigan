import { randomUUID } from "node:crypto";
import {
  type Actor,
  assignOrDefer,
  builtinCardTemplatesForFlow,
  CARD_WATCH_NOTE_MAX_LENGTH,
  CARD_WATCH_UNTIL,
  type CardId,
  type Clock,
  type CommandEffect,
  type CommandPorts,
  type CommandState,
  completeHumanAction,
  createCard,
  createWorkItem,
  decisionCategories,
  HUMAN_ACTION_OPERATOR_NAME,
  isPublishApprovalRequest,
  issueInstruction,
  latestCardTemplate,
  MAX_DECISION_ATTACHMENTS,
  PUBLISH_APPROVAL_FORMAT,
  parseId,
  postComment,
  projectFlowVersion,
  publishApprovalShape,
  RELEASE_NOTE_MAX_LENGTH,
  RELEASE_NOTE_VERSION,
  type RequestDecisionParams,
  type Result,
  recordDecision,
  releaseAssignment,
  replacePrimaryWorkItem,
  replaceVerificationWorkItem,
  reportBlocker,
  requestDecision,
  requestHumanAction,
  resolveDelegatedDecision,
  setMergeSolo,
  setMergeWindow,
  states,
  type ToolName,
  triageHumanAction,
  updateCard,
  updateWorkItem,
  validateWorkItemRequirements,
  validationFailed,
  watchCard,
  withdrawDecision,
  withdrawStoryProposal,
  writeReleaseNote,
} from "@cardigan/domain";
import { z } from "zod";
import { ToolError } from "../errors.js";
import type { MemoryToolOptions } from "../tools/memory.js";
import type { PublicationOptions } from "../tools/publish-artifact.js";
import {
  INTEGRATION_WITHOUT_PROBE,
  integrationProbeAvailable,
  type ProbeToolOptions,
} from "../tools/run-probe.js";
import { agentCard } from "../tools/shared.js";
import { defineTool, type ToolContext } from "../tools/types.js";
import {
  crossProjectLinkPort,
  executeCommand,
  executePreparedCommand,
  projectRepositories,
} from "./execute.js";
import { entryId, id, idempotency_key, plainSummary } from "./schemas.js";

const text = z.string().min(1);
/** C-890: one-click results; the domain enforces key format and uniqueness. */
const quickResultsDescription =
  "快捷结果按钮，最多 4 项，每项 key（小写字母、数字、- 或 _）、label（按钮文字，一行）、text（选中后原样记为结果）。只在结果只是确认、无需回传内容时添加（如“已重启”“已 /clear”）；需要回传数值、链接、核对说明的待办不要加。";
const quickResults = z
  .array(z.strictObject({ key: text, label: text, text }))
  .max(4);
const pausePlan = z
  .object({
    owner: id("assignment"),
    confirmers: z.array(id("assignment")).min(1),
    next_step: text,
    review_at: text.optional(),
  })
  .strict()
  .optional()
  .describe(
    "轮限暂停必填：本卡当前负责人、待确认人、下一步动作；复查时间默认 30 分钟后",
  );
const terminal = z
  .object({
    target: text,
    login: text,
    command: text,
    expected_output: text,
    on_failure: text,
  })
  .strict()
  .optional()
  .describe(
    "需要人在终端执行操作时填写；command 为原样复制的完整命令，不含凭据。",
  );
const subject = z.object({
  kind: z.enum(["git_head", "artifact_sha256", "doc_version"]),
  value: text,
});
const refs = z.array(
  z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("card"), id: id("card") }),
    z.object({ kind: z.literal("work_item"), id: id("work_item") }),
    z.object({ kind: z.literal("assignment"), id: id("assignment") }),
    z.object({ kind: z.literal("run"), id: id("run") }),
    z.object({ kind: z.literal("review"), id: id("review") }),
    z.object({ kind: z.literal("timeline_entry"), id: entryId }),
    z.object({ kind: z.literal("delivery"), id: id("delivery") }),
    z.object({ kind: z.literal("decision"), id: id("decision") }),
    z.object({ kind: z.literal("human_action"), id: id("human_action") }),
    z.object({ kind: z.literal("pr"), url: z.url() }),
  ]),
);
const viaAuthor = z
  .string()
  .refine(
    (s) =>
      s === "human" ||
      s === "system" ||
      (s.startsWith("assignment:") && parseId("assignment", s.slice(11)).ok),
    "Invalid author",
  );
/** C-192: optional suggestion on a decision handed to the human. */
const suggestion = z
  .object({ option: text, rationale: text, return_reason: text.optional() })
  .optional();
/** C-212: when a Needs You item may be shown; it exists (and holds merges) from the start. */
const cardReady = [
  z.object({ kind: z.literal("card_delivery"), card_id: id("card") }),
  z.object({ kind: z.literal("card_merged"), card_id: id("card") }),
] as const;
const readyWhen = (manual: boolean) =>
  (manual
    ? z.discriminatedUnion("kind", [
        ...cardReady,
        z.object({ kind: z.literal("manual") }),
      ])
    : z.discriminatedUnion("kind", [...cardReady])
  )
    .optional()
    .describe(
      manual
        ? "Defer until a card gets a new delivery, a card merges, or PM Ops releases it (manual). Use instead of writing 'do this later' in the text. Merge-holding items still show once their card submits completion."
        : "Human decisions only: defer until a card gets a new delivery or merges. Use instead of writing 'decide this later' in the text.",
    );
const requirements = z
  .object({
    os: text.optional(),
    arch: text.optional(),
    capabilities: z.array(text).optional(),
    tags: z.array(text).optional(),
  })
  .strict()
  .transform((input, ctx) => {
    const result = validateWorkItemRequirements(input);
    if (!result.ok) {
      ctx.addIssue({ code: "custom", message: result.error.message });
      return z.NEVER;
    }
    return result.value;
  });
const schemas = {
  set_merge_solo: { card_id: id("card"), solo: z.boolean(), reason: text },
  watch_card: {
    card_id: id("card").describe("Same-project card to watch"),
    until: z
      .enum(CARD_WATCH_UNTIL)
      .describe("Ring once when the card is done, merged or cancelled"),
    notify: z
      .enum(["self", "pm_ops"])
      .optional()
      .describe("Recipient: this Assignment (default) or the PM Ops inbox"),
    context_card_id: id("card")
      .optional()
      .describe(
        "Card where you are waiting; the bell is posted there. Defaults to your own card for a work-item PM",
      ),
    note: z
      .string()
      .max(CARD_WATCH_NOTE_MAX_LENGTH)
      .optional()
      .describe("Why you wait, shown in the bell"),
  },
  set_merge_window: { card_id: id("card"), open: z.boolean(), reason: text },
  issue_instruction: {
    card_id: id("card"),
    work_item_id: id("work_item"),
    body: text,
    decision_id: id("decision").optional(),
  },
  post_comment: {
    story_discussion: z
      .discriminatedUnion("action", [
        z
          .object({
            action: z.literal("ask"),
            questions: z
              .array(
                z
                  .object({ question: text, recommended: text, impact: text })
                  .strict(),
              )
              .min(1),
          })
          .strict(),
        z
          .object({
            action: z.literal("propose"),
            children: z
              .array(
                z
                  .object({
                    title: text,
                    template_id: text,
                    goal: text.describe("子卡目标摘要"),
                    acceptance_criteria: z
                      .array(text)
                      .min(1)
                      .describe("验收要点，至少一条"),
                    depends_on: z
                      .array(z.number().int().positive())
                      .optional()
                      .describe("依赖的方案内子卡序号（从 1 起）"),
                    depends_on_cards: z
                      .array(id("card"))
                      .optional()
                      .describe("依赖的已有卡片"),
                    wait_for_dependencies: z
                      .boolean()
                      .optional()
                      .describe(
                        "有前置时默认 true：前置全部完成后自动转 todo；false 保持 backlog 由 PM 排期",
                      ),
                    priority: z.number().int().min(0).max(4).optional(),
                    owner_role: text.describe("负责角色编号"),
                    state_and_save: z
                      .union([z.literal("无写入"), z.record(z.string(), text)])
                      .optional()
                      .describe("界面模板必填：状态与保存"),
                    repo: text.optional(),
                    base_branch: text.optional(),
                  })
                  .strict(),
              )
              .min(1)
              .optional()
              .describe(
                "带版本的拆解方案：每项一张子卡。修订即提交新版本，人只能确认最新版本；省略时为纯正文方案",
              ),
            append: z
              .boolean()
              .optional()
              .describe(
                "已有确认版本后必须为 true：只列要新开的子卡（可用 depends_on_cards 引用已开子卡），确认时只开这些；与已开子卡同名被拒。整套重拆被拒，要调整已开的子卡请直接改卡",
              ),
          })
          .strict(),
      ])
      .optional()
      .describe(
        "常驻 Office 在需求卡发问题清单（ask），或提交拆解方案（propose）。未答题不会按默认，方案里列为“待你回答”；人逐题回答或选“按推荐”之前不能确认开卡（get_card 的 story.unanswered_questions）。带 children 时生成可由人一键确认开卡的新版本，不代替确认。交方案前先看 get_card 的 story.proposals：已有带 confirmed 的版本时只能交追加方案（append=true）；未确认、不再需要的版本用 withdraw_story_proposal 撤回。",
      ),
    story_summary: z
      .boolean()
      .optional()
      .describe(
        "常驻 Office 在子卡全部结束后提交对照总结；超时转交后 PM Ops 也可代笔。由人标记需求卡完成",
      ),
    card_id: id("card"),
    body: text,
    work_item_id: id("work_item").optional(),
    mentions: z.array(text).optional(),
    review_plan: z
      .object({
        decision_id: id("decision"),
        step: z.enum(["propose", "confirm"]),
      })
      .strict()
      .optional()
      .describe(
        "暂停或换做法：负责人提交方案，待确认人 reply_to 当前方案并确认方向，不等于审核通过",
      ),
    review_alignment: z
      .object({
        work_item_id: id("work_item"),
        step: z.enum(["propose", "confirm", "dispute"]),
        invariants: z.array(text).min(1).max(10).optional(),
      })
      .strict()
      .optional()
      .describe(
        "对齐回合（连续第 3 次驳回后）：作者或审核员用 propose 提出 1–10 条不变量（invariants），对方 reply_to 该条后 confirm 同意或 dispute 写明分歧；同意后写入 card.invariants 并恢复审核，分歧交 PM 裁决",
      ),
    distillation: z
      .discriminatedUnion("step", [
        z
          .object({
            step: z.literal("draft"),
            number: z.number().int().positive(),
            kind: z.enum(["rule", "ui"]),
            scope: text.describe("适用范围"),
            rule: text.describe("规则本身"),
            positive_examples: z.array(text).min(1).describe("正例"),
            negative_examples: z.array(text).min(1).describe("反例"),
            source_cards: z.array(id("card")).describe("来源卡；本卡自动包含"),
            affected_pages: z
              .array(text)
              .describe("受影响的现有页面清单；没有时传空列表"),
            memory: z
              .array(
                z
                  .object({
                    key: text,
                    revision: z.number().int().positive(),
                  })
                  .strict(),
              )
              .min(1)
              .describe(
                "草稿依据的项目记忆提议（propose_memory_change 返回的 key 和版本号），须是需所有者确认的条目",
              ),
            doc: z
              .object({
                path: text,
                change: text,
                commit: z.string().optional(),
              })
              .strict()
              .optional()
              .describe(
                "设计文档改动（ui 必填）：路径、改动或改动说明、已有的提交",
              ),
            images: z
              .array(text)
              .optional()
              .describe("效果图附件编号（ui 至少一张），本卡或子卡上的图片"),
          })
          .strict(),
        z
          .object({
            step: z.literal("design_check"),
            number: z.number().int().positive(),
            review_id: id("review").describe(
              "设计总监对当前草稿的通过审核（本卡或子卡上）",
            ),
          })
          .strict(),
      ])
      .optional()
      .describe(
        "C-958 提炼成规范，仅 PM Office：draft 提交草稿（规则类直接交所有者确认，界面类先等设计总监核对）；design_check 登记设计总监的通过审核。所有者确认前都不生效",
      ),
    host_report_for: id("human_action")
      .optional()
      .describe(
        "Attest to your own completed host work on this card for PM verification. Does not close the action; omit for progress, dispatch or second-hand reports.",
      ),
    host_result_for: id("human_action")
      .optional()
      .describe(
        "Host Ops only: record the final result and complete this assigned internal host diagnostic. Omit on progress comments.",
      ),
    reply_to: entryId.optional(),
    refs: refs.optional(),
    supersedes: entryId.optional(),
  },
  report_blocker: {
    work_item_id: id("work_item"),
    reason: text,
    needs: z.enum(["role", "human"]),
    resume_when: z
      .object({
        kind: z.enum([
          "precheck_finished",
          "merge_check_finished",
          "github_run_completed",
          "card_merged",
          "deployment_ready",
          "baseline_updated",
          "decision_resolved",
          "resource_available",
        ]),
        target_id: z.string().min(1).max(100),
      })
      .optional()
      .describe(
        "Automatically resume when the same-project target settles. Use an attempt ID, bound GitHub run ID, card ID, full deployed SHA, decision ID, the registered baseline SHA for baseline_updated, or a resource key this work item requires for resource_available (the next Run claims it). Delivered or accepted producers record a wait for the baseline, a prerequisite card's merge (card_merged) or a resource without changing state; without a condition it goes to PM. Each new author precheck can resume its own wait. Repeated failures of the same HEAD, exhausted candidate-conflict recovery and other repeated blockers go to PM.",
      ),
  },
  request_decision: {
    human_required_reason: text
      .optional()
      .describe(
        "With decider=human: note why the human should decide, shown to the human. On its own it does not override category delegation: a delegated category still goes to PM Ops (the response includes routed_to and routing_reason and the timeline says 已按常驻授权转给 PM). PM declares an owner-only question with owner_required.",
      ),
    owner_required: z
      .object({ reason: text, basis: text })
      .strict()
      .optional()
      .describe(
        "PM Office/Ops only, with decider=human: the owner must decide personally. reason = why; basis = the project rule, acceptance criterion or quoted owner words requiring it. Skips category delegation and goes straight to the owner; audited and counted in project_snapshot.owner_required_decisions. Only for rules or acceptance that require the owner's own confirmation (e.g. the owner checking artwork, publishing); ordinary feature details stay with delegation.",
      ),
    ready_when: readyWhen(false),
    card_id: id("card")
      .optional()
      .describe(
        "Omit (and leave affected_cards empty) for a project-wide question. A spending/account/credential/data_deletion/publish question requires human merge confirmation. Permission, scope changes and general human_required_reason do not add a mandatory human merge gate.",
      ),
    kind: z.enum(["choose", "approve"]),
    category: z.enum(decisionCategories),
    question: text.describe(
      "The decision title: open with one plain sentence 请你确认：…… saying what to confirm. No card, delivery, commit or other internal IDs and no API names here; put referenced IDs in context.",
    ),
    context: text,
    options: z
      .array(z.object({ key: text, description: text, impact: text }))
      .min(1),
    recommended: text,
    suggestion: suggestion.describe(
      "Suggested answer shown to the human with a one-click button; option must equal recommended. Required by PM rules when handing a matter to the human.",
    ),
    plain_summary: plainSummary
      .optional()
      .describe(
        "Required when decider=human: the plain summary the human reads first (what changed, impact, risk).",
      ),
    affected_cards: z.array(id("card")),
    affected_work_items: z.array(id("work_item")),
    blocking: z.boolean(),
    decider: z.union([z.literal("human"), z.string().regex(/^role:.+/u)]),
    target: z
      .union([z.object({ delivery_id: id("delivery") }), z.object({ subject })])
      .optional(),
    attachment_ids: z
      .array(text)
      .max(MAX_DECISION_ATTACHMENTS)
      .optional()
      .describe(
        "Existing attachments on this card or affected_cards to show with the question, in display order. When the owner must look at a screenshot or video to decide, attach it here (upload_attachment it to the card first if needed); naming an attachment ID or file name only in context is not enough.",
      ),
    revises: id("decision")
      .optional()
      .describe(
        "Update your own still-open decision in place instead of raising a new one (same ID), e.g. after the owner answered another decision on the same card and this one is marked 可能过时. Send the full new question, context, options, recommended, plain_summary and attachment_ids (and suggestion again if any; the old suggestion is dropped). card_id, kind and category must match the original; decider, blocking, affected_cards, affected_work_items are kept as raised and the values sent are ignored; do not send target, ready_when, owner_required, human_required_reason or merge_related. System and publish decisions cannot be revised.",
      ),
  },
  withdraw_decision: {
    decision_id: id("decision").describe(
      "Still-open decision raised by an Agent or the human in this project",
    ),
    reason: text.describe(
      "Why it no longer needs an answer; shown on the timeline",
    ),
    superseded_by: id("decision")
      .optional()
      .describe(
        "Another decision on the same card that replaces it; omit to withdraw",
      ),
  },
  withdraw_story_proposal: {
    card_id: id("card").describe("The story card"),
    version: z
      .number()
      .int()
      .positive()
      .describe("Unconfirmed proposal version to withdraw"),
    reason: text.describe(
      "Why it is withdrawn; shown on the timeline as 第 N 版已撤回：原因",
    ),
  },
  resolve_delegated_decision: {
    pause_plan: pausePlan,
    source_unrelated: z
      .object({ decision_id: id("decision"), rationale: text })
      .strict()
      .optional()
      .describe(
        "仅建议来源拍板与本卡合并无关：与 escalate=true、option=merge 单独提交；不批准合并，只有人能在 Needs You 确认。",
      ),
    decision_evidence: z
      .array(
        z
          .object({
            decision_id: id("decision"),
            option: text,
            completion_id: id("delivery"),
            delivery_id: id("delivery"),
            target_sha: z.string().regex(/^[0-9a-f]{40}$/i),
            evidence: text,
          })
          .strict(),
      )
      .optional()
      .describe(
        "确认人已拍板的范围或权限合并时必填：每条拍板与每项当前产出交付逐项对应，含当前完成申请和完整提交号；不一致或超出授权须交人",
      ),
    snooze_until: text
      .optional()
      .describe(
        "With merge hold only: future ISO timestamp with timezone. Omit to use the project default; rationale is the required hold reason.",
      ),
    decision_id: id("decision"),
    role_rule_basis: z
      .object({
        completion_id: id("delivery"),
        inventories: z.array(
          z
            .object({
              delivery_id: id("delivery"),
              base_sha: text,
              sha: text,
              tree_sha: text,
            })
            .strict(),
        ),
        mappings: z.array(
          z
            .object({
              delivery_id: id("delivery"),
              edit_id: text,
              category: z.literal("body"),
              decision_id: id("decision"),
              quote: text,
              explanation: text,
            })
            .strict(),
        ),
      })
      .strict()
      .optional()
      .describe(
        "With merge only: cover every host inventory body edit with an audited human decision; bind the current completion, full SHAs, tree and base. Unknown or permission/review changes remain human-only.",
      ),
    option: text,
    rationale: text,
    escalate: z.boolean().optional(),
    suggestion: suggestion.describe(
      "With escalate only: on an open human-held decision, refreshes only the suggestion and evidence baseline (omit attachments/plain_summary/notice/snooze_until); otherwise hands off to the human. Your suggested option (merge or request_changes for merge confirmations) and a one-line reason, shown to the human with a one-click button; with request_changes also return_reason, prefilled for the human. Required by PM rules when escalating.",
    ),
    plain_summary: plainSummary
      .optional()
      .describe(
        "With escalate only: required when the decision has no plain summary yet; otherwise rewrites it (the rewrite is audited).",
      ),
    notice: text.optional(),
    attachment_ids: z
      .array(text)
      .max(MAX_DECISION_ATTACHMENTS)
      .optional()
      .describe(
        "With escalate only: existing attachments on the decision's cards to show the human, in display order",
      ),
    owner_record: z
      .strictObject({
        timeline_entry_id: entryId,
        attachment_id: text.optional(),
      })
      .optional()
      .describe(
        "所有者已在卡上明确答复这条 PM 拍板时，你在原有授权内作决定，并引用原话作依据（C-n#N），不必再请所有者重选；正式答复和理由仍是你的。原话须为所有者本人在本拍板所在卡片上的评论（拍板不涉及其它卡）：在拍板提出之后、只对应本拍板（引用本拍板或回复拍板请求，所回复的内容也不涉及其它拍板），整条只写一句明确选择（如“Q-1 选 X”），未撤回或改写、之后无新答复、交付未变。attachment_id 只认所有者上传在这条评论上的附件。服务端原样抄录原话作为依据，不算所有者亲自确认；不增加授权，不与 escalate、合并或其它依据同用。不满足时按现有途径处理。",
      ),
  },
  complete_host_action: {
    human_action_id: id("human_action"),
    text: text
      .optional()
      .describe("Execution result; omit when choosing option."),
    option: text
      .optional()
      .describe(
        "A quick_results key of this action; its text becomes the result. Do not pass text with it.",
      ),
  },
  triage_human_action: {
    human_action_id: id("human_action"),
    disposition: z
      .enum(["done", "host", "human", "release"])
      .describe(
        "release: show an action already triaged human/host whose ready_when is not met yet (PM manual release); only rationale is needed.",
      ),
    legacy_host_result: z
      .strictObject({ entry: entryId, result_quote: text, verification: text })
      .optional()
      .describe(
        "For pre-protocol reports by the executor assigned at posting time: cite their original comment linked to the action or replying directly to its request or formal handoff. Quote the actual final outcome verbatim and explain how you independently checked it; progress or a second-hand report is not a result.",
      ),
    ordinary_host_basis: z
      .strictObject({ request: entryId, explanation: text })
      .optional()
      .describe(
        "For an unclassified host action only: cite its original request (C-n#N) and explain why it is not human-only. Omit if uncertain; never infer safety from a result report.",
      ),
    rationale: text.describe(
      "For host → done, cite the executor’s same-card result comment (C-n#N) linked to the action.",
    ),
    title: text.max(80).optional(),
    todo: text
      .max(80)
      .optional()
      .describe(
        "One plain line saying what the reader has to do; shown under the title, everything else is folded.",
      ),
    host_assignment_id: id("assignment")
      .optional()
      .describe(
        "Required with host/external: exact active external PM Office Assignment; rewriting explicitly transfers responsibility.",
      ),
    host_diagnostic: z
      .literal(true)
      .optional()
      .describe(
        "Internal read-only diagnostic: bind a result author (host_ops or fallback PM Ops). May reassign eligible legacy or deferred actions. Omit for ordinary host work.",
      ),
    host_operator: z
      .enum(["external", "host_ops"])
      .optional()
      .describe(
        "With host only: external = an operator outside host_ops (e.g. the external PM Office) performs it and host_ops is not woken; omitted = host_ops.",
      ),
    ready_when: readyWhen(true),
    blocks_merge: z
      .boolean()
      .optional()
      .describe(
        "With human/host handoff only: false explicitly reclassifies an old hold as post-merge follow-up; true requires a credential or external-account prerequisite. Omit to preserve the existing hold.",
      ),
    prerequisite: z.enum(["credential", "external_account"]).optional(),
    basis_decision_id: id("decision")
      .optional()
      .describe(
        "With blocks_merge=false on a credential or account hold: the decision on this card the human already resolved (e.g. chose to stop holding the merge); its answer is recorded as the basis. Without it only the human can lift such a hold.",
      ),
    summary: text.optional(),
    why_human: text.optional(),
    expected_outcome: text.optional(),
    instructions: text.optional(),
    terminal,
    expected_return: text.optional(),
    quick_results: quickResults
      .optional()
      .describe(
        `With host/human only. ${quickResultsDescription}省略保持原样，传 [] 清空。`,
      ),
  },
  record_decision: {
    pause_plan: pausePlan,
    snooze_until: text
      .optional()
      .describe(
        "With merge hold only: future ISO timestamp with timezone. Omit to use the project default; rationale is the required hold reason.",
      ),
    decision_id: id("decision"),
    option: text,
    rationale: text,
    raw_quote: text,
    via_chain: z.array(viaAuthor).optional(),
    batch: text.optional(),
    source_entry: entryId
      .optional()
      .describe(
        "PM Office recording a person's answer: the timeline comment (on this decision's card, after it was raised, citing or replying to it, one explicit choice) the answer comes from. Required when the decider is a person; the answer is recorded as that person's and raw_quote is copied from the comment. With other_reading: the owner's later comment a revision rests on.",
      ),
    other_reading: z
      .literal(true)
      .optional()
      .describe(
        "所有者在完成验收拍板选了“其他”时，按原话落实：decision_id 填那条已结的拍板，option 填归类的预设选项（要求修改或重做选 reject，原话即返工说明；指明方案或明确通过选对应选项），rationale 写怎么理解原话；raw_quote 由系统按所有者原话记录。系统立即执行该选项并在时间线写“按你在 Q-n 的原话归为……”。所有者说归错了时，再调用一次并用 source_entry 引用所有者的评论改判。",
      ),
  },
  request_human_action: {
    category: z
      .enum(decisionCategories)
      .optional()
      .describe(
        "标记待办本身涉及的事项；花钱、凭据和账号、删除数据、对外发布只能由人结项。",
      ),
    ready_when: readyWhen(true),
    card_id: id("card"),
    terminal,
    instructions: text,
    why_human: text,
    expected_return: text,
    blocked_work_items: z.array(id("work_item")),
    prerequisite: z
      .enum(["credential", "external_account"])
      .optional()
      .describe("阻塞合并时必填：凭据或外部账号前置操作"),
    blocks_merge: z
      .boolean()
      .optional()
      .describe(
        "Only credential or external-account prerequisites may block merge; prerequisite is required with true. Field verification is post-merge follow-up by default.",
      ),
    due: text.optional(),
    executor: z
      .enum(["owner", "operator"])
      .optional()
      .describe(
        "执行人：owner 为所有者本人，operator 为主机操作员张良（主机、凭据文件、OSS 上传、送签批准、云助手）。不填时标题以“张良：”开头或 why_human 写明这类操作即为 operator；operator 待办不推给所有者，只能由张良结项。",
      ),
    quick_results: quickResults.optional().describe(quickResultsDescription),
  },
  create_card: {
    parent_card_id: id("card").optional(),
    state_and_save: z
      .union([
        z.literal("无写入"),
        z.strictObject({
          save_timing: text.describe("保存时机（即时或按组）"),
          leave_behavior: text.describe("离页行为"),
          failure_feedback: text.describe("失败提示"),
          consistency: text.describe("读写一致性做法"),
        }),
      ])
      .optional()
      .describe(
        "状态与保存：模板标有 requires_state_and_save 时必填；纯展示只填“无写入”",
      ),
    work_item_requirements: z
      .record(text, requirements)
      .optional()
      .describe(
        "Additional machine requirements by template work-item key; template defaults and role requirements are retained.",
      ),
    is_ui_framework: z
      .boolean()
      .optional()
      .describe("界面框架卡；有后续依赖时提醒常驻 PM"),
    depends_on_cards: z
      .array(id("card"))
      .optional()
      .describe("同项目前置卡；传 [] 清空"),
    wait_for_dependencies: z
      .boolean()
      .optional()
      .describe(
        "仅明确等待且仍 backlog 的卡在前置完成后自动转 todo；来源为拍板且前置未完成时默认 true",
      ),
    early_start: z
      .boolean()
      .optional()
      .describe("设置或清除提前开工，须有排期权限并填写理由"),
    dependency_reason: text.optional(),
    title: text,
    goal: text,
    acceptance_criteria: z.array(text).default([]),
    source: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("quote"), text }),
      z.object({ kind: z.literal("decision"), decision_id: id("decision") }),
    ]),
    repo: text
      .describe(
        "Defaults to the current project's registered repository when omitted.",
      )
      .optional(),
    base_branch: text
      .describe(
        "Defaults to the current project's default base branch when omitted.",
      )
      .optional(),
    out_of_scope: z.array(text).optional(),
    related_cards: z.array(id("card")).optional(),
    continues: id("card")
      .optional()
      .describe(
        "实验卡专用：本卡接续的上一版实验（须已结束），上一版自动标为被本卡取代并在完成栏收起",
      ),
    adopt_experiment: z
      .object({
        card_id: id("card"),
        mode: z.enum(["redo", "promote"]),
      })
      .strict()
      .optional()
      .describe(
        "采纳已完成的实验卡：redo 从主线重做；promote 直接转正，新卡须是会合并的卡、与实验同仓库，产出项分支从实验固定提交开始，作者变基到最新基线后照常预检、审核和合并检查。两种都会双向关联并把实验卡标为已采纳",
      ),
    priority: z
      .enum([
        "none",
        "low",
        "medium",
        "high",
        "urgent",
        "无",
        "低",
        "中",
        "高",
        "紧急",
      ])
      .optional(),
    deadline: text.optional(),
    template: text.optional(),
    template_id: text.optional(),
  },
  update_card: {
    continues: id("card")
      .optional()
      .describe(
        "实验卡补登记接续的上一版实验（须已结束）；上一版标为被本卡取代。只能设一次，不能与其它字段混用",
      ),
    is_ui_framework: z
      .boolean()
      .optional()
      .describe("界面框架卡；有后续依赖时提醒常驻 PM"),
    depends_on_cards: z
      .array(id("card"))
      .optional()
      .describe("同项目前置卡；传 [] 清空"),
    wait_for_dependencies: z
      .boolean()
      .optional()
      .describe("仅明确等待且仍 backlog 的卡在前置完成后自动转 todo"),
    early_start: z
      .boolean()
      .optional()
      .describe("设置或清除提前开工，须有排期权限并填写理由"),
    dependency_reason: text.optional(),
    card_id: id("card"),
    repo: text
      .optional()
      .describe(
        "补登记仓库；省略时沿用卡上的，再缺省为项目唯一登记的仓库。已有 worktree 后不能改",
      ),
    base_branch: text
      .optional()
      .describe("基线分支；省略时沿用卡上的或登记仓库的默认基线"),
    start_point: text
      .nullable()
      .optional()
      .describe(
        "不合并卡（merge_policy=none）产出项的起点：完整提交 SHA 或分支名，检出为 detached worktree；传 null 清除。已有 worktree 后不能改",
      ),
    cross_project_links: z
      .object({
        add: z.array(z.string().min(1).max(64)).max(20).optional(),
        remove: z.array(z.string().min(1).max(64)).max(20).optional(),
      })
      .strict()
      .optional()
      .describe(
        "常驻 PM Office/Ops：新增或移除跨项目关联，填同组其它项目的完整卡号（如 FNKA-C-5）。只通知、不挡调度；对方合并、阻塞、取消、完成或被取代时写进本卡时间线并通知 PM Ops。不能与其它字段混用",
      ),
    keep_run_dirs: z
      .object({ reason: text })
      .strict()
      .nullable()
      .optional()
      .describe(
        "PM 点名保护：保留本卡已释放指派的运行目录，不自动回收（已完成的卡也可设）；传 null 解除。不能与其它字段混用",
      ),
    close_request: z
      .object({ reason: text })
      .strict()
      .nullable()
      .optional()
      .describe(
        "请所有者结卡：人标记完成模板的非需求卡做完后，写明理由，进所有者 Needs You 的“待你标记完成”；只在卡现在就能标记完成时可用，不代为完成；传 null 撤回。不能与其它字段混用",
      ),
    hold: z
      .object({ reason: text, resume_condition: text })
      .strict()
      .nullable()
      .optional()
      .describe(
        "常驻 PM 设置暂停原因和恢复条件；传 null 解除。不能与其它字段混用",
      ),
    design_outcome: z
      .object({
        followups: z
          .array(
            z.discriminatedUnion("kind", [
              z
                .object({
                  kind: z.literal("implementation_card"),
                  card_id: id("card"),
                })
                .strict(),
              z
                .object({
                  kind: z.literal("memory"),
                  ref: text.describe("项目记忆条目 key"),
                })
                .strict(),
              z
                .object({
                  kind: z.literal("doc"),
                  ref: text.describe(
                    "设计文档位置，例如 locked-components.md LOCK-03",
                  ),
                })
                .strict(),
              z.object({ kind: z.literal("none"), reason: text }).strict(),
            ]),
          )
          .min(1)
          .optional()
          .describe(
            "后续去向，整组替换，至少一项：实现卡编号、项目记忆条目、设计文档、“不做”加理由；没写时设计卡不能完成",
          ),
        options: z
          .array(
            z
              .object({
                key: text.describe("方案编号，如 A、B"),
                description: text,
                requires_implementation: z
                  .boolean()
                  .describe("选这个方案是否需要改代码"),
              })
              .strict(),
          )
          .min(1)
          .nullable()
          .optional()
          .describe(
            "完成验收里给所有者选的方案，整组替换，第一个为建议项；系统另加“维持现状”和“需要修改”。传 null 清除",
          ),
      })
      .strict()
      .optional()
      .describe(
        "设计卡（design 模板或设计角色产出的 artifact 卡）的后续去向和验收方案选项。不能与其它字段混用",
      ),
    title: text.optional(),
    goal: text.optional(),
    acceptance_criteria: z.array(text).min(1).optional(),
    priority: z
      .enum([
        "none",
        "low",
        "medium",
        "high",
        "urgent",
        "无",
        "低",
        "中",
        "高",
        "紧急",
      ])
      .optional(),
    deadline: text
      .nullable()
      .optional()
      .describe("卡片截止日期；传 null 清除，省略不改"),
    status: z.enum(states.card).optional(),
    risk_tags: z
      .array(z.enum(["security", "permission", "numeric_rule"]))
      .optional()
      .describe(
        "代码风险标签，仅 PM 或人可写；传 [] 清空。非人验收卡须配套必需的独立复核验证项",
      ),
    merge_classification: z
      .object({
        checked_versions: z.array(
          z
            .object({
              work_item_id: id("work_item"),
              delivery_id: id("delivery"),
              subject: text,
            })
            .strict(),
        ),
        read_through_seq: z.number().int().nonnegative(),
        risk_tags: z.array(z.enum(["security", "permission", "numeric_rule"])),
        risk_reviewed: z.boolean(),
        is_ui: z.boolean(),
        numeric_rules_approved: z.boolean(),
        numeric_decision_ids: z.array(id("decision")),
        not_external_release: z.boolean(),
        no_role_changes: z.boolean(),
        timeline_reviewed: z.boolean(),
      })
      .strict()
      .optional()
      .describe(
        "合并前分类确认：常驻 PM 或人填写全部结论、当前产出交付编号/SHA、已读时间线序号；独立更新，交付变化后失效，仅供影子记录",
      ),
    pre_merge_check: z
      .object({
        label: text.describe("核对项名称，例如“独立安全审核”“截图核对”"),
        status: z.enum(["pending", "passed", "failed"]),
        note: z.string().optional(),
      })
      .strict()
      .optional()
      .describe(
        "C-160 合并前核对项：新增或更新一项，不能与其他字段混用。PM Ops 只能设为 pending；passed/failed 只有 PM Office 能设。固定名称“独立复核”只允许手工设为 pending，其结论由独立复核员提交审核生成。结论只对当前交付版本有效，新版本交付后需重新核对",
      ),
  },
  create_work_item: {
    requirements: requirements.optional(),
    card_id: id("card"),
    title: text,
    kind: z.enum(["produce", "verify"]),
    role_id: text,
    required: z.boolean(),
    completion_criteria: z.array(text),
    depends_on: z.array(id("work_item")).optional(),
    target_work_item_id: id("work_item").optional(),
    max_review_rounds: z.number().int().positive().optional(),
  },
  update_work_item: {
    requirements: requirements
      .optional()
      .describe(
        "Replace item requirements; {} clears custom requirements while retaining template defaults and role constraints. Does not move an existing Assignment.",
      ),
    manual_assign: z.boolean().optional(),
    work_item_id: id("work_item"),
    title: text.optional(),
    completion_criteria: z.array(text).optional(),
    required: z.boolean().optional(),
    status: z
      .enum([...states.produce, ...states.verify])
      .optional()
      .describe(
        "Only to resume a blocked item or, PM Ops only, cancelled: retire an item with no current delivery, no unfinished or queued Run and no open decision; not the template primary producer, a required template item or a passed verifier. Make a required item optional first. Needs reason; releases its Assignment; cannot be combined with other fields. Cancelled items no longer count in the merge gates.",
      ),
    reason: text
      .optional()
      .describe("With status=cancelled: why the item is no longer needed."),
    replaced_by_work_item_id: id("work_item")
      .optional()
      .describe(
        "With status=cancelled: the same-card, same-kind item that supersedes it; dependencies on the cancelled item move to it.",
      ),
    max_review_rounds: z.number().int().positive().optional(),
    start_point: text
      .nullable()
      .optional()
      .describe(
        "不合并卡上本产出项的起点（完整提交 SHA 或分支名），优先于卡上的起点；传 null 清除。已有 worktree 后不能改",
      ),
    depends_on: z
      .array(id("work_item"))
      .optional()
      .describe(
        "PM Ops only: replace this item's same-card dependencies; [] clears. Refused when dependencies and verification targets would wait on each other in a cycle.",
      ),
    review_limit_decision: z
      .object({
        pause_plan: pausePlan,
        decision_id: id("decision"),
        option: z.enum([
          "raise_limit",
          "pause",
          "escalate",
          "narrow_scope",
          "change_approach",
          "split_card",
        ]),
        rationale: text,
      })
      .describe(
        "PM Ops only: resolve a delegated review limit with a reason; choose a listed option, or escalate to the human. For narrow_scope specify the excluded scope; for split_card first create the follow-up with this decision as source.",
      )
      .optional(),
  },
  replace_verification_work_item: {
    work_item_id: id("work_item"),
    card_id: id("card"),
    template_key: text,
    reason: text,
    replacement_work_item_id: id("work_item")
      .describe(
        "Independent review only: an existing required independent review on the same card and target that takes over instead of a new item; it keeps its Assignment and reviews.",
      )
      .optional(),
  },
  replace_primary_work_item: {
    work_item_id: id("work_item").describe(
      "The card's current template primary producer that gives up its slot.",
    ),
    replacement_work_item_id: id("work_item").describe(
      "An existing open producer on the same card that takes the slot over.",
    ),
    card_id: id("card"),
    template_key: text.describe("The card template's primary work item key."),
    reason: text,
  },
  assign: {
    employee_id: text
      .describe("Employee ID (E-n) or active name; omitted selects by role.")
      .optional(),
    work_item_id: id("work_item"),
    role_id: text,
    role_version: z.number().int().positive().optional(),
    machine_id: text.optional(),
    recovery_source: z.enum(["main", "backup"]).optional(),
    confirm_same_machine: z
      .boolean()
      .describe(
        "Explicitly reuse the specified original machine after confirmed exit and release; requires recovery_source.",
      )
      .optional(),
    os: text.optional(),
    arch: text.optional(),
    required_tags: z.array(text).optional(),
  },
  release_assignment: {
    assignment_id: id("assignment"),
    cancel_queued_run_id: id("run").optional(),
  },
  write_release_note: {
    version: z
      .string()
      .max(80)
      .regex(RELEASE_NOTE_VERSION)
      .describe(
        "Published version: publish_artifact's version, or an external release's recorded version",
      ),
    body: z
      .string()
      .describe(
        `User-facing release notes for this version, plain text, at most ${RELEASE_NOTE_MAX_LENGTH} characters`,
      ),
    decision_id: id("decision")
      .optional()
      .describe(
        "Publish decision of this version (or an external release's approving decision); inferred from its publication when omitted",
      ),
    base_revision: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe(
        "Revision you edited (0 for a new note); rejected if the note changed since",
      ),
  },
};

function assignPending(...args: Parameters<typeof assignOrDefer>) {
  const result = assignOrDefer(...args);
  if (!result.ok) return result;
  return {
    ok: true as const,
    value: {
      ...result.value,
      data:
        "deferred" in result.value.data
          ? result.value.data
          : {
              ...result.value.data,
              token_status: result.value.token_requests.length
                ? "pending_host_issuance"
                : "host_managed",
            },
    },
  };
}

function cardReply(result: ReturnType<typeof createCard>) {
  if (!result.ok) return result;
  return {
    ok: true as const,
    value: { ...result.value, data: agentCard(result.value.data) },
  };
}

/**
 * C-754: tell the host operator once per open item why a publish approval was
 * not raised. Best effort: the caller still gets the refusal and its reasons.
 * True when an open item for these reasons exists afterwards.
 */
function notifyPublishPrecheck(
  context: ToolContext,
  card: CardId,
  failures: readonly string[],
  clock: Clock | undefined,
) {
  const project = context.identity.actor.project_id;
  const instructions = `${project} 的测试包外发主机预检未通过，外发拍板没有发起：${numbered(failures)}。修好后用 publish-precheck 命令核对全部 ok，再告知 PM 重新发起外发拍板。`;
  try {
    const open = context.store.uow.read((tx) =>
      tx.human_actions
        .list(project)
        .some(
          (h) =>
            h.card_id === card &&
            h.status === "open" &&
            h.executor === "operator" &&
            h.instructions === instructions,
        ),
    );
    if (open) return true;
    executeCommand(
      context,
      "request_human_action",
      `c754-publish-precheck:${card}:${randomUUID()}`,
      {
        card_id: card,
        executor: "operator",
        instructions,
        why_human: "主机发布配置和凭据文件只能由主机操作员修改",
        expected_return: "publish-precheck 全部 ok，或说明无法修复的原因",
        blocked_work_items: [],
      },
      requestHumanAction,
      clock,
    );
    return true;
  } catch {
    // The refusal already carries the reasons to the caller.
    return false;
  }
}
const numbered = (items: readonly string[]) =>
  items.map((f, i) => `${i + 1}) ${f}`).join("；");

/** C-754: a publish approval reaches no one before this host could honour it. */
async function precheckPublishApproval(
  publication: PublicationOptions,
  context: ToolContext,
  state: CommandState,
  p: RequestDecisionParams,
  clock: Clock | undefined,
) {
  const precheck = publication.precheckPublication;
  if (!precheck || !isPublishApprovalRequest(p) || !p.card_id) return;
  const shape = publishApprovalShape(p, (id) =>
    state.attachments.find((a) => a.id === id && !a.streamed_artifact?.expired),
  );
  // A malformed request is refused by the command itself, naming what is missing.
  if (!shape.ok) return;
  let failures: readonly string[];
  try {
    failures = await precheck(state.project_id, shape.attachment, shape.url);
  } catch {
    failures = ["主机预检无法完成"];
  }
  if (failures.length === 0) return;
  const notified = notifyPublishPrecheck(context, p.card_id, failures, clock);
  throw new ToolError(
    "validation_failed",
    `外发拍板没有发起：主机发布预检未通过（${numbered(failures)}）。${notified ? `已交${HUMAN_ACTION_OPERATOR_NAME}处理` : `请用 request_human_action（executor=operator）把原因交给${HUMAN_ACTION_OPERATOR_NAME}`}；修好后重新发起。`,
  );
}

export function managementTools(
  clock?: Clock,
  publication: PublicationOptions & MemoryToolOptions & ProbeToolOptions = {},
) {
  function wire<P, T>(
    name: keyof typeof schemas & ToolName,
    description: string,
    reduce: (
      s: CommandState,
      a: Actor,
      p: P,
      ports: CommandPorts,
    ) => Result<CommandEffect<T>>,
  ) {
    return defineTool({
      name,
      description,
      input: z.object({ ...schemas[name], idempotency_key }),
      handler: ({ idempotency_key, ...params }, context) =>
        executeCommand(
          context,
          name,
          idempotency_key,
          params as P,
          reduce,
          clock,
        ),
    });
  }
  return [
    wire(
      "release_assignment",
      "Release a work-item Assignment as PM Ops. To cancel a never-dispatched, unreserved queue (including a confirmed clean preparation retry) without a session and reselect its machine, supply cancel_queued_run_id; then assign the same work item without machine_id. Other unfinished Runs must first be stopped with cardigan assignment stop <A-n>. Standing Assignments can only be released by the human.",
      releaseAssignment,
    ),
    defineTool({
      name: "post_comment",
      description:
        "Post a comment and references. 系统只按点名通知：需要别人行动、决定或回复的内容必须点名具体对象，在 `mentions` 填 Assignment 编号（A-n）或员工名，或在正文写 @A-n、@员工名；不点名的评论只是记录，不保证有人看到。被阻塞用 report_blocker，需要人操作用 request_human_action。写在代码块（含行内代码）或引用块（以 > 开头的行）里的 @ 不生效。",
      input: z.object({ ...schemas.post_comment, idempotency_key }),
      handler: ({ idempotency_key, ...params }, context) =>
        executeCommand(
          context,
          "post_comment",
          idempotency_key,
          params,
          (s, a, p, ports) =>
            postComment(
              s,
              a,
              p as Parameters<typeof postComment>[2],
              p.story_discussion?.action === "propose" &&
                p.story_discussion.children
                ? {
                    ...ports,
                    project_repositories: projectRepositories(
                      context.store,
                      a.project_id,
                    ),
                  }
                : p.distillation?.step === "draft" &&
                    publication.memory?.distillationFacts
                  ? {
                      ...ports,
                      memory_revisions: (refs) =>
                        publication.memory?.distillationFacts?.(
                          a.project_id,
                          refs,
                        ) ?? [],
                    }
                  : ports,
            ),
          clock,
        ),
    }),
    wire(
      "issue_instruction",
      "Instruct an unfinished work item as PM Ops. To ask a verifier held by a pending review-limit decision (confirm a direction, add an opinion) pass that decision_id: only that verifier's Assignment is woken, it may answer with post_comment (reply_to the instruction), its reply reaches PM Ops, and it still cannot submit a review, change the decision or advance the merge. Ordinary comments do not wake a waiting verifier.",
      issueInstruction,
    ),
    wire("report_blocker", "Report a work item blocker.", reportBlocker),
    wire(
      "resolve_delegated_decision",
      "Resolve an authorized decision as PM Ops, with a rationale, or escalate it to the human. Merge confirmations: hold records a required rationale and optional snooze_until (default 240 minutes, configurable); it reopens automatically at expiry. Choose merge only when list_needs_you shows no merge_blockers, and pass a notice (what changed, impact on the human, risks or follow-ups) for the Needs You notices. When the current merge check failed or timed out (list_needs_you pm_queue.failed_merge_checks, including confirmed merges), choose request_changes (real failure; rationale names the failing case and fix direction) or recheck (flaky: timeout or load), always with a notice; human-decided scope/permission merges require decision_evidence when the human-only project preference is enabled; other human-only conditions remain enforced. A system-held merge confirmation (decider=system) accepts only hold or request_changes, with the rationale and a notice citing the basis (e.g. the human's answer or a review); merge stays with the system or the human. When the owner already answered a PM-routed decision on the card, decide it yourself and pass owner_record to cite the owner's verbatim comment as evidence instead of asking again; your answer and rationale stay yours, and it adds no authority.",
      resolveDelegatedDecision,
    ),
    wire(
      "withdraw_decision",
      "Standing PM: withdraw a still-open decision that no longer needs an answer, or with superseded_by mark it as replaced by another decision on the same card; reason required. Answered, withdrawn, superseded and system-raised decisions (merge confirmations, review limits, acceptance and other control-plane questions) are refused. It leaves Needs You and the card's open decisions; the timeline records who, why and the replacement, and work it blocked resumes unless another open decision still holds it.",
      withdrawDecision,
    ),
    wire(
      "withdraw_story_proposal",
      "Standing PM (Office or Ops): withdraw an unconfirmed story proposal version that should not be confirmed, e.g. one drafted before the owner confirmed an earlier version; reason required. It leaves the owner's Needs You, the confirm button disappears and confirming it is refused; the timeline records 第 N 版已撤回：原因. Confirmed and already withdrawn versions are refused; confirmed versions and the cards they opened are untouched.",
      withdrawStoryProposal,
    ),
    wire(
      "triage_human_action",
      "Triage an action as PM Ops. For done, record work actually completed within your existing authority. For host/human, supply title, todo (one line: what to do), summary (what this is), why_human, instructions (numbered steps), expected_outcome, expected_return, and rationale in plain language; for host also host_operator, and for external the exact host_assignment_id. Set ready_when when it cannot be done yet; release shows a deferred action. You may clarify an open handoff without completing it.",
      triageHumanAction,
    ),
    wire(
      "complete_host_action",
      "Complete your assigned external host action as PM Office, with a required execution result: free text, or one of the action's quick_results keys as option (not both). This does not grant host execution authority.",
      completeHumanAction,
    ),
    defineTool({
      name: "request_decision",
      description: `Request a scoped decision. Publish approvals (category=publish with a publish option, or an option described “发布到 …”) are checked when raised and carry only the attachment they publish; attachment numbers in their context stay text. ${PUBLISH_APPROVAL_FORMAT}. A malformed one is refused naming what is missing; then this host's read-only publish precheck (configuration, credentials file, tools, OSS read access, and the attachment's signature, package name and version against the URL) must pass, otherwise the decision is not raised, the host operator is notified and the reasons are returned.`,
      input: z.object({ ...schemas.request_decision, idempotency_key }),
      handler: ({ idempotency_key, ...params }, context) =>
        executePreparedCommand(
          context,
          "request_decision",
          idempotency_key,
          params as RequestDecisionParams,
          (state, _actor, p) =>
            precheckPublishApproval(publication, context, state, p, clock),
          (state, actor, p, _prepared, ports) =>
            requestDecision(state, actor, p, ports),
          clock,
        ),
    }),
    wire(
      "record_decision",
      "Record a decision through PM Office. A system-held merge confirmation (decider=system) accepts only hold or request_changes, with the rationale and raw_quote citing the basis. With other_reading=true, carry out the owner's free-text “其他” on a resolved completion review as one of its options.",
      recordDecision,
    ),
    wire(
      "request_human_action",
      "Request an action only a human can perform.",
      requestHumanAction,
    ),
    defineTool({
      name: "create_card",
      description:
        "Create a card from a project template (default dev). Non-repository templates can omit repo and base_branch. Omit repo to use this project's registered repository; omit base_branch to use its default base branch. Explicit values keep the existing validation rules.",
      input: z.object({ ...schemas.create_card, idempotency_key }),
      handler: ({ idempotency_key, ...params }, context) =>
        executeCommand(
          context,
          "create_card",
          idempotency_key,
          params,
          (state, actor, p, ports) => {
            // Resolve only on a cache miss, inside the same transaction as the card.
            // The raw request remains the idempotency fingerprint across config changes.
            const project =
              p.repo === undefined || p.base_branch === undefined
                ? context.store.getProject?.(actor.project_id)
                : undefined;
            const selectedTemplate = latestCardTemplate(
              [
                ...(state.card_templates ?? []),
                ...builtinCardTemplatesForFlow(
                  projectFlowVersion(
                    state.project_preferences?.find(
                      (preference) => preference.id === state.project_id,
                    ),
                  ),
                ),
              ],
              p.template_id ?? p.template ?? "dev",
            );
            const repo =
              p.repo ??
              (selectedTemplate?.requires_repo
                ? project?.repo_path
                : undefined);
            const base_branch =
              p.base_branch ?? (repo ? project?.base_branch : undefined);
            // C-1100: integration evidence comes only from a host probe.
            if (
              selectedTemplate?.id === "integration" &&
              !integrationProbeAvailable(publication, actor.project_id)
            )
              return validationFailed(INTEGRATION_WITHOUT_PROBE);
            if (selectedTemplate?.requires_repo && !repo)
              return validationFailed(
                "No registered repository; register the project repository or provide repo explicitly",
              );
            if (repo && !base_branch)
              return validationFailed(
                "No default base branch; register the project baseline or provide base_branch explicitly",
              );
            const {
              state_and_save,
              depends_on_cards,
              is_ui_framework,
              wait_for_dependencies,
              early_start,
              dependency_reason,
              out_of_scope,
              related_cards,
              continues,
              adopt_experiment,
              parent_card_id,
              priority,
              deadline,
              template,
              template_id,
              work_item_requirements,
              repo: _repo,
              base_branch: _base,
              ...required
            } = p;
            return cardReply(
              createCard(
                state,
                actor,
                {
                  ...required,
                  ...(parent_card_id === undefined ? {} : { parent_card_id }),
                  ...(state_and_save === undefined ? {} : { state_and_save }),
                  ...(work_item_requirements === undefined
                    ? {}
                    : { work_item_requirements }),
                  ...(depends_on_cards === undefined
                    ? {}
                    : { depends_on_cards }),
                  ...(is_ui_framework === undefined ? {} : { is_ui_framework }),
                  ...(wait_for_dependencies === undefined
                    ? {}
                    : { wait_for_dependencies }),
                  ...(early_start === undefined ? {} : { early_start }),
                  ...(dependency_reason === undefined
                    ? {}
                    : { dependency_reason }),
                  ...(repo == null ? {} : { repo }),
                  ...(base_branch == null ? {} : { base_branch }),
                  ...(out_of_scope === undefined ? {} : { out_of_scope }),
                  ...(related_cards === undefined ? {} : { related_cards }),
                  ...(continues === undefined ? {} : { continues }),
                  ...(adopt_experiment === undefined
                    ? {}
                    : { adopt_experiment }),
                  ...(priority === undefined ? {} : { priority }),
                  ...(deadline === undefined ? {} : { deadline }),
                  ...(template === undefined ? {} : { template }),
                  ...(template_id === undefined ? {} : { template_id }),
                },
                ports,
              ),
            );
          },
          clock,
        ),
    }),
    wire(
      "set_merge_solo",
      "Standing PM Ops: set whether a card merges in its own checked batch; reason required.",
      setMergeSolo,
    ),
    wire(
      "set_merge_window",
      "Standing PM Ops: open or close a merge window; reason required. Sensitive windows can only be closed by the human.",
      setMergeWindow,
    ),
    defineTool({
      name: "update_card",
      description:
        "Update card metadata or planning state, register its repository and no-merge start point, or one pre-merge check (pre_merge_check); close_request asks the owner to mark a finished card done; design_outcome records a design card's follow-ups and schemes.",
      input: z.object({ ...schemas.update_card, idempotency_key }),
      handler: ({ idempotency_key, ...params }, context) =>
        executeCommand(
          context,
          "update_card",
          idempotency_key,
          params as Parameters<typeof updateCard>[2],
          (s, a, p, ports) =>
            cardReply(
              updateCard(s, a, p, {
                ...ports,
                project_repositories: projectRepositories(
                  context.store,
                  a.project_id,
                ),
                ...(p.cross_project_links === undefined
                  ? {}
                  : {
                      cross_project: crossProjectLinkPort(
                        context.store,
                        a.project_id,
                      ),
                    }),
              }),
            ),
          clock,
        ),
    }),
    wire(
      "create_work_item",
      "Create a producing or verifying work item.",
      createWorkItem,
    ),
    wire(
      "update_work_item",
      "Update work item metadata or permitted resumption; PM Ops may cancel a superseded item with status=cancelled.",
      updateWorkItem,
    ),
    wire(
      "assign",
      "Assign work; omitted machine selects automatically. A deferred response has no Assignment or token. Credentials must be provisioned by the host.",
      assignPending,
    ),
    wire(
      "watch_card",
      "PM: register a one-shot note to be rung when another same-project card is done, merged or cancelled. If it closes another way (cancelled, superseded, done without merge) you are told instead. Changes no card or work item and is not a dependency: use depends_on_cards for start order and report_blocker for your own blocked work.",
      watchCard,
    ),
    wire(
      "write_release_note",
      "Standing PM: create or revise the user-facing release note of one published version (one note per version; every revision is kept). A version counts as published after publish_artifact verified it, or after the human operator recorded its external deployment (e.g. a repository's GitHub Deploy); for such a release the approved release notice draft on its release card can be the body. Returns the note and the cards merged since the previous successful publication (card ID and title) as reference. Notes never block a publication or merge.",
      writeReleaseNote,
    ),
    wire(
      "replace_verification_work_item",
      "PM Ops: replace a cancelled or released template verifier, or a system-added required independent review (template_key independent_review), with a new unassigned item on the same card and template key. Inherits its target and requirements; invalidates affected deliveries and completion requests, which must be submitted again. For an independent review, replacement_work_item_id instead registers an existing required independent review on the same card and target as the replacement; deliveries already bound to it stay valid.",
      replaceVerificationWorkItem,
    ),
    wire(
      "replace_primary_work_item",
      "PM Ops: move the template's primary production slot from a mis-assigned producer (whose Assignment must be released and Runs finished) to another open producer on the same card. The old item is cancelled with replaced_by_work_item_id; the new item becomes the required primary producer and may request completion. Its accepted deliveries and the reviews aimed at it stay valid; verifiers that targeted the old item now target the new one and must review it again; the current completion request is invalidated.",
      replacePrimaryWorkItem,
    ),
  ];
}
