import type { NextOwnerItem, WaitingOnItem } from "./card-derived-types.js";
import type { Harness } from "./harness.js";
import type {
  AssignmentId,
  AttachmentId,
  CardId,
  DecisionId,
  DeliveryId,
  EmployeeId,
  EventId,
  HumanActionId,
  MachineId,
  MemberId,
  MergeBatchId,
  ProjectId,
  ReviewId,
  RoleId,
  RunId,
  TimelineEntryId,
  WorkItemId,
} from "./ids.js";
import type { DecisionCategory } from "./preferences.js";
import type { CardPriority } from "./priority.js";
import type {
  ApprovalStatus,
  AssignmentStatus,
  CardStatus,
  DecisionStatus,
  DeliveryStatus,
  HumanActionStatus,
  MachineStatus,
  ProduceStatus,
  ReviewVerdict,
  RunStatus,
  RuntimeState,
  VerifyStatus,
} from "./states.js";
import type { StoryState } from "./story-discussion.js";

export type Timestamp = string;
export type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };
export const toolNames = [
  "whoami",
  "get_card",
  "get_check_log",
  "get_updates",
  "ack_events",
  "post_comment",
  "issue_instruction",
  "report_blocker",
  "request_human_action",
  "request_decision",
  "upload_attachment",
  "read_attachment",
  // C-726: read-only capability usage notes (C-725) for the Run's machine.
  "get_capability_guide",
  // C-880: layered memory. Everyone reads and proposes; PM Office reviews.
  "list_memory",
  "get_memory",
  "search_memory",
  "propose_memory_change",
  "review_memory_proposal",
  "list_shared_files",
  "get_shared_file",
  "upload_shared_file",
  "commit_shared_file",
  "heartbeat",
  "finish_run",
  "submit_delivery",
  "request_recheck",
  "request_check",
  "run_probe",
  "request_macos_check",
  // C-734: host-run image generation with a host-held credential.
  "generate_image",
  "request_mobile_signature",
  "publish_artifact",
  "write_release_note",
  "list_release_notes",
  "submit_review",
  "withdraw_review",
  "request_delivery_rework",
  "create_card",
  "update_card",
  "send_owner_message",
  "set_merge_solo",
  "set_merge_window",
  // C-763: PM's non-blocking "wake me when that card settles" note.
  "watch_card",
  "reserve_machine_resource",
  "create_work_item",
  "update_work_item",
  "replace_verification_work_item",
  "replace_primary_work_item",
  "assign",
  "release_assignment",
  "project_snapshot",
  // C-1106: standing PM reads same-group projects' cards (read only).
  "list_group_cards",
  "get_group_card",
  // C-1108: standing PM comments on a same-group project's card.
  "post_group_comment",
  "list_needs_you",
  "list_templates",
  "list_roles",
  "record_decision",
  "resolve_delegated_decision",
  // C-921: standing PM withdraws or supersedes a still-open decision.
  "withdraw_decision",
  // C-1090: standing PM takes back an unconfirmed story proposal version.
  "withdraw_story_proposal",
  "triage_human_action",
  "complete_host_action",
  "host_ops_read_diagnostics",
  "host_ops_inspect_worker",
  "host_ops_restart_assignment",
  "host_ops_cancel_run",
  "host_ops_recheck_merge",
  "host_ops_restart_standing_pm",
  // C-759: managed stop of a session whose previous turn ended and is idle.
  "host_ops_stop_assignment",
  // C-773: reinspect or abandon a stuck author precheck.
  "host_ops_recheck_precheck",
  // C-852: answer a safe Agent CLI confirmation (Enter only) with an audit event.
  "host_ops_confirm_prompt",
  // C-927: stop what a released Assignment's (or exited session's) processes left on its worker.
  "host_ops_stop_orphan_processes",
  // C-1095: host ops or PM Office closes needs_attention rows that need nothing.
  "resolve_attention",
] as const;
export type ToolName = (typeof toolNames)[number];
export type RoleWorktree = "none" | "write" | "readonly";
export type McpHandshake = "pending" | "listed" | "missing";
export interface RoleReference {
  readonly launch_profile_ref?: string;
  /** Legacy references may not declare a worktree policy. */
  readonly worktree?: RoleWorktree;
  readonly required_capabilities?: readonly string[];
  readonly required_machine_tags?: readonly string[];
  readonly role_id: RoleId;
  readonly role_version: number;
  readonly allowed_tools: readonly ToolName[];
  readonly capabilities: readonly string[];
  /** Missing on legacy versions means active. Only the latest version gates new assignments. */
  readonly status?: "active" | "inactive";
}
/** C-987 (ADR 0013 §3.3): a person's effective role inside one project. */
export type HumanProjectRole = "owner" | "member" | "observer";
/** C-987: the entry a person acted through. */
export type HumanVia = "web" | "cli" | "feishu";
/**
 * C-987 (ADR 0013 §3.3): a signed-in person. Built by authentication inside
 * the command's write transaction (Web session, local CLI operator, Feishu
 * binding), never from command parameters. Events written before C-987 store
 * a human actor without `member_id`; they read as the pre-migration owner.
 */
export interface HumanActor {
  readonly kind: "human";
  readonly project_id: ProjectId;
  readonly member_id: MemberId;
  readonly project_role: HumanProjectRole;
  readonly via: HumanVia;
}
export interface SystemActor {
  readonly kind: "system";
  readonly project_id: ProjectId;
}
// Constructed by authentication, not from command parameters.
export type Actor =
  | ({
      readonly kind: "assignment";
      readonly project_id: ProjectId;
      readonly assignment_id: AssignmentId;
    } & RoleReference)
  | HumanActor
  | SystemActor;
/**
 * C-987 (ADR 0013 §5.1): new human writes are `human:M-n`; the bare `human`
 * only survives in records written before C-987 (ADR 0013 §5.2).
 */
export type HumanAuthor = `human:M-${number}`;
export type Author =
  | "human"
  | HumanAuthor
  | "system"
  | `assignment:${AssignmentId}`;
/**
 * C-987 (ADR 0013 §5.3): `human` hands the item to whoever in the project may
 * handle its kind; `human:M-n` names one member (who, or the administrator,
 * handles it).
 */
export type Decider = "human" | HumanAuthor | "system" | `role:${RoleId}`;
export type Reference =
  | { readonly kind: "card"; readonly id: CardId }
  | { readonly kind: "work_item"; readonly id: WorkItemId }
  | { readonly kind: "assignment"; readonly id: AssignmentId }
  | { readonly kind: "run"; readonly id: RunId }
  | { readonly kind: "review"; readonly id: ReviewId }
  | { readonly kind: "timeline_entry"; readonly id: TimelineEntryId }
  | { readonly kind: "decision"; readonly id: DecisionId }
  | { readonly kind: "human_action"; readonly id: HumanActionId }
  | { readonly kind: "delivery"; readonly id: DeliveryId }
  | { readonly kind: "pr"; readonly url: string };

export type RiskTag = "security" | "permission" | "numeric_rule";

export interface CardHold {
  readonly reason: string;
  readonly resume_condition: string;
  readonly set_by: Author;
  readonly set_at: Timestamp;
}

export interface CardRunDirKeep {
  readonly reason: string;
  readonly set_by: Author;
  readonly set_at: Timestamp;
}

/** C-750: PM asks the owner to mark a finished human_mark_done card done. */
export interface CardCloseRequest {
  readonly reason: string;
  readonly set_by: Author;
  readonly set_at: Timestamp;
}

/**
 * C-954: where a design card's result goes after it closes. At least one is
 * required before the card can complete.
 */
export type DesignFollowup =
  | { readonly kind: "implementation_card"; readonly card_id: CardId }
  /** A project memory entry key, e.g. `art/locked-components`. */
  | { readonly kind: "memory"; readonly ref: string }
  /** A design document location, e.g. `locked-components.md LOCK-03`. */
  | { readonly kind: "doc"; readonly ref: string }
  | { readonly kind: "none"; readonly reason: string };
/** C-954: one scheme offered in the human completion review of a design card. */
export interface DesignOption {
  readonly key: string;
  readonly description: string;
  /** Choosing it needs code changes, so the follow-ups must name an implementation card. */
  readonly requires_implementation: boolean;
}
/** C-954: why a design card's follow-up still reads as undecided. */
export type DesignUndecided =
  | {
      readonly reason: "other";
      readonly decision_id: DecisionId;
      readonly raw_quote: string;
      readonly at: Timestamp;
      /** PM's reading of the owner's words, shown on the re-raised review. */
      readonly pm_mapping?: {
        readonly recommended?: string;
        readonly note: string;
        readonly decision_id: DecisionId;
        readonly by: Author;
        readonly at: Timestamp;
      };
    }
  | {
      readonly reason: "needs_implementation_card";
      readonly decision_id: DecisionId;
      readonly at: Timestamp;
    };
export interface DesignOutcome {
  readonly followups: readonly DesignFollowup[];
  readonly options?: readonly DesignOption[];
  /** The option the owner chose in the completion review: the card's conclusion. */
  readonly conclusion?: {
    readonly option: string;
    readonly description: string;
    readonly requires_implementation: boolean;
    readonly decision_id: DecisionId;
    readonly at: Timestamp;
  };
  readonly undecided?: DesignUndecided;
  readonly updated_by: Author;
  readonly updated_at: Timestamp;
}

/**
 * C-1107: a card's link to a card of another project in its project group.
 * Stored next to (never inside) `related_cards` and `depends_on_cards`.
 */
export interface CrossProjectLink {
  readonly project_id: ProjectId;
  /** The other project's code when linked, so the full number reads without a lookup. */
  readonly project_code: string;
  readonly card_id: CardId;
  readonly linked_by: Author;
  readonly linked_at: Timestamp;
}

/** New UI cards explicitly distinguish display-only work from a write contract. */
export type UiStateAndSave =
  | "无写入"
  | {
      readonly save_timing: string;
      readonly leave_behavior: string;
      readonly failure_feedback: string;
      readonly consistency: string;
    };

