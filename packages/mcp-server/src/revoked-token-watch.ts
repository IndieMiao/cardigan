import type { AssignmentId, ProjectId } from "@cardigan/domain";
import type { RejectedToken } from "./auth.js";

/** C-923: a revoked Token still in use, as seen by this endpoint process. */
export interface RevokedTokenSighting {
  readonly project_id: ProjectId;
  readonly assignment_id: AssignmentId;
  readonly token_id: string;
  readonly revoked_at: string;
  readonly requests: number;
  readonly first_at: string;
  readonly last_at: string;
}

export interface RevokedTokenWatchPolicy {
  /** Refusals right after revocation are a normal rotation race. */
  readonly grace_ms: number;
  /** Refusals counted after the grace before the use is reported. */
  readonly min_requests: number;
  /** A pause this long starts the count again. */
  readonly window_ms: number;
  /** Tokens tracked at once; the oldest is dropped first. */
  readonly max_tokens: number;
}
export const DEFAULT_REVOKED_TOKEN_WATCH_POLICY: RevokedTokenWatchPolicy = {
  grace_ms: 2 * 60_000,
  min_requests: 3,
  window_ms: 10 * 60_000,
  max_tokens: 1000,
};

interface Tally {
  first: number;
  last: number;
  requests: number;
  reported: boolean;
}

/**
 * Counts refused requests per revoked Token row and reports each Token once
 * it kept being used past the grace. In memory: a restarted endpoint simply
 * counts again, and the recorded detection is unique per Token anyway.
 */
export class RevokedTokenWatch {
  private readonly tallies = new Map<string, Tally>();
  constructor(
    private readonly policy: RevokedTokenWatchPolicy = DEFAULT_REVOKED_TOKEN_WATCH_POLICY,
  ) {}

  observe(
    rejected: RejectedToken,
    now: number,
  ): RevokedTokenSighting | undefined {
    if (
      rejected.reason !== "revoked_token" ||
      !rejected.token_id ||
      !rejected.project_id ||
      !rejected.assignment_id ||
      !rejected.revoked_at
    )
      return;
    const revoked = Date.parse(rejected.revoked_at);
    if (Number.isNaN(revoked) || now - revoked < this.policy.grace_ms) return;
    const key = JSON.stringify([rejected.project_id, rejected.token_id]);
    let tally = this.tallies.get(key);
    if (tally?.reported) return;
    if (!tally || now - tally.last >= this.policy.window_ms) {
      tally = { first: now, last: now, requests: 0, reported: false };
      this.tallies.delete(key);
      this.tallies.set(key, tally);
      while (this.tallies.size > this.policy.max_tokens) {
        const oldest = this.tallies.keys().next().value;
        if (oldest === undefined) break;
        this.tallies.delete(oldest);
      }
    }
    tally.last = now;
    tally.requests++;
    if (tally.requests < this.policy.min_requests) return;
    tally.reported = true;
    return {
      project_id: rejected.project_id as ProjectId,
      assignment_id: rejected.assignment_id as AssignmentId,
      token_id: rejected.token_id,
      revoked_at: rejected.revoked_at,
      requests: tally.requests,
      first_at: new Date(tally.first).toISOString(),
      last_at: new Date(tally.last).toISOString(),
    };
  }
}
