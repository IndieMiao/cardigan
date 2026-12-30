import type { DatabaseSync } from "node:sqlite";
import type { EventStreams, HotStateHints } from "./command-events.js";
import type { SnapshotTransaction } from "./command-snapshots.js";
import { crossProjectBacklinks } from "./cross-project-links.js";
import { decodeEntity } from "./decode-entity.js";
import {
  createGlobalRepositories,
  type ReadGlobalRepositories,
} from "./employees.js";
import { ReadOnlyTransactionError } from "./read-only.js";
import { snapshotTables } from "./snapshot-migration.js";
import { prepare } from "./statements.js";

export { ReadOnlyTransactionError } from "./read-only.js";

import type {
  Assignment,
  AssignmentId,
  Attachment,
  AttachmentId,
  Card,
  CardId,
  CardTemplate,
  Cursor,
  Decision,
  DecisionId,
  Delivery,
  DeliveryId,
  Event,
  EventRepository,
  HumanAction,
  HumanActionId,
  Machine,
  MachineId,
  ProjectId,
  ProjectPreferences,
  Repositories,
  Repository,
  Review,
  ReviewId,
  RoleReference,
  Run,
  RunId,
  TimelineEntry,
  TimelineEntryId,
  WorkItem,
  WorkItemId,
} from "@cardigan/domain";

export type SqlValue = string | number | null;

/** A repository as seen from `uow.read`: reads only. */
export type ReadRepository<Entity, Key> = Pick<
  Repository<Entity, Key>,
  "get" | "list"
>;

export type ReadEventRepository = Pick<EventRepository, "listAfter"> & {
  /** Optional bulk history reader supplied by Store's transaction cache. */
  listStreams?(project: ProjectId): EventStreams;
};

/** Everything `uow.read` hands to its callback. */
export interface ReadRepositories extends ReadGlobalRepositories {
  /** Indexed sources only; the caller still applies its normal visibility policy. */
  readonly cardSources?: (
    project: ProjectId,
    card: CardId,
  ) => { timeline: TimelineEntry[]; attachments: Attachment[] };
  readonly projectMergeEvents?: (project: ProjectId) => Event[];
  readonly dependencyEvents?: (project: ProjectId) => Event[];
  /** C-1107: cards of other projects that link to this card. */
  readonly crossProjectBacklinks?: (
    project: ProjectId,
    card: CardId,
  ) => import("./cross-project-links.js").CrossProjectBacklink[];
  readonly platformDeployments?: (project: ProjectId, sha: string) => Event[];
  readonly test_review_trust?: import("@cardigan/domain").TestReviewTrust;
  readonly cachedCommandState?: SnapshotTransaction["state"];
  /** C-639: process-wide command state scope chosen when the Store opened. */
  readonly command_state_scope?: "full" | "hot" | "lean" | "slim";
  readonly hot_state_hints?: HotStateHints;
  readonly project_preferences: ReadRepository<ProjectPreferences, ProjectId>;
  readonly card_templates: ReadRepository<
    CardTemplate,
    Pick<CardTemplate, "id" | "version">
  >;
  readonly cards: ReadRepository<Card, CardId>;
  readonly work_items: ReadRepository<WorkItem, WorkItemId>;
  readonly assignments: ReadRepository<Assignment, AssignmentId>;
  readonly runs: ReadRepository<Run, RunId>;
  readonly timeline: ReadRepository<TimelineEntry, TimelineEntryId>;
  readonly deliveries: ReadRepository<Delivery, DeliveryId>;
  readonly reviews: ReadRepository<Review, ReviewId>;
  readonly decisions: ReadRepository<Decision, DecisionId>;
  readonly human_actions: ReadRepository<HumanAction, HumanActionId>;
  readonly attachments: ReadRepository<Attachment, AttachmentId>;
  readonly roles: ReadRepository<
    RoleReference,
    Pick<RoleReference, "role_id" | "role_version">
  >;
  readonly machines: ReadRepository<Machine, MachineId>;
  readonly cursors: ReadRepository<
    Cursor,
    Pick<Cursor, "assignment_id" | "card_id">
  >;
  readonly events: ReadEventRepository;
}