export interface Card {
  readonly state_and_save?: UiStateAndSave;
  readonly merge_solo?: boolean;
  readonly id: CardId;
  readonly project_id: ProjectId;
  readonly title: string;
  readonly goal: string;
  readonly acceptance_criteria: readonly string[];
  /** C-610: invariants agreed in a review alignment round; cited as INVn. */
  readonly invariants?: readonly CardInvariant[];
  readonly source:
    | { readonly kind: "quote"; readonly text: string }
    | { readonly kind: "decision"; readonly decision_id: DecisionId };
  readonly out_of_scope: readonly string[];
  readonly deadline?: Timestamp;
  readonly parent_card_id?: CardId;
  /** C-503: the story proposal version and child number this card was opened from. */
  readonly story_source?: {
    readonly card_id: CardId;
    readonly version: number;
    readonly entry_id: TimelineEntryId;
    readonly number: number;
  };
  /** Stamped only for the built-in story workflow, not existing custom templates. */
  readonly story?: StoryState;
  readonly related_cards: readonly CardId[];
  /**
   * C-1107: links to cards of same-group projects; never a dependency,
   * never read by scheduling or the critical path.
   */
  readonly cross_project_links?: readonly CrossProjectLink[];
  readonly is_ui_framework?: boolean;
  readonly depends_on_cards?: readonly CardId[];
  readonly wait_for_dependencies?: boolean;
  readonly early_start?: {
    readonly reason: string;
    readonly set_by: Author;
    readonly set_at: Timestamp;
  };
  readonly repo?: string;
  readonly base_branch?: string;
  /**
   * C-728: full commit SHA or branch a no-merge card's producers check out
   * (detached). Ignored for merge cards; a work item's own value wins.
   */
  readonly start_point?: string;
  /**
   * C-1087: this merge card promotes a finished experiment. Its producer's
   * branch starts at the experiment's pinned commit; the author rebases it
   * onto the latest baseline and the card merges like any other.
   */
  readonly promoted_from?: CardPromotion;
  /** C-1087: on an experiment card, the card that adopted it (latest wins). */
  readonly adoption?: ExperimentAdoption;
  readonly priority: CardPriority;
  readonly status: CardStatus;
  /** Scheduling fence, independent of lifecycle and historical evidence. */
  readonly hold?: CardHold;
  /**
   * C-743: PM-named protection. Run directories of this card's released
   * Assignments are never reclaimed automatically while it is set.
   */
  readonly keep_run_dirs?: CardRunDirKeep;
  /**
   * C-750: PM's closing note for the owner's "待你标记完成" item. Listed only
   * while the card can be marked done; never marks it done by itself.
   */
  readonly close_request?: CardCloseRequest;
  /** C-954: a design card's follow-ups, offered schemes and chosen conclusion. */
  readonly design_outcome?: DesignOutcome;
  /** C-958: “提炼成规范” requests on this card, oldest first; at most one open. */
  readonly distillations?: readonly CardDistillation[];
  readonly resolution?: "done" | "superseded" | "duplicate" | "wontdo";
  /** The replacement card, distinct from other related cards. */
  readonly superseded_by?: CardId;
  /**
   * C-1086: the earlier version of the same experiment this experiment
   * continues; that card is `superseded_by` this one.
   */
  readonly continues?: CardId;
  /** C-1086: the owner gave up a finished experiment; no longer undecided. */
  readonly abandoned?: { readonly by: Author; readonly at: Timestamp };
  readonly template: string;
  readonly template_version?: number;
  /** Fixed at creation; legacy cards without this field use flow version 1. */
  readonly flow_version?: number;
  /** Template policy fixed at creation; legacy cards default to confirm. */
  readonly merge_policy?: "none" | "confirm" | "auto";
  /**
   * Human-only flag (C-65, §7.4): the merge confirmation of a sensitive card
   * always goes to the human, never to PM Ops or the auto-merge timeout.
   */
  readonly sensitive?: boolean;
  /** Human-only independent review requirement; risk_tags remain classification. */
  readonly high_risk?: boolean;
  /** PM/human-maintained risk classification; system may only add security from trusted paths. */
  readonly risk_tags?: readonly RiskTag[];
  /**
   * C-160: checks a human wants done before confirming the merge (e.g. an
   * independent security review). C-264 gates ordinary human confirmation on
   * their effective status; Q-440 allows an explicit, audited human override.
   * Independent review is a projection; ADR 0006 checks the actual Review and work item.
   */
  readonly pre_merge_checks?: readonly PreMergeCheck[];
  /** C-238: audit only; never authorizes or resolves a merge. */
  readonly merge_classification?: MergeClassification;
  readonly created_by: Author;
  readonly created_at: Timestamp;
}
/** C-1087: redo starts from the baseline; promote continues the experiment commit. */
export type ExperimentAdoptionMode = "redo" | "promote";
export interface ExperimentAdoption {
  readonly card_id: CardId;
  readonly mode: ExperimentAdoptionMode;
  readonly by: Author;
  readonly at: Timestamp;
}
/** C-1087: where a promoted card's producer starts. */
export interface CardPromotion {
  /** The finished experiment card and its producer work item. */
  readonly card_id: CardId;
  readonly work_item_id: WorkItemId;
  /** The accepted report that pinned the commit. */
  readonly delivery_id: DeliveryId;
  /** The pinned experiment commit: the producer branch's first commit. */
  readonly head_sha: string;
  /** The experiment's own start commit on its baseline. */
  readonly start_sha: string;
  /** Central ref the experiment commit is pinned at. */
  readonly ref: string;
  /** This card's producer work item that starts at `head_sha`. */
  readonly producer_work_item_id: WorkItemId;
}
/**
 * C-958: “提炼成规范” on a card. Rules and limits in `distillation.ts`.
 * requested → (design_review →) awaiting_owner → effective | discarded.
 */
export type DistillationStatus =
  | "requested"
  | "design_review"
  | "awaiting_owner"
  | "effective"
  | "discarded";
/** `rule`: a rule only; `ui`: an interface style or component. */
export type DistillationKind = "rule" | "ui";
/** A project memory proposal the draft rests on (`key` rN). */
export interface DistillationMemoryRef {
  readonly key: string;
  readonly revision: number;
}

export interface DistillationDoc {
  /** Repository path, e.g. `docs/governance/locked-components.md`. */
  readonly path: string;
  /** The change, or a description of it when not yet committed. */
  readonly change: string;
  /** Commit holding the change, when PM already has one. */
  readonly commit?: string;
}

export interface DistillationDraft {
  readonly kind: DistillationKind;
  /** 适用范围 */
  readonly scope: string;
  /** 规则本身 */
  readonly rule: string;
  readonly positive_examples: readonly string[];
  readonly negative_examples: readonly string[];
  /** 来源卡; always includes the distilled card. */
  readonly source_cards: readonly CardId[];
  /** 受影响的现有页面清单; empty when none. */
  readonly affected_pages: readonly string[];
  readonly memory: readonly (DistillationMemoryRef & {
    readonly entry_id: string;
    readonly title: string;
  })[];
  /** Required for `ui`. */
  readonly doc?: DistillationDoc;
  /** 效果图 (image attachments); at least one for `ui`. */
  readonly images: readonly AttachmentId[];
  readonly entry_id: TimelineEntryId;
  readonly by: Author;
  readonly at: Timestamp;
  /** Highest review number when drafted; only later reviews check it. */
  readonly review_watermark: number;
}

export interface CardDistillation {
  /** 1, 2, … per card; shown as 提炼 #n. */
  readonly number: number;
  readonly status: DistillationStatus;
  /** The owner's one-line ask; may be empty. */
  readonly request: string;
  readonly requested_at: Timestamp;
  readonly request_entry_id: TimelineEntryId;
  readonly draft?: DistillationDraft;
  /** A design director's passed review of the current UI draft. */
  readonly design_check?: {
    readonly review_id: ReviewId;
    readonly card_id: CardId;
    readonly entry_id: TimelineEntryId;
    readonly at: Timestamp;
  };
  /** The owner's latest return note. */
  readonly returned?: { readonly note: string; readonly at: Timestamp };
  readonly effective?: {
    readonly memory: readonly (DistillationMemoryRef & {
      readonly entry_id: string;
    })[];
    readonly doc?: DistillationDoc;
    readonly entry_id: TimelineEntryId;
    readonly at: Timestamp;
  };
  readonly discarded?: { readonly note: string; readonly at: Timestamp };
  /** Event of the latest step; PM's pending list points at it. */
  readonly event_id: EventId;
  readonly updated_at: Timestamp;
}

