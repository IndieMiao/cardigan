import { createHash } from "node:crypto";
import type {
  Actor,
  Assignment,
  ProjectId,
  Result,
  RoleReference,
} from "@cardigan/domain";
import {
  holdsGroupReadTools,
  holdsPublicationTool,
  holdsStandingOnlyTools,
  isGroupReadTool,
  isStandingOnlyTool,
  managedPmOffice,
} from "@cardigan/domain";
import type { McpBackend, McpToken } from "./backend.js";

/** MCP callers are always assignments: a token belongs to one assignment. */
export type AssignmentActor = Extract<Actor, { readonly kind: "assignment" }>;

/** Everything authenticated tool handlers are allowed to know about the caller. */
export interface Identity {
  readonly actor: AssignmentActor;
  readonly token: McpToken;
  readonly assignment: Assignment;
  readonly role: RoleReference;
}

const unauthorized = (message: string): Result<never> => ({
  ok: false,
  error: { code: "unauthorized", message },
});

/**
 * Resolve a Bearer token to an assignment identity (§9.1).
 *
 * The token decides who the caller is: the assignment, its role version and the
 * tools it may use all come from the stored token row, never from arguments.
 * Unknown, revoked and orphaned tokens are indistinguishable to the caller.
 *
 * §3.6 / M4.4: a token only works while its Assignment is active. Revoking the
 * token on release is the first line of defence; this check is the second, and
 * it also covers suspended Assignments whose token has not been rotated yet.
 */
export function authenticate(
  store: McpBackend,
  token: string | undefined,
): Result<Identity> {
  if (token === undefined || token.length === 0) {
    return unauthorized("missing bearer token");
  }

  return recordIdentity(store, store.verifyToken(token));
}

export function recordIdentity(
  store: McpBackend,
  record: McpToken | undefined,
): Result<Identity> {
  if (record === undefined || record.revoked_at !== null) {
    return unauthorized("invalid bearer token");
  }

  const lookup = store.uow.read((tx) => {
    const assignment = tx.assignments.get(
      record.project_id,
      record.assignment_id,
    );
    if (assignment === undefined) {
      return undefined;
    }
    return {
      assignment,
      role: tx.roles.get(record.project_id, {
        role_id: assignment.role_id,
        role_version: record.role_version,
      }),
    };
  });

  if (lookup === undefined || lookup.assignment.status !== "active") {
    return unauthorized("invalid bearer token");
  }

  const role: RoleReference = lookup.role ?? {
    role_id: lookup.assignment.role_id,
    role_version: record.role_version,
    allowed_tools: record.allowed_tools,
    capabilities: [],
  };

  return {
    ok: true,
    value: {
      actor: {
        kind: "assignment",
        project_id: record.project_id as ProjectId,
        assignment_id: record.assignment_id,
        role_id: role.role_id,
        role_version: role.role_version,
        // §9.1: the token carries the tool scope; the role row only adds
        // capabilities and the human-readable role id.
        allowed_tools: record.allowed_tools.filter(
          (tool) =>
            (!["issue_instruction", "request_delivery_rework"].includes(tool) ||
              (lookup.assignment.scope === "standing" &&
                lookup.assignment.role_id === "pm" &&
                lookup.assignment.standing_mode === "ops")) &&
            (tool !== "complete_host_action" ||
              (lookup.assignment.scope === "standing" &&
                lookup.assignment.role_id === "pm" &&
                lookup.assignment.standing_mode === "office" &&
                lookup.assignment.external === true)) &&
            (tool !== "send_owner_message" ||
              managedPmOffice(lookup.assignment)) &&
            (tool !== "publish_artifact" ||
              holdsPublicationTool(lookup.assignment)) &&
            (!isStandingOnlyTool(tool) ||
              holdsStandingOnlyTools(lookup.assignment)) &&
            // C-1106: same-group reads are PM Office/Ops only.
            (!isGroupReadTool(tool) || holdsGroupReadTools(lookup.assignment)),
        ),
        capabilities: role.capabilities,
      },
      token: record,
      assignment: lookup.assignment,
      role,
    },
  };
}

/**
 * C-923: why a request was refused, for the server log only. The caller still
 * gets the same anonymous 401; the log names the token row (`tokens.id`, never
 * the token value) and its Assignment so an operator can find the sender.
 */
export interface RejectedToken {
  readonly reason:
    | "missing_token"
    | "unknown_token"
    | "revoked_token"
    | "orphaned_token"
    | "inactive_assignment";
  readonly token_id?: string;
  readonly project_id?: string;
  readonly assignment_id?: string;
  readonly revoked_at?: string;
  readonly assignment_status?: string;
  /** Unknown tokens only: first 8 hex digits of the sha256, to group repeats. */
  readonly token_hash_prefix?: string;
}

export function describeRejectedToken(
  store: McpBackend,
  token: string | undefined,
): RejectedToken {
  if (token === undefined || token.length === 0)
    return { reason: "missing_token" };
  const hash = createHash("sha256").update(token, "utf8").digest("hex");
  const record = store.findTokenByHash?.(hash);
  if (record === undefined)
    return { reason: "unknown_token", token_hash_prefix: hash.slice(0, 8) };
  const row = {
    token_id: record.id,
    project_id: record.project_id,
    assignment_id: record.assignment_id,
  };
  if (record.revoked_at !== null)
    return { reason: "revoked_token", ...row, revoked_at: record.revoked_at };
  const assignment = store.uow.read((tx) =>
    tx.assignments.get(record.project_id, record.assignment_id),
  );
  if (assignment === undefined) return { reason: "orphaned_token", ...row };
  return {
    reason: "inactive_assignment",
    ...row,
    assignment_status: assignment.status,
  };
}

/** Parse `Authorization: Bearer <token>`; anything else yields `undefined`. */
export function bearerToken(
  header: string | string[] | undefined,
): string | undefined {
  const value = Array.isArray(header) ? header[0] : header;
  if (value === undefined) {
    return undefined;
  }
  const match = /^Bearer[ ]+(\S+)$/i.exec(value.trim());
  return match?.[1];
}