export interface TableSpec<Entity> {
  readonly table: string;
  /** Primary-key columns, in order, after project_id. */
  readonly key: readonly string[];
  /** Every stored column, in the order `values` returns them. */
  readonly columns: readonly string[];
  readonly values: (entity: Entity) => readonly SqlValue[];
}

const placeholders = (count: number): string =>
  Array.from({ length: count }, () => "?").join(", ");

/**
 * Repository over a table that keeps its key columns plus a `doc` column with
 * the canonical JSON entity.
 */
export function jsonRepository<Entity, Key>(
  db: DatabaseSync,
  spec: TableSpec<Entity>,
  mode: "read" | "write" = "write",
): Repository<Entity, Key> {
  const keyMatch = spec.key.map((column) => `${column} = ?`).join(" AND ");
  const selectByKey = prepare(
    db,
    `SELECT doc FROM ${spec.table} WHERE project_id = ? AND ${keyMatch}`,
  );
  const selectAll = prepare(
    db,
    `SELECT doc FROM ${spec.table} WHERE project_id = ?`,
  );
  const stored = spec.columns
    .filter((column) => !spec.key.includes(column))
    .concat("doc");
  const updates = stored
    .map((column) => `${column} = excluded.${column}`)
    .join(", ");
  // C-907: an identical row is left alone, so the snapshot triggers do not
  // advance `command_versions` (or the change feed) for a write that changes
  // nothing.
  const changed = stored
    .map((column) => `${spec.table}.${column} IS NOT excluded.${column}`)
    .join(" OR ");
  const upsert =
    mode === "write"
      ? prepare(
          db,
          `INSERT INTO ${spec.table} (project_id, ${spec.columns.join(", ")}, doc) ` +
            `VALUES (?, ${placeholders(spec.columns.length)}, ?) ` +
            `ON CONFLICT (project_id, ${spec.key.join(", ")}) DO UPDATE SET ${updates} WHERE ${changed}`,
        )
      : undefined;

  const decode = (row: unknown): Entity =>
    decodeEntity(spec.table, (row as { doc: string }).doc) as Entity;

  return {
    get: (project_id, key) => {
      const row = selectByKey.get(project_id, ...keyColumns(key, spec.key));
      return row === undefined ? undefined : decode(row);
    },
    list: (project_id) => selectAll.all(project_id).map(decode),
    put: (project_id, entity) => {
      if (upsert === undefined) {
        throw new ReadOnlyTransactionError(`${spec.table}.put`);
      }
      upsert.run(project_id, ...spec.values(entity), JSON.stringify(entity));
    },
  };
}

/**
 * Key values in column order. The domain key is either a primitive or an
 * object of the key columns; `undefined` marks a missing key column, which
 * SQLite stores as NULL (and never matches another row).
 */
function keyColumns(
  key: unknown,
  columns: readonly string[],
): readonly SqlValue[] {
  if (typeof key === "string" || typeof key === "number" || key === null) {
    return [key];
  }
  const record = key as Record<string, unknown>;
  return columns.map((column) => {
    const value = record[column];
    return typeof value === "string" || typeof value === "number"
      ? value
      : null;
  });
}