export interface MergeClassificationInput {
  readonly checked_versions: readonly PreMergeCheckedVersion[];
  readonly read_through_seq: number;
  readonly risk_tags: readonly RiskTag[];
  readonly risk_reviewed: boolean;
  readonly is_ui: boolean;
  readonly numeric_rules_approved: boolean;
  readonly numeric_decision_ids: readonly DecisionId[];
  readonly not_external_release: boolean;
  readonly no_role_changes: boolean;
  readonly timeline_reviewed: boolean;
}
export interface MergeClassification extends MergeClassificationInput {
  readonly event_seq: number;
  readonly confirmed_by: Author;
  readonly confirmed_at: Timestamp;
}
export type PreMergeCheckStatus = "pending" | "passed" | "failed";
/** The producing deliveries a pre-merge conclusion was reached on. */
export interface PreMergeCheckedVersion {
  readonly work_item_id: WorkItemId;
  readonly delivery_id: DeliveryId;
  readonly subject: string;
  /** Source of an explicit same-commit rebind for this producing item. */
  readonly reused_from?: ReviewId;
}
export interface PreMergeCheck {
  readonly label: string;
  readonly status: PreMergeCheckStatus;
  readonly note?: string;
  readonly reused_from?: ReviewId;
  /**
   * C-160: `passed`/`failed` only hold for these versions; once any producing
   * work item has a newer delivery the check reads as pending again.
   */
  readonly checked_versions?: readonly PreMergeCheckedVersion[];
  readonly updated_by: Author;
  readonly updated_at: Timestamp;
}
/** Author checks are independent of deliveries and of final merge evidence. */
export interface Precheck {
  readonly failure_kind?: "candidate_conflict";
  readonly attempt_id: string;
  readonly assignment_id: AssignmentId;
  readonly work_item_id: WorkItemId;
  readonly card_id: CardId;
  readonly head_sha: string;
  readonly status:
    | "queued"
    | "running"
    | "passed"
    | "failed"
    | "timed_out"
    | "interrupted"
    | "executor_unreachable"
    | "environment_failed";
  readonly branch: string;
  readonly machine_id: string;
  readonly candidate_sha?: string;
  readonly base_sha?: string;
  readonly tree_sha?: string;
  readonly executor?: MergeCheckView["executor"];
  readonly external_run?: MergeCheckView["external_run"];
  readonly checks?: MergeCheckView["checks"];
  /**
   * C-798: host fingerprint (sha256 hex) of each configured check step as
   * executed, fixed when the attempt starts running and immutable after. A
   * card check reuses the precheck only while the fingerprints still match.
   */
  readonly check_fingerprints?: readonly PrecheckCheckFingerprint[];
  /**
   * C-915: host fingerprint (sha256 hex) of the executor the attempt ran on,
   * fixed with `check_fingerprints` and immutable after. Only evidence for a
   * single-card batch that reuses this precheck.
   */
  readonly executor_fingerprint?: string;
  readonly summary?: string;
  readonly log_ref?: string;
  /** C-783: set only by request_check when a newer HEAD replaced this attempt. */
  readonly superseded_by?: string;
}
export interface PrecheckCheckFingerprint {
  readonly name: string;
  readonly fingerprint: string;
}
/** C-798: step fingerprints are host-internal reuse evidence, not shown. */
export type PrecheckView = Omit<
  Precheck,
  "branch" | "machine_id" | "check_fingerprints" | "executor_fingerprint"
>;

export interface CardDependencyRef {
  readonly id: CardId;
  readonly title: string;
  readonly status: CardStatus | "unknown";
  readonly resolution?: Card["resolution"];
  readonly satisfied: boolean;
}
export interface CardDependencyView {
  readonly predecessors: readonly CardDependencyRef[];
  readonly successors: readonly CardDependencyRef[];
  readonly waiting_on: readonly CardId[];
  readonly critical_path_length: number;
}
export interface MergeStage {
  readonly stage:
    | "awaiting_confirmation"
    | "queued"
    | "held_by_window"
    | "batch_checking"
    | "bisecting"
    | "culprit"
    | "merged_in_batch";
  readonly batch_id?: string;
  readonly peers?: readonly string[];
  readonly position?: number;
  readonly protecting_card_id?: string;
  /** C-677: files shared with the protecting card; empty while paths are unknown. */
  readonly protecting_files?: readonly string[];
  readonly protecting_card_held?: boolean;
  /** C-803: the window closes then unless a new protected version renews it. */
  readonly protecting_expires_at?: string;
  /** C-803: recorded start of the hold and when the card may join a batch. */
  readonly held_since?: string;
  readonly release_at?: string;
  readonly card_check?: MergeCheckView;
  readonly batch_check?: MergeCheckView;
  readonly color?: number;
}
export interface CardView extends Card {
  readonly merge_stage?: MergeStage;
  readonly dependency?: CardDependencyView;
  readonly prechecks?: readonly PrecheckView[];
  readonly merge_check?: MergeCheckView;
  readonly merge_check_blockers?: readonly MergeCheckBlocker[];
  /** C-1086: how a done card ended; see `cardOutcome` in `experiment-series.ts`. */
  readonly outcome?: CardOutcome;
  /** Derived by `deriveWaitingOn` in `card-derived.ts`. */
  readonly waiting_on: readonly WaitingOnItem[];
  /** Derived by `deriveNextOwners` in `card-derived.ts`. */
  readonly next_owners: readonly NextOwnerItem[];
  readonly open_decisions: readonly DecisionId[];
  readonly review_matrix: readonly {
    readonly delivery_id: DeliveryId;
    readonly work_item_id: WorkItemId;
    readonly target_sha: string;
    readonly review_id?: ReviewId;
    /** Original Review and delivery; no new reviewer submission is fabricated. */
    readonly reused_from?: {
      readonly review_id: ReviewId;
      readonly delivery_id: DeliveryId;
    };
    readonly verdict: ReviewVerdict | null;
    readonly followup_card_id?: CardId;
  }[];
  readonly why: string;
}
/** C-1111: one file an experiment version changed against its start. */
export interface ExperimentFileChange {
  readonly path: string;
  readonly status: "added" | "modified" | "deleted" | "type_changed";
  /** Read as binary by Git, or an asset by its extension (audio, image, model…). */
  readonly asset?: true;
}
/** C-1111: what an experiment version changed against its start. */
export interface ExperimentChangeSummary {
  /** Any file differs from the start; false without a pinned commit. */
  readonly code_changed: boolean;
  /** Absent when the host could not list the files. */
  readonly file_count?: number;
  /** The listed files, at most `EXPERIMENT_CHANGE_LIST_LIMIT`. */
  readonly files?: readonly ExperimentFileChange[];
  /** Added or modified assets among `files`. */
  readonly assets?: readonly ExperimentFileChange[];
}
/** C-1111: the option an experiment review recommends, and why. */
export interface ExperimentRecommendation {
  readonly option: string;
  readonly reason: string;
  /** `pm`: PM's acceptance review named it; `system`: the default by changes. */
  readonly source: "pm" | "system";
  readonly review_id?: ReviewId;
}
/** C-1111: the facts an experiment version's owner review carries. */
export interface ExperimentReviewFacts {
  readonly delivery_id: DeliveryId;
  readonly changes: ExperimentChangeSummary;
  readonly recommendation: ExperimentRecommendation;
}
/**
 * C-1086: a done card's ending: merged, or for a builtin experiment whether
 * the owner still has to decide, adopted it, gave it up or a later version
 * replaced it.
 */
export type CardOutcome =
  | { readonly kind: "merged" }
  | { readonly kind: "experiment_pending" }
  | { readonly kind: "experiment_adopted"; readonly card_id: CardId }
  | { readonly kind: "experiment_abandoned" }
  | { readonly kind: "experiment_superseded"; readonly card_id: CardId };
/** One continuous, host-observed prerequisite that prevents preparation. */
export interface MergeCheckBlocker {
  readonly key: string;
  readonly label: string;
  readonly detail: string;
  readonly started_at: string;
}
/** C-766: notification-only label of a failed merge check. */
export type CheckFailureLabel =
  | "baseline_drift"
  | "genuine"
  | "flaky"
  | "unknown";
