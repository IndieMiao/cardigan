import type { EmployeeRepository } from "./employee.js";
import type {
  Assignment,
  Attachment,
  Card,
  Cursor,
  Decision,
  Delivery,
  DeliveryEvidence,
  DeliverySubject,
  Event,
  HumanAction,
  Machine,
  Review,
  RoleReference,
  Run,
  TimelineEntry,
  WorkItem,
} from "./entities.js";
import type { Result } from "./errors.js";
import type { GitFileChange } from "./git-port.js";
import type {
  AssignmentId,
  AttachmentId,
  CardId,
  DecisionId,
  DeliveryId,
  EventId,
  HumanActionId,
  Id,
  MachineId,
  ProjectId,
  ReadableIdKind,
  ReviewId,
  RunId,
  TimelineEntryId,
  WorkItemId,
} from "./ids.js";
import type { ProjectPreferences } from "./preferences.js";
import type { CardTemplate } from "./templates.js";

export type { Clock } from "./clock.js";
// Implementations allocate within the same transaction as the entity changes.
export interface IdAllocator {
  next<K extends ReadableIdKind>(project_id: ProjectId, kind: K): Id<K>;
  nextTimelineEntryId(project_id: ProjectId, card_id: CardId): TimelineEntryId;
  nextEventId(): EventId;
  nextEventSequence(project_id: ProjectId, card_id?: CardId): number;
  nextAttachmentId(project_id: ProjectId): AttachmentId;
}
/**
 * C-946: what the host read from an experiment producer's detached worktree
 * when a report was delivered. `ref` and the patch exist only when the
 * worktree's commit has new commits on top of the start point.
 */
export interface ExperimentCapture {
  /** The Assignment's start commit (its recorded base). */
  readonly start_sha: string;
  /** The worktree's current commit. */
  readonly head_sha: string;
  /** Commits in start..head. */
  readonly commits: number;
  /** Central ref the head is pinned at, `refs/cardigan/experiments/<card>/<item>`. */
  readonly ref?: string;
  /** Tracked files had uncommitted changes, which the capture leaves out. */
  readonly uncommitted_changes?: boolean;
  /** The start..head patch; absent without new commits or when too large. */
  readonly patch?: {
    readonly sha256: string;
    readonly content: Uint8Array;
  };
  readonly patch_omitted?: "too_large";
  /**
   * C-1111: the files start..head changes. `files` keeps at most
   * `EXPERIMENT_CHANGE_LIST_LIMIT` of `file_count`. Absent when the
   * host could not list them.
   */
  readonly changes?: {
    readonly file_count: number;
    readonly files: readonly GitFileChange[];
  };
}
export interface DeliveryVerifier {
  verify(
    subject: DeliverySubject,
    assignment: Assignment,
    previous?: Delivery,
  ): Promise<Result<readonly DeliveryEvidence[]>>;
  /**
   * C-946: pin an experiment producer's worktree commit. Undefined (not an
   * error) when the Assignment has no worktree to read.
   */
  captureExperiment?(input: {
    readonly assignment: Assignment;
    readonly card_id: CardId;
    readonly work_item_id: WorkItemId;
    /**
     * C-1088: the previous report's commit; the new one must descend from
     * it, so every version continues the last one.
     */
    readonly previous_head_sha?: string;
    /**
     * C-1088: the first report's start. A later producer's worktree starts
     * at the previous version, but its count and patch still run from here.
     */
    readonly origin_sha?: string;
  }): Promise<Result<ExperimentCapture | undefined>>;
}
export interface AttachmentStore {
  put(
    sha256: string,
    content: Uint8Array,
  ): Promise<{ readonly storage_path: string }>;
  get(sha256: string): Promise<Uint8Array | undefined>;
}
// IDs are project-local, including entities without a card_id (standing/project scope).
export interface Repository<Entity, Key> {
  get(project_id: ProjectId, key: Key): Entity | undefined;
  list(project_id: ProjectId): readonly Entity[];
  put(project_id: ProjectId, entity: Entity): void;
}
export interface EventRepository {
  append(project_id: ProjectId, event: Event): void;
  // An absent card selects the project-level stream, not all card streams.
  listAfter(
    project_id: ProjectId,
    card_id: CardId | undefined,
    since_seq: number,
  ): readonly Event[];
}
export interface Repositories {
  readonly project_preferences: Repository<ProjectPreferences, ProjectId>;
  readonly card_templates: Repository<
    CardTemplate,
    Pick<CardTemplate, "id" | "version">
  >;
  readonly cards: Repository<Card, CardId>;
  readonly work_items: Repository<WorkItem, WorkItemId>;
  readonly assignments: Repository<Assignment, AssignmentId>;
  readonly runs: Repository<Run, RunId>;
  readonly timeline: Repository<TimelineEntry, TimelineEntryId>;
  readonly deliveries: Repository<Delivery, DeliveryId>;
  readonly reviews: Repository<Review, ReviewId>;
  readonly decisions: Repository<Decision, DecisionId>;
  readonly human_actions: Repository<HumanAction, HumanActionId>;
  readonly attachments: Repository<Attachment, AttachmentId>;
  readonly roles: Repository<
    RoleReference,
    Pick<RoleReference, "role_id" | "role_version">
  >;
  readonly machines: Repository<Machine, MachineId>;
  readonly cursors: Repository<
    Cursor,
    Pick<Cursor, "assignment_id" | "card_id">
  >;
  readonly events: EventRepository;
}
/** Trusted write-transaction proof: neither startup intent nor unreleased physical hold. */
export type UnreservedAssignment = (
  project: ProjectId,
  assignment: AssignmentId,
) => boolean;
export interface TransactionContext extends Repositories {
  readonly unreservedAssignment?: UnreservedAssignment;
  /** Read-only host deployment records of a SHA in the control plane's other projects. */
  readonly platformDeployments?: (
    project: ProjectId,
    sha: string,
  ) => readonly Event[];
  readonly read_machine_placement?: import("./machine-placement.js").ReadMachinePlacement;
  readonly test_review_trust?: import("./test-review.js").TestReviewTrust;
  readonly employees?: EmployeeRepository;
  readonly members?: import("./member.js").MemberRepository;
  readonly ids: IdAllocator;
}
export interface UnitOfWork {
  // Synchronous SQLite boundary. Do external verification/file IO before entering it.
  run<T>(operation: (transaction: TransactionContext) => T): T;
}