/** Event store: per-stream monotonic seq, enforced by a unique index. */
export function eventRepository(
  db: DatabaseSync,
  mode: "read" | "write" = "write",
): EventRepository {
  const insert =
    mode === "write"
      ? prepare(
          db,
          "INSERT INTO events (project_id, id, card_id, stream, seq, type, doc) " +
            "VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
      : undefined;
  const after = prepare(
    db,
    "SELECT doc FROM events WHERE project_id = ? AND stream = ? AND seq > ? ORDER BY seq",
  );

  return {
    append: (project_id, event) => {
      if (insert === undefined) {
        throw new ReadOnlyTransactionError("events.append");
      }
      insert.run(
        project_id,
        event.id,
        event.card_id ?? null,
        event.card_id ?? "",
        event.seq,
        event.type,
        JSON.stringify(event),
      );
    },
    listAfter: (project_id, card_id, since_seq) =>
      after
        .all(project_id, card_id ?? "", since_seq)
        .map((row) => JSON.parse((row as { doc: string }).doc) as Event),
  };
}

const cardSpec: TableSpec<Card> = {
  table: "cards",
  key: ["id"],
  columns: ["id"],
  values: (card) => [card.id],
};
const workItemSpec: TableSpec<WorkItem> = {
  table: "work_items",
  key: ["id"],
  columns: ["id", "card_id"],
  values: (item) => [item.id, item.card_id],
};
const assignmentSpec: TableSpec<Assignment> = {
  table: "assignments",
  key: ["id"],
  columns: ["id", "machine_id", "mcp_token_id"],
  values: (assignment) => [
    assignment.id,
    assignment.machine_id,
    assignment.mcp_token_id,
  ],
};
const runSpec: TableSpec<Run> = {
  table: "runs",
  key: ["id"],
  columns: ["id", "assignment_id", "trigger_event_id"],
  values: (run) => [run.id, run.assignment_id, run.trigger_event_id],
};
const timelineSpec: TableSpec<TimelineEntry> = {
  table: "timeline",
  key: ["id"],
  columns: ["id", "card_id", "event_seq"],
  values: (entry) => [entry.id, entry.card_id, entry.event_seq],
};
const deliverySpec: TableSpec<Delivery> = {
  table: "deliveries",
  key: ["id"],
  columns: ["id", "work_item_id"],
  values: (delivery) => [delivery.id, delivery.work_item_id],
};
const reviewSpec: TableSpec<Review> = {
  table: "reviews",
  key: ["id"],
  columns: ["id", "delivery_id"],
  values: (review) => [review.id, review.delivery_id],
};
const decisionSpec: TableSpec<Decision> = {
  table: "decisions",
  key: ["id"],
  columns: ["id"],
  values: (decision) => [decision.id],
};
const humanActionSpec: TableSpec<HumanAction> = {
  table: "human_actions",
  key: ["id"],
  columns: ["id"],
  values: (action) => [action.id],
};
const attachmentSpec: TableSpec<Attachment> = {
  table: "attachments",
  key: ["id"],
  columns: ["id", "sha256"],
  values: (attachment) => [attachment.id, attachment.sha256],
};
const roleSpec: TableSpec<RoleReference> = {
  table: "roles",
  key: ["role_id", "role_version"],
  columns: ["role_id", "role_version"],
  values: (role) => [role.role_id, role.role_version],
};
const machineSpec: TableSpec<Machine> = {
  table: "machines",
  key: ["id"],
  columns: ["id"],
  values: (machine) => [machine.id],
};
const cursorSpec: TableSpec<Cursor> = {
  table: "cursors",
  key: ["assignment_id", "card_id"],
  columns: ["assignment_id", "card_id", "acked_seq"],
  values: (cursor) => [cursor.assignment_id, cursor.card_id, cursor.acked_seq],
};

/** Write-capable repositories of one connection (inside `uow.run`). */
export function createRepositories(
  db: DatabaseSync,
  snapshots?: SnapshotTransaction,
): Repositories {
  return snapshotRepositories(baseRepositories(db, "write"), snapshots);
}

/** Read-only repositories of one connection (inside `uow.read`). */
export function createReadRepositories(
  db: DatabaseSync,
  snapshots?: SnapshotTransaction,
): ReadRepositories {
  return {
    ...snapshotRepositories(baseRepositories(db, "read"), snapshots),
    ...createGlobalRepositories(db, "read", snapshots),
    crossProjectBacklinks: (project, card) =>
      crossProjectBacklinks(db, project, card),
    cardSources: (project, card) => ({
      timeline: prepare(
        db,
        "SELECT doc FROM timeline WHERE project_id = ? AND card_id = ? ORDER BY event_seq",
      )
        .all(project, card)
        .map((r) => JSON.parse(String(r.doc)) as TimelineEntry),
      attachments: prepare(
        db,
        "SELECT doc FROM attachments WHERE project_id = ? AND json_extract(doc, '$.card_id') = ? ORDER BY id",
      )
        .all(project, card)
        .map((r) => JSON.parse(String(r.doc)) as Attachment),
    }),
    projectMergeEvents: (project) =>
      prepare(
        db,
        "SELECT doc FROM events WHERE project_id = ? AND stream = '' AND (type = 'merge_queue_configured' OR type GLOB 'merge_batch_*') ORDER BY seq",
      )
        .all(project)
        .map((r) => JSON.parse(String(r.doc)) as Event),
    dependencyEvents: (project) => readCardDependencyEvents(db, project),
    platformDeployments: platformDeploymentReader(db),
  };
}

const repositories = new WeakMap<
  DatabaseSync,
  Partial<Record<"read" | "write", Repositories>>
>();
function baseRepositories(
  db: DatabaseSync,
  mode: "read" | "write",
): Repositories {
  let modes = repositories.get(db);
  if (!modes) {
    modes = {};
    repositories.set(db, modes);
  }
  const existing = modes[mode];
  if (existing) return existing;
  const created = create(db, mode);
  modes[mode] = created;
  return created;
}

/** Each transaction gets its own snapshot readers; prepared repositories are reusable. */
function snapshotRepositories(
  base: Repositories,
  snapshots?: SnapshotTransaction,
): Repositories {
  if (!snapshots) return base;
  return Object.fromEntries(
    Object.entries(base).map(([table, repository]) => {
      const keys = snapshotTables[table];
      return [
        table,
        keys && table !== "events"
          ? {
              ...repository,
              list: (project: ProjectId) =>
                snapshots.list(table, keys, project),
            }
          : repository,
      ];
    }),
  ) as unknown as Repositories;
}

/** Migrations may add repositories that were unavailable in an old schema. */
export function clearRepositoryCache(db: DatabaseSync): void {
  repositories.delete(db);
}

function create(db: DatabaseSync, mode: "read" | "write"): Repositories {
  return {
    project_preferences: preferenceRepository(db, mode),
    card_templates: templateRepository(db, mode),
    cards: jsonRepository<Card, CardId>(db, cardSpec, mode),
    work_items: jsonRepository<WorkItem, WorkItemId>(db, workItemSpec, mode),
    assignments: jsonRepository<Assignment, AssignmentId>(
      db,
      assignmentSpec,
      mode,
    ),
    runs: jsonRepository<Run, RunId>(db, runSpec, mode),
    timeline: jsonRepository<TimelineEntry, TimelineEntryId>(
      db,
      timelineSpec,
      mode,
    ),
    deliveries: jsonRepository<Delivery, DeliveryId>(db, deliverySpec, mode),
    reviews: jsonRepository<Review, ReviewId>(db, reviewSpec, mode),
    decisions: jsonRepository<Decision, DecisionId>(db, decisionSpec, mode),
    human_actions: jsonRepository<HumanAction, HumanActionId>(
      db,
      humanActionSpec,
      mode,
    ),
    attachments: jsonRepository<Attachment, AttachmentId>(
      db,
      attachmentSpec,
      mode,
    ),
    roles: jsonRepository<
      RoleReference,
      Pick<RoleReference, "role_id" | "role_version">
    >(db, roleSpec, mode),
    machines: jsonRepository<Machine, MachineId>(db, machineSpec, mode),
    cursors: jsonRepository<Cursor, Pick<Cursor, "assignment_id" | "card_id">>(
      db,
      cursorSpec,
      mode,
    ),
    events: eventRepository(db, mode),
  };
}

function templateRepository(
  db: DatabaseSync,
  mode: "read" | "write",
): Repository<CardTemplate, Pick<CardTemplate, "id" | "version">> {
  // Historical migration fixtures may open a pre-template schema.
  if (
    !prepare(
      db,
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'card_templates'",
    ).get()
  )
    return {
      get: () => undefined,
      list: () => [],
      put: () => {
        throw new Error("Card template migration is required");
      },
    };
  const repository = jsonRepository<
    CardTemplate,
    { template_id: string; version: number }
  >(
    db,
    {
      table: "card_templates",
      key: ["template_id", "version"],
      columns: ["template_id", "version"],
      values: (t) => [t.id, t.version],
    },
    mode,
  );
  return {
    ...repository,
    get: (project, key) =>
      repository.get(project, { template_id: key.id, version: key.version }),
  };
}

function preferenceRepository(
  db: DatabaseSync,
  mode: "read" | "write",
): Repository<ProjectPreferences, ProjectId> {
  // Historical migration fixtures deliberately open older schemas.
  if (
    !prepare(
      db,
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'project_preferences'",
    ).get()
  )
    return {
      get: () => undefined,
      list: () => [],
      put: () => {
        throw new Error("Project preferences migration is required");
      },
    };
  return jsonRepository(
    db,
    {
      table: "project_preferences",
      key: ["id"],
      columns: ["id"],
      values: (p: ProjectPreferences) => [p.id],
    },
    mode,
  );
}

export function readCardDependencyEvents(db: DatabaseSync, project: ProjectId) {
  return prepare(
    db,
    "SELECT doc FROM events WHERE project_id = ? AND type IN ('card_merged','card_marked_done','review_submitted','completion_reviewed','delivery_submitted','review_reused')",
  )
    .all(project)
    .map((r) => JSON.parse(String(r.doc)) as Event);
}

/**
 * C-738: the SHA of the newest ready host deployment recorded in any project
 * of this control plane (the platform project records its own deployments).
 */
export function latestReadyDeploymentSha(db: DatabaseSync): string | undefined {
  const row = prepare(
    db,
    "SELECT e.doc FROM projects p JOIN events e ON e.project_id = p.id AND e.type = 'host_deployment_recorded' WHERE e.stream = '' AND e.card_id IS NULL AND json_extract(e.doc, '$.actor.kind') = 'system' AND json_extract(e.doc, '$.payload.status') = 'deployed' AND json_extract(e.doc, '$.payload.ready') = 1 ORDER BY json_extract(e.doc, '$.created_at') DESC, e.seq DESC LIMIT 1",
  ).get();
  if (!row) return undefined;
  const to = (JSON.parse(String(row.doc)) as Event).payload as {
    to?: unknown;
  } | null;
  return typeof to?.to === "string" && /^[a-f0-9]{40}$/u.test(to.to)
    ? to.to
    : undefined;
}

const platformReaders = new WeakMap<
  DatabaseSync,
  (project: ProjectId, sha: string) => Event[]
>();
/**
 * One stable lazy reader per connection, so it can live in a cached command
 * state without changing its identity or equality between transactions.
 */
export function platformDeploymentReader(db: DatabaseSync) {
  let reader = platformReaders.get(db);
  if (!reader) {
    reader = (project, sha) => readPlatformDeployments(db, project, sha);
    platformReaders.set(db, reader);
  }
  return reader;
}

/** Host deployment records of one SHA written in the other projects of this control plane. */
function readPlatformDeployments(
  db: DatabaseSync,
  project: ProjectId,
  sha: string,
) {
  return prepare(
    db,
    "SELECT e.doc FROM projects p JOIN events e ON e.project_id = p.id AND e.type = 'host_deployment_recorded' WHERE p.id <> ? AND e.stream = '' AND json_extract(e.doc, '$.payload.to') = ? ORDER BY e.project_id, e.seq",
  )
    .all(project, sha)
    .map((r) => JSON.parse(String(r.doc)) as Event);
}