export type CheckFailureClass = {
  readonly label: CheckFailureLabel;
  readonly basis: string;
  /** baseline_drift: merged cards whose changes touch the failing modules. */
  readonly cards?: readonly CardId[];
  readonly commits?: readonly string[];
  /**
   * C-1013: located failing test files that neither this card nor the cards
   * merged since its merge base changed (host evidence).
   */
  readonly unrelated_files?: readonly string[];
  /** The single automatic rerun this failure queued or followed. */
  readonly rerun?: {
    readonly attempt_id: string;
    readonly result: "queued" | "failed" | "timed_out";
  };
};
export interface MergeCheckView {
  readonly level?: "single" | "card" | "batch";
  readonly batch_id?: MergeBatchId;
  readonly queue_wait?: { readonly reason: string; readonly queued_at: string };
  readonly attempt_id: string;
  readonly completion_id: DeliveryId;
  readonly candidate_sha: string;
  readonly tree_sha: string;
  /** Trusted baseline fixed at admission; legacy attempts may omit it. */
  readonly base_sha?: string;
  readonly scope?: {
    readonly kind: "docs_only" | "affected" | "full";
    readonly packages?: readonly string[];
  };
  readonly status:
    | "queued"
    | "running"
    | "passed"
    | "failed"
    | "timed_out"
    | "interrupted"
    | "executor_unreachable";
  readonly checks: readonly {
    readonly name: string;
    readonly status:
      | "passed"
      | "failed"
      | "timed_out"
      | "interrupted"
      | "skipped"
      | "not_run";
    readonly reason?: "docs_only" | "card_tier";
    readonly exit_code?: number | null;
    readonly duration_ms?: number;
  }[];
  readonly summary?: string;
  readonly log_ref?: string;
  readonly startup_failure?: "repository_busy";
  /** Host-generated, redacted UTF-8 excerpt; at most 4 KiB. */
  readonly failure_excerpt?: string;
  /** Host-selected executor, fixed when an attempt is queued. Legacy SSH may omit it. */
  readonly executor?: {
    readonly name: string;
    readonly type: "ssh" | "github";
  };
  /** Validated external execution identity; never supplied by an Agent. */
  readonly external_run?: {
    readonly provider: "github";
    readonly run_id: number;
    readonly run_attempt: number;
    readonly html_url: string;
    readonly workflow_sha: string;
  };
  readonly updated_at: Timestamp;
  readonly recheck_requested?: boolean;
  /**
   * C-781: this card check is an explicit reuse of the author precheck that
   * passed on the same delivered head; nothing was executed for this attempt.
   */
  readonly reused_precheck?: {
    readonly attempt_id: string;
    readonly work_item_id: WorkItemId;
    readonly head_sha: string;
    readonly delivery_id?: DeliveryId;
  };
  /**
   * C-893: host fingerprint of each step a finished card check requested,
   * fixed when the result is recorded. Only evidence for batch reuse.
   */
  readonly check_fingerprints?: readonly {
    readonly name: string;
    readonly fingerprint: string;
  }[];
  /** C-893: host fingerprint of the executor that ran this card check. */
  readonly executor_fingerprint?: string;
  /**
   * C-893: this single-card batch check is an explicit reuse of the card's
   * passed card check on the same tree and baseline; nothing was executed.
   */
  readonly reused_card_check?: {
    readonly card_id: CardId;
    readonly attempt_id: string;
    readonly candidate_sha: string;
    readonly tree_sha: string;
    readonly base_sha: string;
    readonly executor_fingerprint: string;
    readonly check_fingerprints: readonly {
      readonly name: string;
      readonly fingerprint: string;
    }[];
    readonly workflow_sha?: string;
    /**
     * C-915: the card check had reused this author precheck; the batch
     * compared the precheck's own execution evidence instead.
     */
    readonly precheck?: {
      readonly attempt_id: string;
      readonly work_item_id: WorkItemId;
      readonly head_sha: string;
    };
  };
  /**
   * C-116: the check supervisor classified every failure as a timeout (for
   * example vitest "Test timed out"). Only drives the one automatic rerun; it
   * never widens PM authority over human-only merges.
   */
  readonly timeout_only?: boolean;
  /** A1b: host classified complete logs using its reviewed executor allowlist. */
  readonly infra_flaky?: boolean;
  /** C-766: notification-only failure label and basis; never changes the result. */
  readonly failure_class?: CheckFailureClass;
}
export interface CardInvariant {
  readonly text: string;
  readonly work_item_id: WorkItemId;
  /** The confirmed alignment proposal. */
  readonly entry_id: TimelineEntryId;
}
export interface ReviewAlignment {
  /** The rejection that opened the round; the round covers its streak. */
  readonly review_id: ReviewId;
  readonly status: "open" | "agreed" | "disputed";
  readonly proposal?: {
    readonly entry_id: TimelineEntryId;
    readonly by: AssignmentId;
    readonly invariants: readonly string[];
  };
  /** The confirm or dispute reply. */
  readonly reply_entry_id?: TimelineEntryId;
}
interface WorkItemFields {
  readonly requirements?: import("./machine-requirements.js").WorkItemRequirements;
  /** PM/human hold: system assignment and reminders skip this item. */
  readonly manual_assign?: boolean;
  readonly id: WorkItemId;
  readonly card_id: CardId;
  readonly title: string;
  readonly role_id: RoleId;
  readonly required: boolean;
  readonly depends_on: readonly WorkItemId[];
  readonly completion_criteria: readonly string[];
  readonly assignment_id?: AssignmentId;
  readonly template_key?: string;
  /** C-728: this producer's start point on a no-merge card; overrides the card's. */
  readonly start_point?: string;
  /** Historical verifier retained after an atomic replacement. */
  readonly replaced_by_work_item_id?: WorkItemId;
  readonly reported_blocker?: {
    readonly reason: string;
    readonly needs: "role" | "human";
    readonly reported_by: Author;
    readonly reported_at: Timestamp;
    readonly resume_when?: import("./work-wait.js").ResumeCondition;
    readonly auto_resume_disabled?: boolean;
    /** C-789: registered by the system for a Run that ended blocked without one. */
    readonly auto_registered?: true;
  };
  /** C-789: a wait on a delivered/accepted producer; never changes `status`. */
  readonly standby_wait?: import("./work-wait.js").StandbyWait;
}
export type WorkItem = WorkItemFields &
  (
    | {
        readonly kind: "produce";
        readonly status: ProduceStatus;
        readonly target_work_item_id?: never;
        readonly review_plan_target?: never;
        readonly review_alignment?: never;
      }
    | {
        readonly kind: "verify";
        readonly status: VerifyStatus;
        /** Pending proposal this verifier can act on even without a current delivery. */
        readonly review_plan_target?: DecisionId;
        /** C-610: alignment round opened by the third consecutive rejection. */
        readonly review_alignment?: ReviewAlignment;
        readonly target_work_item_id?: WorkItemId;
        readonly max_review_rounds: number;
      }
  );
/** Host-derived identity only; never an endpoint, credential or remote path. */
export type RuntimeTargetBinding = {
  readonly project_id: ProjectId;
  readonly machine_id: MachineId;
  readonly session: string;
  readonly generation: string;
  readonly fingerprint: string;
};
export interface RuntimeRef {
  /** Opaque adapter-local observation ID. Not a capability or exit proof. */
  readonly local_process_receipt?: string;
  readonly launch_generation?: {
    readonly run_id: RunId;
    readonly generation: string;
  };
  readonly machine_id: MachineId;
  readonly runtime_machine: string;
  readonly terminal_ref: string;
  readonly agent_name: string;
  readonly target?: RuntimeTargetBinding;
  readonly agent_session_id?: string;
  readonly worktree_path?: string;
  readonly branch?: string;
}
interface AssignmentFields {
  /** Backoff before a bell is claimed; no Run or launch reservation is required. */
  readonly snapshot_retry?: {
    readonly failures: number;
    readonly ready_at: Timestamp;
  };
  /** Confirmed remote loss (PM chooses source) or released first-launch failure (no workspace, use main). */
  readonly recovery?: {
    readonly previous_assignment_id: AssignmentId;
    readonly source: "main" | "backup";
    readonly same_machine_confirmed_by?: Author;
    readonly backup?: {
      readonly sha: string;
      readonly at: string;
      readonly branch: string;
    };
  };
  readonly idle_retirement?: {
    readonly phase: "stopping" | "waiting";
    /** Idle patrol yielded this generation; stopping still fences every new launch. */
    readonly handoff?: true;
    /** This claim cannot send signals. Absent on legacy or signal-capable claims. */
    readonly observe_only?: true;
    readonly runtime_ref: RuntimeRef;
    readonly started_at: Timestamp;
    readonly activity_at?: Timestamp;
    readonly threshold_minutes: number;
    readonly retry_at?: Timestamp;
    readonly failures: number;
    readonly evidence?: import("./runtime-types.js").RetirementEvidence;
    readonly dispatch_wait?: import("./runtime-types.js").RetirementDispatchWait & {
      readonly event_id: EventId;
    };
    readonly last_failure?: "timeout" | "uncertain" | "unavailable";
    readonly notice_sent?: boolean;
  };
  readonly session_maintenance?: import("./session-maintenance-types.js").SessionMaintenance;
  /** Immutable identity; absent on legacy assignments. */
  readonly employee_id?: EmployeeId;
  readonly id: AssignmentId;
  readonly role_id: RoleId;
  readonly role_version: number;
  readonly status: AssignmentStatus;
  readonly runtime_state: RuntimeState;
  readonly machine_id: MachineId;
  readonly runtime_ref: RuntimeRef | null;
  readonly session_ref?: string;
  /** Latest accepted external context observation; replaced in the same transaction as alert decisions. */
  readonly context_patrol_cursor?: {
    readonly session_id: string;
    readonly updated_at: Timestamp;
    readonly used_percentage: number;
  };
  /** Durable fence while an idle session retires for a default role upgrade. */
  readonly role_upgrade?: {
    readonly role_version: number;
    readonly previous_runtime_ref: RuntimeRef | null;
    readonly started_at?: Timestamp;
    readonly retry_at?: Timestamp;
    readonly failures?: number;
    readonly notice_sent?: boolean;
  };
  readonly eta?: Timestamp;
  readonly worktree_path?: string;
  readonly branch?: string;
  readonly base_sha?: string;
  readonly mcp_token_id: string;
  readonly created_at: Timestamp;
  readonly released_at?: Timestamp;
  /** Last authenticated MCP call (M3.2); the watchdog of §3.3 reads it. */
  readonly last_mcp_activity_at?: Timestamp;
  /**
   * C-600: whether the current session's harness listed the Card MCP tools.
   * `pending` is set when a verified launch dispatches a new session. Only a
   * request carrying that launch's session key (sent by the harness from its
   * own MCP configuration) counts as native: its `tools/list` turns the state
   * into `listed`. Any other tool call while pending, or no listing within
   * the host's handshake deadline, turns it into `missing`.
   */
  readonly mcp_handshake?: McpHandshake;
  /** C-600: SHA-256 (hex) of the current verified session's key. */
  readonly mcp_session_key_sha256?: string;
  /** C-600: Token issued to that session; requests on older Tokens are ignored. */
  readonly mcp_session_token_id?: string;
  /** Immutable scheduling flag; true only for standing Office assignments. */
  readonly external?: boolean;
}
/**
 * §7.1 / §10.4: PM Office and PM Ops share the `pm` role. The standing mode is
 * the durable difference between them (M4.5); it is written once by
 * `cardigan pm create --office|--ops` and never changes.
 */
export type StandingMode = "office" | "ops";
export type Assignment = AssignmentFields &
  (
    | {
        readonly scope: "work_item";
        readonly work_item_id: WorkItemId;
        readonly standing_mode?: never;
      }
    | {
        readonly scope: "standing";
        readonly work_item_id?: never;
        /** Absent only on rows written before M4.5 (backfilled once). */
        readonly standing_mode?: StandingMode;
      }
  );
export type RunOutcome = "completed" | "blocked" | "failed";
export interface Run {
  /** Current binding already applied when this Run reused an older session PATH. */
  readonly session_environment_binding?: string;
  /** This Run's first bell, not a business ACK or an inbox cursor. Never inherit on recovery. */
  readonly bell_delivery?: {
    readonly run_id: RunId;
    readonly card_id?: CardId;
    readonly session_ref?: string;
    readonly review_target?: {
      readonly delivery_id: DeliveryId;
      readonly target_sha: string;
    };
    readonly received_at?: Timestamp;
    readonly sent_at?: Timestamp;
    readonly runtime_ref?: RuntimeRef;
    readonly retry_at?: Timestamp;
    /** Positive non-delivery, valid only for this exact first-write attempt. */
    readonly refused_attempt_id?: string;
    readonly idle_check_at?: Timestamp;
    readonly escalated_at?: Timestamp;
  };
  readonly failure_reason?: "provider_unavailable" | "mcp_unavailable";
  readonly provider_probe?: {
    readonly episode: EventId;
    readonly at: Timestamp;
  };
  /** Physical resources pinned by the host at admission, not live editable requirements. */
  readonly resource_keys?: readonly string[];
  /** C-736: why admission claimed `resource_keys` or skipped the work item's. */
  readonly resource_reason?: string;
  /**
   * C-850: which option admission picked for each alternative among the
   * work item's keys (`android.any` → a device or the emulator) and why.
   */
  readonly resource_choices?: readonly import("./capability-alternatives.js").AlternativeChoice[];
  /** Q-744: fixed on the first independent queue, inherited without reset. */
  readonly recovery_policy?: {
    readonly version: 6;
    readonly root_run_id: RunId;
    readonly trigger_event_id: EventId;
    readonly card_id: CardId;
    readonly delivery_id?: DeliveryId;
  };
  /** Exact host dispatch snapshot; absent on historical executions. */
  readonly recovery_runtime?: RuntimeRef;
  /** Scope selected by the host at dispatch; never submitted by an Agent. */
  readonly test_review?: import("./test-review.js").TestReviewBinding;
  /** Host-only P2b launch facts in the existing Run journal. No credential values. */
  readonly launch_publication?: {
    readonly generation: string;
    readonly target: RuntimeTargetBinding;
    readonly phase:
      | "preparing"
      | "published"
      | "provisioning"
      | "provisioned"
      | "dispatched"
      | "started"
      | "stopping"
      | "exited";
    readonly lease_until: Timestamp;
    readonly agent_name: string;
    readonly work_dir: string;
    readonly sha: string | null;
    readonly token_id: string | null;
    readonly runtime_ref: RuntimeRef | null;
    readonly process: {
      readonly machine: string;
      readonly boot: string;
      readonly uid: number;
      readonly pid: number;
      readonly start: string;
      readonly process_group: number;
      readonly terminal: string;
    } | null;
    readonly log_offset: number;
    readonly artifacts: readonly {
      readonly sha256: string;
      readonly size: number;
      readonly evidence_name: string;
    }[];
    readonly wait: boolean;
    /** Redacted host diagnostic retained across exit recovery. */
    readonly failure_reason?: string;
    readonly provision_attempted: boolean;
  };
  /** Q-475: unique preparation retry; the cancelled source is never revived. */
  readonly preparation_retry?: {
    readonly source_run_id: RunId;
    readonly ready_at: Timestamp;
    /** C-738: a later ready deployment ended the backoff early, once. */
    readonly expedited?: {
      readonly at: Timestamp;
      readonly deployment: string;
    };
  };
  /** Explicit producer wait, consumed by host maintenance once its condition is met. */
  readonly wait_for?: import("./work-wait.js").RunWait;
  /** Accepted while disconnected; only the host can settle it after confirming this session alive. */
  readonly pending_finish?: {
    readonly outcome: RunOutcome;
    readonly summary: string;
    readonly wait_for?: import("./work-wait.js").RunWait;
    readonly runtime_ref: RuntimeRef;
    /** Actual authenticated token row ID, not Assignment.mcp_token_id's provisioning placeholder. */
    readonly token_id: string;
  };
  /** Durable automatic-stop fence; independent of bell delivery leases. */
  readonly dispatch_stop?: {
    readonly attempt_id: EventId;
    readonly runtime_ref: RuntimeRef | null;
    readonly lease_until: Timestamp;
    readonly stopping: boolean;
    /**
     * C-247: `server_restart` is the startup check for a Run a previous server
     * process dispatched whose terminal is confirmed gone; its requeue does not
     * spend the Assignment's single automatic recovery.
     */
    readonly reason:
      | "dispatch_timeout"
      | "provider_unavailable"
      | "delivery_retry_exhausted"
      | "server_restart"
      | "runtime_exited"
      | "mcp_unavailable";
  };
  /**
   * C-735: why the Run's last start acknowledgement was refused. Proves the
   * session is up and calling Card tools, so the dispatch watchdog reports the
   * reason instead of restarting a healthy terminal. Cleared once it starts.
   */
  readonly ack_refusal?: {
    readonly code: string;
    readonly message: string;
    readonly at: Timestamp;
  };
  /** Durable host stop intent. Keeps its slot and blocks another launch until exit is confirmed. */
  readonly inactivity_stop?: {
    readonly attempt_id: string;
    readonly runtime_ref: RuntimeRef;
    readonly stopping: boolean;
    readonly lease_until: Timestamp;
    /**
     * C-924: owned by the model refusal recovery (the session stopped on a
     * model safeguards refusal), not by the inactivity reaper. Every other
     * check treats it as the same stop fence.
     */
    readonly cause?: "model_refusal";
  };
  /** Host scheduling metadata; only meaningful while status is queued. */
  readonly queue_reason?:
    | "concurrency_limit"
    | "runtime_unavailable"
    | "awaiting_dispatch"
    | "provider_unavailable";
  /** Start of the current queue episode; legacy rows use the creation or trigger event. */
  readonly queue_entered_at?: Timestamp;
  /** Watchdog checkpoints for this Run, updated with the diagnostic/PM notice in one transaction. */
  readonly queue_last_recheck_at?: Timestamp;
  readonly queue_notified_at?: Timestamp;
  /** Host-only target wait; elapsed time is excluded from dispatch recovery. */
  readonly dispatch_target_wait?: {
    readonly since?: Timestamp;
    readonly elapsed_ms: number;
  };
  readonly employee_id?: EmployeeId;
  /** Opaque host-keyed identity of the configuration used by the session. */
  readonly launch_fingerprint?: string;
  /** Actual launch profile; absent on legacy runs. */
  readonly launch_profile_ref?: string;
  /**
   * C-106: the harness the Run's session was launched with, snapshotted with
   * `model`; absent on legacy runs and wherever the host did not record it.
   */
  readonly harness?: Harness;
  /**
   * C-106: the reasoning effort in effect at launch, when the launch profile
   * states it unambiguously; absent when unknown.
   */
  readonly effort?: string;
  /**
   * P2a-10 A: fingerprint of the MCP tools/list the Run's session saw when it
   * started. A reused session carries its previous Run's value; absent on
   * legacy runs, which never trigger a catalog replacement.
   */
  readonly tool_catalog?: string;
  readonly id: RunId;
  readonly assignment_id: AssignmentId;
  readonly trigger_event_id: EventId;
  readonly kind: "initial" | "rework" | "decision_resumed" | "followup" | "fix";
  readonly status: RunStatus;
  readonly role_version: number;
  readonly model: string;
  readonly agent_cli_version: string;
  readonly started_at?: Timestamp;
  readonly finished_at?: Timestamp;
  readonly outcome: RunOutcome | null;
  readonly summary: string;
  readonly heartbeat_at?: Timestamp;
  readonly heartbeat_note?: string;
  readonly review_limit_changes?: readonly {
    readonly event_id: EventId;
    readonly max_review_rounds: number;
    readonly actor: Author;
    readonly at: Timestamp;
  }[];
}
export interface TimelineEntry {
  readonly id: TimelineEntryId;
  readonly short_id: TimelineEntryId;
  readonly card_id: CardId;
  readonly event_seq: number;
  readonly type:
    | "comment"
    | "instruction"
    | "delivery"
    | "review"
    | "decision_request"
    | "decision_resolved"
    | "human_action"
    | "handoff"
    | "status_change"
    | "system";
  readonly author: Author;
  readonly on_behalf_of?: Author;
  readonly work_item_id?: WorkItemId;
  readonly delivery_id?: DeliveryId;
  readonly decision_id?: DecisionId;
  readonly human_action_id?: HumanActionId;
  readonly run_id?: RunId;
  readonly reply_to?: TimelineEntryId;
  readonly refs: readonly Reference[];
  readonly supersedes?: TimelineEntryId;
  readonly retracted: boolean;
  readonly body: string;
  readonly mentions: readonly string[];
  /**
   * C-899: files the human gave with this decision resolution or human action
   * completion; the timeline shows them beside this entry.
   */
  readonly attachment_ids?: readonly AttachmentId[];
  /**
   * C-994: set once the human edited this comment; `body` and `mentions` are
   * the latest revision.
   */
  readonly edited?: CommentEdited;
  /**
   * C-994: every version of an edited comment, oldest first (revision 1 is the
   * original). Agent reads leave it out and see only the latest body.
   */
  readonly revisions?: readonly CommentRevision[];
  /**
   * C-1108: a comment a standing PM of another project in the same group
   * left here (`author` is `system`); who wrote it, from which project.
   */
  readonly group_source?: GroupCommentSource;
  readonly created_at: Timestamp;
}
/**
 * C-1108: the speaker of a cross-project comment, as recorded when it was
 * posted. Numbers are full (`FNKA-A-12`) so they never read as this
 * project's own.
 */
export interface GroupCommentSource {
  readonly project_id: ProjectId;
  readonly project_code: string;
  /** The speaker's Assignment in its own project, full (`FNKA-A-12`). */
  readonly assignment_id: string;
  readonly standing_mode: "office" | "ops";
  readonly employee_id: EmployeeId | null;
  /** The employee's name when posted; null for a nameless Assignment. */
  readonly employee_name: string | null;
  /** The speaker's own card this is about, full (`FNKA-C-5`). */
  readonly source_card_id?: string;
}
/** C-994: the "已编辑" marker of a comment. */
export interface CommentEdited {
  readonly revision: number;
  readonly at: Timestamp;
  readonly by: Author;
  /** Seq of the `comment_edited` event of this revision on the card stream. */
  readonly event_seq: number;
}
/** C-994: one version of a comment. */
export interface CommentRevision {
  readonly revision: number;
  readonly body: string;
  readonly mentions: readonly string[];
  readonly author: Author;
  readonly created_at: Timestamp;
  /** The event that published this version (`comment_posted` or `comment_edited`). */
  readonly event_id?: EventId;
}
export interface DeliverySubject {
  readonly kind: "git_head" | "artifact_sha256" | "doc_version";
  readonly value: string;
}
export interface DeliveryEvidence {
  readonly kind: "commit" | "diff" | "test" | "attachment";
  readonly details: JsonValue;
}
export interface Delivery {
  /** Host-generated completion sources; run_id remains the primary product's provenance. */
  readonly system_completion?: {
    readonly version: 1;
    readonly binding: string;
    readonly products: readonly {
      readonly delivery_id: DeliveryId;
      readonly subject: DeliverySubject;
      readonly plain_summary: PlainSummary | null;
      readonly summary: string;
      readonly known_gaps: Delivery["known_gaps"];
    }[];
    readonly reviews: readonly {
      readonly review_id: ReviewId;
      readonly delivery_id: DeliveryId;
      readonly work_item_id: WorkItemId;
      readonly target_sha: string;
      readonly kind: Review["kind"];
      readonly issues: Review["issues"];
      readonly followup_card_id?: CardId;
      readonly attachments: Review["attachments"];
      readonly acceptance_evidence: readonly {
        readonly timeline_entry_id: string;
        readonly body: string;
      }[];
      readonly acceptance_evidence_missing: boolean;
    }[];
  };
  /** Host-only composite evidence; never accepted in tool parameters. */
  readonly test_review?: import("./test-review.js").TestReviewBinding;
  readonly id: DeliveryId;
  readonly work_item_id: WorkItemId;
  readonly run_id: RunId;
  readonly kind:
    | "code"
    | "design"
    | "doc"
    | "test_report"
    | "card_completion"
    | "other";
  readonly summary: string;
  readonly subject: DeliverySubject;
  readonly branch?: string;
  readonly pr_url?: string;
  readonly evidence: readonly DeliveryEvidence[];
  readonly test_results?: readonly {
    readonly command: string;
    readonly result: string;
  }[];
  readonly attachments: readonly AttachmentId[];
  readonly known_gaps: readonly {
    readonly description: string;
    readonly followup_card_id?: CardId;
    readonly precondition?: string;
  }[];
  readonly requested_verifiers: readonly WorkItemId[];
  /** C-202: required on card completions; carried into the merge confirmation. */
  readonly plain_summary?: PlainSummary;
  /** Control-plane provenance; never accepted from submit_delivery parameters. */
  readonly merge_conflict_event_id?: EventId;
  /** A1 recheck provenance, assigned only by the control plane. */
  readonly recheck_of?: DeliveryId;
  readonly supersedes?: DeliveryId;
  /** Host-controlled bindings to original, still-effective pass records. */
  readonly reused_reviews?: readonly ReviewId[];
  readonly status: DeliveryStatus;
}
export const REVIEW_IMPACTS = [
  "data_or_permission",
  "functional",
  "ux_only",
] as const;
export type ReviewImpact = (typeof REVIEW_IMPACTS)[number];
export const reviewImpactLabel: Readonly<Record<ReviewImpact, string>> = {
  data_or_permission: "数据或权限错误",
  functional: "功能错误",
  ux_only: "仅提示或体验",
};
export interface ReviewIssue {
  /** Server-owned ID of a shared must-fix on this delivery. */
  readonly finding_id?: string;
  /** Required for newly submitted must-fix issues; absent on legacy records. */
  readonly impact?: ReviewImpact;
  readonly severity: "critical" | "major" | "minor";
  readonly description: string;
  readonly must_fix: boolean;
  readonly pre_existing: boolean;
  readonly proof?: string;
  /** C-610: acceptance criterion, card invariant, pass condition or standing invariant. */
  readonly basis?: string;
  /** C-610: server-owned; a requested must-fix recorded as a non-blocking follow-up. */
  readonly follow_up?: { readonly reason: ReviewFollowUpReason };
}
export type ReviewFollowUpReason = "no_basis" | "guard" | "outside_checklist";
/** C-610: a finite, verifiable condition the next review checks. */
export interface PassCondition {
  readonly description: string;
  readonly basis: string;
}
/** C-618: a platform blocker the system can check, e.g. an unmerged platform card. */
export interface PlatformBlocker {
  readonly kind: "card_merged" | "deployment_ready";
  readonly target_id: string;
}
/** C-618: required acceptance evidence unobtainable only because of a platform blocker. */
export interface EvidencePending {
  readonly items: readonly PassCondition[];
  readonly blocker: PlatformBlocker;
}
export interface Review {
  /**
   * C-618: evidence pending on a platform blocker. Without a code must-fix the
   * review is a non-passing conditional that neither spends a round nor ends a
   * rejection streak.
   */
  readonly evidence_pending?: EvidencePending;
  /** C-618: version-bound evidence attachments that settled earlier pending evidence. */
  readonly evidence_attachments?: readonly AttachmentId[];
  /** C-618: why earlier pending evidence no longer applies to this version. */
  readonly evidence_not_applicable?: string;
  /** C-610: fixed on the second consecutive rejection; later reviews check only these. */
  readonly pass_conditions?: readonly PassCondition[];
  readonly rejection_category?: string;
  /** Historical quota fact, preserved even when a later lease expires. */
  readonly test_review?: import("./test-review.js").TestReviewBinding;
  readonly id: ReviewId;
  readonly delivery_id: DeliveryId;
  readonly target_sha: string;
  readonly work_item_id: WorkItemId;
  readonly run_id: RunId;
  readonly kind: "code" | "design" | "test" | "replay" | "product" | "user";
  readonly issues: readonly ReviewIssue[];
  readonly verdict: ReviewVerdict;
  readonly blocking: boolean;
  readonly recheck_required: boolean;
  readonly followup_card_id?: CardId;
  readonly withdrawn?: {
    readonly at: string;
    readonly rationale: string;
    /** C-769: who voided a rejection (its reviewer or PM Ops). */
    readonly by?: Author;
    /** C-769: the evidence that arrived after the reviewer started reading. */
    readonly late_evidence?: readonly AttachmentId[];
  };
  /**
   * C-769: evidence that arrived after the review Run started and that the
   * reviewer confirmed having checked before rejecting.
   */
  readonly evidence_seen?: readonly AttachmentId[];
  /** Captured by submitReview; legacy records without proof cannot be reused. */
  readonly reuse_basis?: {
    readonly context: string;
    readonly assignment_id: AssignmentId;
  };
  /** Eligibility never revives after requirements or identities change back. */
  readonly reuse_invalidated_at?: Timestamp;
  readonly attachments: readonly AttachmentId[];
  /**
   * Q-336 (a): an independent reviewer's UI screenshot conclusion (light,
   * dark, 390px). Projected to the "截图核对" pre-merge check only while the
   * project's `enable_reviewer_browser` switch is on.
   */
  readonly screenshot_check?: "passed" | "failed";
  /**
   * C-1111: PM's acceptance of an experiment report names the option the
   * owner's review recommends, with one sentence why.
   */
  readonly experiment_recommendation?: {
    readonly option: string;
    readonly reason: string;
  };
}
export interface ReviewView extends Review {
  readonly stale: boolean;
}
export interface MergeDecisionEvidence {
  readonly decision_id: DecisionId;
  readonly option: string;
  readonly completion_id: DeliveryId;
  readonly delivery_id: DeliveryId;
  readonly target_sha: string;
  /** PM's mapping from the selected behavior to this delivery's files/behavior. */
  readonly evidence: string;
}
export interface HumanDecidedMergeBasis {
  readonly entries: readonly (MergeDecisionEvidence & {
    readonly decision_version: string;
  })[];
  readonly preference_version: string;
}
export interface DecisionResolution {
  readonly human_decided_merge_basis?: HumanDecidedMergeBasis;
  /** C-301: server-recorded version consuming an independent review grant. */
  readonly review_limit_target?: {
    readonly delivery_id: DeliveryId;
    readonly subject: Delivery["subject"];
  };
  /**
   * C-768: optional verifiers still open that the human's own merge
   * confirmation waived, observed in its transaction.
   */
  readonly waived_verifiers?: readonly {
    readonly id: WorkItemId;
    readonly title: string;
  }[];
  /** Q-440: human-only override, including the blockers observed in its transaction. */
  readonly merge_override?: {
    readonly reason: string;
    readonly blockers: readonly string[];
  };
  readonly option: string;
  readonly rationale: string;
  readonly resolved_by: Author;
  readonly via:
    | "needs_you"
    | "pm_office_chat"
    | "external"
    | "delegated"
    | "system_rule";
  readonly raw_quote: string;
  readonly via_chain: readonly Author[];
  readonly external_ref?: string;
  readonly batch?: string;
  readonly proxy_authority?: string;
  /** Notice shown to the human after a delegated resolution (§7.4). */
  readonly notice?: string;
  /** The human answered a confirmation PM Ops still held (§7.4). */
  readonly taken_over_from?: "role:pm" | "system";
  /** C-192: the human submitted the raiser's suggestion with one click. */
  readonly via_suggestion?: true;
  /** C-617 / Q-1198: the owner's answer cited as evidence for PM's decision. */
  readonly owner_record?: OwnerEvidence;
  /**
   * C-987 (ADR 0013 §7.2): PM Office recorded a person's answer from this
   * comment; `resolved_by` is the comment's author.
   */
  readonly source_entry_id?: TimelineEntryId;
  /** C-899: same-card files the decider gave as the basis of this answer. */
  readonly attachments?: readonly AttachmentId[];
  readonly at: Timestamp;
}
/**
 * C-617 / Q-1198: the owner's own timeline comment cited as evidence, with
 * source and time. The resolution (answer, rationale, resolved_by) stays the
 * deciding PM's; this record grants no authority.
 */
export interface OwnerEvidence {
  /** C-987: the comment's author; `human` only on records before C-987. */
  readonly author: "human" | HumanAuthor;
  readonly card_id: CardId;
  readonly timeline_entry_id: TimelineEntryId;
  /** The comment body, copied verbatim by the control plane. */
  readonly quote: string;
  readonly at: Timestamp;
  readonly attachment_id?: AttachmentId;
}
/**
 * C-1077: PM Office (or the owner) carried out an owner's free-text "其他"
 * on a completion review as one of its preset options, quoting the words it
 * rests on. A later reading revises an earlier one; both stay on record.
 */
export interface OtherAnswerReadingEntry {
  readonly option: string;
  /** How the words were read. */
  readonly note: string;
  /** The owner's words the reading rests on, copied by the control plane. */
  readonly raw_quote: string;
  /** The owner's later comment it rests on, when not the "其他" answer itself. */
  readonly source_entry_id?: TimelineEntryId;
  readonly by: Author;
  readonly at: Timestamp;
}
export interface OtherAnswerReading extends OtherAnswerReadingEntry {
  readonly previous?: readonly OtherAnswerReadingEntry[];
}
/**
 * C-192: the raiser's (or escalating PM's) suggested answer, shown to the
 * human with a one-click "按建议处理". `basis` fingerprints the card state it
 * was written against (deliveries, merge check, pre-merge checks); once that
 * changes the suggestion reads as stale and cannot be applied in one click.
 */
export interface DecisionSuggestion {
  /** Monotonic suggestion revision; legacy records read as version zero. */
  readonly version?: number;
  readonly option: string;
  readonly rationale: string;
  /** Prefilled return reason; only when `option` is `request_changes`. */
  readonly return_reason?: string;
  readonly by: Author;
  readonly at: Timestamp;
  readonly basis: string;
  /** C-303: per-card event high water marks, captured in the write transaction. */
  readonly evidence_baseline?: Readonly<Record<string, number>>;
  /** Durable reminder budget; survives refreshes and host restarts. */
  readonly progress_notice?: {
    readonly at: Timestamp;
    readonly event_ids: readonly string[];
  };
}
/**
 * C-202: plain-language summary shown above everything else on a decision
 * handed to the human (and written by producers on completion requests).
 * No internal IDs, commit hashes or interface names; `risk` is "无" when none.
 */
export interface PlainSummary {
  readonly changed: string;
  readonly impact: string;
  readonly risk: string;
}
/** C-753: why only the owner may decide, and the rule or words it rests on. */
export interface OwnerRequiredDeclaration {
  readonly reason: string;
  readonly basis: string;
  readonly declared_by: AssignmentId;
  readonly declared_at: Timestamp;
}
export interface ReviewPauseInput {
  readonly owner: AssignmentId;
  readonly confirmers: readonly AssignmentId[];
  readonly next_step: string;
  readonly review_at?: Timestamp;
}
export interface ReviewPause extends ReviewPauseInput {
  readonly repair_target?: {
    readonly delivery_id: DeliveryId;
    readonly target_sha: string;
  };
  readonly review_at: Timestamp;
  readonly period_ms: number;
  readonly proposal?: TimelineEntryId;
  readonly confirmations: readonly {
    readonly by: AssignmentId;
    readonly entry: TimelineEntryId;
  }[];
  readonly ops_reminded_at?: Timestamp;
  readonly office_reminded_at?: Timestamp;
}
interface DecisionFields {
  readonly review_pause?: ReviewPause;
  /** Control-plane binding for a consecutive-rejection decision (absent on legacy questions). */
  readonly review_intervention?: {
    readonly review_id: ReviewId;
    readonly producer_id: WorkItemId;
    readonly proposal?: TimelineEntryId;
    readonly confirmation?: TimelineEntryId;
  };
  /** System attribution: the sole personal-confirmation reason was this source. */
  readonly source_human_reason?: {
    readonly decision_id: DecisionId;
    readonly reason: string;
  };
  /** Confirming source irrelevance must not waive another existing human handoff. */
  readonly source_unrelated_human_required?: true;
  /** PM proposal only; human consent is a separate, card-bound audit event. */
  readonly source_unrelated_suggestion?: {
    readonly card_id: CardId;
    readonly source_decision_id: DecisionId;
    readonly version: number;
    readonly rationale: string;
    readonly by: Author;
    readonly at: Timestamp;
    readonly source_basis: string;
    readonly basis: string;
  };
  /** C-384: author/reviewer questions require PM triage, not extra authority. */
  readonly pm_triage?: true;
  /** Same-card/category human handoff; each source decision remains independently actionable. */
  readonly handoff_group?: string;
  /** Q-659: immutable control-plane evidence for a human-only rework request. */
  readonly rework_target?: {
    readonly work_item_id: WorkItemId;
    readonly delivery_id: DeliveryId;
    readonly target_sha: string;
    readonly review_id: ReviewId;
    readonly withdrawal_event_id: EventId;
    readonly basis: string;
  };
  /** C-310: PM semantic mapping, bound to host inventories and the current completion. */
  readonly role_rule_basis?: import("./role-rule.js").RoleRuleBasis;
  readonly id: DecisionId;
  readonly key: DecisionId;
  readonly card_id?: CardId;
  readonly raised_by: Author;
  /** Set by the control plane, never by request_decision parameters. */
  readonly trigger?:
    | "review_limit"
    | "merge_confirmation"
    | "worktree_cleanup"
    | "completion_review"
    | "accepted_delivery_rework"
    | "held_assignment_resume";
  /**
   * C-732: the pause a `held_assignment_resume` question is about (its
   * `assignment_stopped` event). Set by the control plane only.
   */
  readonly held_pause?: {
    readonly event_id: EventId;
    readonly by: Author;
    readonly at: Timestamp;
  };
  /** Scope explicitly authorized by a shared review-limit decision. Only matching rejections consume it. */
  readonly review_limit_group?: {
    readonly delivery_id: DeliveryId;
    readonly target_sha: string;
    readonly finding_ids: readonly string[];
    readonly candidate_items: readonly WorkItemId[];
  };
  /** Control-plane cleanup target; not writable by request_decision. */
  readonly assignment_id?: AssignmentId;
  readonly category?: DecisionCategory;
  /** Persisted policy evidence for decisions assigned to PM Ops. */
  readonly delegation_authority?: string;
  /**
   * Human-only decision: set when PM Ops hands a merge confirmation to the
   * human (disables auto-merge), or by the system on a template's human
   * completion review, or explicitly requested by a raiser. Such decisions
   * are never delegated to PM Ops, regardless of who raised them.
   */
  readonly human_required_reason?: string;
  /**
   * C-753: PM Office or PM Ops declared, with a reason and its basis (project
   * rule, acceptance criterion or the owner's own words), that only the owner
   * may decide. Such a question skips category delegation and goes straight
   * to the owner. Set by request_decision only; audit lives on the
   * decision_requested event.
   */
  readonly owner_required?: OwnerRequiredDeclaration;
  /**
   * C-167: `false` only when the raiser marked a D12 decision as unrelated to
   * the merge content of its cards (no produce work item, no approval
   * target). Only a human raiser may set it; such a decision does not make
   * those cards' merge confirmations human-only. Absent means "related" (the
   * conservative default).
   */
  readonly merge_related?: false;
  readonly question: string;
  readonly context: string;
  readonly options: readonly {
    readonly key: string;
    readonly description: string;
    readonly impact: string;
  }[];
  readonly recommended: string;
  /** C-192: optional suggestion; absent keeps the decision UI unchanged. */
  readonly suggestion?: DecisionSuggestion;
  /**
   * C-202: required on every decision handed to the human from now on;
   * absent on older decisions, which keep showing `context` as before.
   */
  readonly plain_summary?: PlainSummary;
  readonly latest_by?: Timestamp;
  readonly preconditions?: readonly string[];
  readonly affected_cards: readonly CardId[];
  readonly affected_work_items: readonly WorkItemId[];
  /**
   * Existing card attachments shown with the question, in display order (§6).
   * Absent when the decision references none.
   */
  readonly attachment_ids?: readonly AttachmentId[];
  /**
   * C-809: how many more attachments the system would have shown but left
   * out at the per-decision limit. Absent when none were left out and on
   * decisions raised before C-809 (never backfilled).
   */
  readonly attachments_omitted?: number;
  /**
   * C-809: the card's acceptance criteria when a human completion review was
   * raised, so later edits do not change what was approved. Absent on other
   * decisions and on older completion reviews (never backfilled).
   */
  readonly acceptance_criteria_snapshot?: readonly string[];
  /**
   * C-1111: an experiment version's owner review: what the version changed
   * and why `recommended` is what it is. Absent on other decisions and on
   * older experiment reviews.
   */
  readonly experiment_review?: ExperimentReviewFacts;
  readonly blocking: boolean;
  readonly decider: Decider;
  readonly doc_refs: readonly {
    readonly path: string;
    readonly commit: string;
    readonly anchor: string;
  }[];
  readonly status: DecisionStatus;
  readonly resolution?: DecisionResolution;
  /**
   * C-1077: how the owner's "其他" on a completion review was carried out;
   * the latest reading first, earlier ones (withdrawn or revised) after.
   */
  readonly other_reading?: OtherAnswerReading;
  /** Explicit merge hold; retained independently of the decision authority. */
  readonly snooze?: {
    readonly reason: string;
    readonly until: Timestamp;
    readonly at: Timestamp;
    readonly by: Author;
  };
  readonly amends?: DecisionId;
  readonly superseded_by?: DecisionId;
  /** C-212: human decisions only; defers when the question is shown. */
  readonly ready_when?: ReadyCondition;
}
export type Decision = DecisionFields &
  (
    | { readonly kind: "choose" }
    | {
        readonly kind: "approve";
        readonly target:
          | { readonly delivery_id: DeliveryId }
          | { readonly subject: DeliverySubject };
      }
  );
/**
 * C-212: when a Needs You item may be shown. The item exists (and holds any
 * merge it blocks) from the start; the condition only defers when it appears.
 */
export type ReadyCondition =
  | {
      readonly kind: "card_delivery";
      readonly card_id: CardId;
      /** The card's newest delivery when the condition was set, if any. */
      readonly after?: DeliveryId;
    }
  | { readonly kind: "card_merged"; readonly card_id: CardId }
  | { readonly kind: "manual" };
export interface ReadyRelease {
  readonly at: Timestamp;
  readonly by: Author;
  readonly reason: string;
}
export type ActionCommand = {
  readonly target: string;
  readonly login: string;
  readonly command: string;
  readonly expected_output: string;
  readonly on_failure: string;
};
export interface HelperCheckResult {
  readonly status: "passed" | "failed";
  readonly failed_steps: readonly string[];
}
export type HumanActionExecutor = "owner" | "operator";
/**
 * C-760: one change between "holds the merge" and "post-merge follow-up",
 * kept on the action as its audit trail (who, when, why, which decision).
 */
export interface HumanActionMergeBlockingChange {
  readonly at: Timestamp;
  readonly by: Author;
  readonly blocks_merge: boolean;
  readonly prerequisite?: "credential" | "external_account";
  readonly previous_blocks_merge: boolean;
  readonly previous_prerequisite?: "credential" | "external_account";
  readonly reason: string;
  /** The human decision this change carries out, if any. */
  readonly decision_id?: DecisionId;
  /** The human's words recorded on that decision. */
  readonly raw_quote?: string;
  /** direct: the dedicated command; triage: PM rewrite; merge_override: "仍要合并". */
  readonly via: "direct" | "triage" | "merge_override";
}
export interface HumanActionHandoff {
  readonly terminal?: ActionCommand;
  readonly title: string;
  /** C-212: one plain line saying what the reader has to do. */
  readonly todo?: string;
  readonly summary: string;
  readonly why_human: string;
  readonly instructions: string;
  readonly expected_outcome: string;
  readonly expected_return: string;
  readonly rewritten_by: Author;
  readonly rewritten_at: Timestamp;
}
export interface DeviceEnablementPrompt {
  readonly machine_id: MachineId;
  readonly type: string;
  readonly device_id: string;
  readonly label: string;
  readonly model?: string;
  /** Projects registering the machine: the choices. */
  readonly projects: readonly string[];
  /** Set only when the machine serves exactly one project. */
  readonly preselected?: string;
  /** C-832: the projects a person already chose (initializing or failed). */
  readonly chosen?: readonly string[];
  /** The provider's fixed initialization steps (titles). */
  readonly steps: readonly string[];
  readonly phase: "pending" | "initializing" | "failed";
  readonly failure?: string;
}
/**
 * C-890: a one-click result for an action whose result is only a
 * confirmation. Completing with `key` records `text` as the result.
 */
export interface HumanActionQuickResult {
  readonly key: string;
  readonly label: string;
  readonly text: string;
}
export interface HumanAction {
  readonly terminal?: ActionCommand;
  /** Host-authored only. Never derive a check target from display text. */
  readonly helper_upgrade?: {
    readonly machine_id: MachineId;
    /** Null until the host has a matching project/worker binding. */
    readonly binding: string | null;
  };
  /**
   * C-817: host-authored enable prompt for a newly discovered external
   * device. Only the system writes it; the person answers through the
   * human-only machine device endpoint, never by completing the action.
   */
  readonly device_enablement?: DeviceEnablementPrompt;
  readonly helper_checks?: {
    readonly worker: HelperCheckResult;
    readonly machine: HelperCheckResult;
    readonly at: Timestamp;
  };
  readonly id: HumanActionId;
  readonly key: HumanActionId;
  readonly card_id?: CardId;
  readonly requested_by: Author;
  readonly category?: DecisionCategory;
  readonly instructions: string;
  readonly why_human: string;
  readonly expected_return: string;
  readonly triage?: "pm_ops" | "human" | "host";
  /**
   * C-212: who performs a host action. `external` (an operator outside the
   * host_ops role, e.g. an external PM Office) never wakes host_ops; absent
   * means host_ops.
   */
  readonly host_operator?: "external" | "host_ops";
  /**
   * C-742: who has to perform the action. `operator` is the host operator
   * (the project's external PM Office identity or an operator-marked human
   * CLI); the owner is never pushed, counted or allowed to complete it.
   * Absent means `owner`.
   */
  readonly executor?: HumanActionExecutor;
  /** Explicit internal read-only diagnostic; absent on ordinary host handoffs. */
  readonly host_diagnostic?: true;
  /** Exact handoff owner (external Office, internal host ops, or fallback PM Ops). */
  readonly host_assignment_id?: AssignmentId;
  readonly cancellation?: {
    readonly reason: string;
    readonly by: Author;
    readonly at: Timestamp;
    readonly source:
      | "human"
      | "card_cancelled"
      | "supervisor_rechecked"
      | "worker_helper_superseded"
      /** C-807: the host's storage CORS recheck passed. */
      | "storage_rechecked"
      /** C-817: the machine check settled a device to-do. */
      | "device_rechecked"
      /** C-1041: the host's GitHub App coverage recheck passed. */
      | "github_app_rechecked";
  };
  readonly triage_rationale?: string;
  readonly ready_when?: ReadyCondition;
  readonly ready_released?: ReadyRelease;
  /** PM-authored presentation; the request fields above remain intact. */
  readonly handoff?: HumanActionHandoff;
  readonly due?: Timestamp;
  readonly blocked_work_items: readonly WorkItemId[];
  /**
   * C-112: holds the card's merge even without blocked work items. Absent or
   * false means a read-only escalation that leaves the merge alone.
   */
  readonly blocks_merge?: boolean;
  /** Only credential or external-account preparation can hold a merge. */
  readonly prerequisite?: "credential" | "external_account";
  readonly follow_up_work_items?: readonly WorkItemId[];
  /** C-760: merge-blocking reclassifications, oldest first. */
  readonly merge_blocking_changes?: readonly HumanActionMergeBlockingChange[];
  /** C-890: at most four quick results; absent means free text only. */
  readonly quick_results?: readonly HumanActionQuickResult[];
  readonly status: HumanActionStatus;
  readonly result?: {
    readonly conclusion?: "exited" | "false_alarm" | "unconfirmed";
    readonly text: string;
    /** C-890: the quick result key chosen; `text` is that option's text. */
    readonly option?: string;
    readonly attachments: readonly AttachmentId[];
    readonly at: Timestamp;
  };
}
export interface Event {
  readonly id: EventId;
  readonly card_id?: CardId;
  readonly seq: number;
  readonly type: string;
  readonly actor: Actor;
  readonly payload: JsonValue;
  readonly created_at: Timestamp;
}
export interface Cursor {
  readonly assignment_id: AssignmentId;
  readonly card_id: CardId;
  readonly acked_seq: number;
}
export interface Machine {
  readonly id: MachineId;
  readonly label: string;
  readonly herdr_machine: string;
  readonly os: string;
  readonly arch: string;
  readonly tags: readonly string[];
  readonly max_assignments: number;
  readonly status: MachineStatus;
  readonly last_seen: Timestamp;
}
export interface StreamedArtifact {
  readonly blob_id: string;
  readonly run_id: RunId;
  readonly created_at: Timestamp;
  /**
   * C-809: the file starts with the signature of its declared bitmap type
   * (PNG, JPEG, GIF, WebP or AVIF) and fits the inline attachment size, so
   * pages may show it like an ordinary upload. `false` or absent means
   * download only. C-819: streams uploaded before C-809 get the same verdict
   * from the host's startup backfill (`false` when the file does not match);
   * absent remains only where the file was not readable on the host.
   */
  readonly inline_image?: boolean;
  readonly expired?: {
    readonly at: Timestamp;
    readonly reason: "age" | "capacity";
  };
}
/**
 * C-683: what the uploader measured about a video (the Workbench's browser,
 * or an Agent); the host never decodes it. Every field is optional.
 */
export interface VideoMetadata {
  readonly duration_seconds?: number;
  readonly width?: number;
  readonly height?: number;
  readonly video_codec?: string;
  readonly audio_codec?: string;
}
export interface VideoInfo extends VideoMetadata {
  /** Cover frame (JPEG) made by the uploader's browser, stored by digest. */
  readonly poster_sha256?: string;
  readonly poster_size?: number;
}
/**
 * C-967: what the uploader measured about an audio file (the Workbench's
 * browser, or an Agent); the host never decodes it. Every field is optional.
 */
export interface AudioMetadata {
  readonly duration_seconds?: number;
  /** Samples per second, e.g. 44100. */
  readonly sample_rate?: number;
  readonly channels?: number;
}
/**
 * Where an attachment hangs. C-899: a human may upload a file to a pending
 * decision or open human action first, then name it when answering.
 */
export type AttachmentTargetRef =
  | { readonly kind: "timeline_entry"; readonly id: TimelineEntryId }
  | { readonly kind: "delivery"; readonly id: DeliveryId }
  | { readonly kind: "decision"; readonly id: DecisionId }
  | { readonly kind: "human_action"; readonly id: HumanActionId };
interface AttachmentFields {
  readonly streamed_artifact?: StreamedArtifact;
  /** C-683: video attachments only. */
  readonly video?: VideoInfo;
  /** C-967: audio attachments only. */
  readonly audio?: AudioMetadata;
  /**
   * C-925: an Android package (APK) only: the native ABIs of its
   * `lib/<abi>/` entries, read by the host at upload; empty when it has no
   * native library. Absent for other files and for uploads before C-925.
   */
  readonly android_abis?: readonly string[];
  readonly id: AttachmentId;
  /** Display metadata only; storage is addressed by sha256. */
  readonly original_filename?: string;
  readonly note?: string;
  readonly sha256: string;
  readonly mime: string;
  readonly size: number;
  readonly card_id: CardId;
  readonly uploaded_by: Author;
  readonly storage_path: string;
  readonly attach_to: AttachmentTargetRef;
  readonly supersedes?: AttachmentId;
  /**
   * C-615: the N of `attachment-new-N` this file fills in the body of the
   * comment it is attached to (only that comment's author sets it, once per
   * N). Reads resolve the placeholder by this, not by upload order.
   */
  readonly ref_slot?: number;
}
export type Attachment = AttachmentFields &
  (
    | { readonly kind: "artifact"; readonly basis: DecisionId }
    | { readonly kind: "evidence"; readonly basis?: DecisionId }
  );
export type AttachmentView = Attachment & {
  readonly approval_status: ApprovalStatus;
};
