/**
 * Login backoff (M5 plan §3.2: 暴力破解).
 *
 * Failures are counted per key (C-986: per login name, plus a looser global
 * key; see `web/server.ts`). After `MAX_LOGIN_FAILURES` consecutive
 * failures the source is locked out for an exponentially growing window, so a
 * password guess turns from "one HTTP request each" into "hours per handful".
 * The counter resets on a successful login and is entirely in memory: a restart
 * clears it, which is acceptable for a loopback listener.
 */

export const MAX_LOGIN_FAILURES = 5;
export const LOGIN_LOCKOUT_MS = 30_000;
export const MAX_LOGIN_LOCKOUT_MS = 15 * 60 * 1000;
/**
 * C-986: counters are keyed by login name, which a caller chooses freely; past
 * this many keys the oldest counter is dropped so memory stays bounded.
 */
export const MAX_LOGIN_LIMITER_KEYS = 10_000;
/** Keys ending in this suffix are global counters and are never dropped. */
export const GLOBAL_LIMITER_KEY_SUFFIX = ":*";

interface Entry {
  failures: number;
  blockedUntil: number;
}

export class LoginLimiter {
  readonly #entries = new Map<string, Entry>();

  /** Seconds the source must wait, or `undefined` when it may try now. */
  retryAfterSeconds(key: string, now: number = Date.now()): number | undefined {
    const entry = this.#entries.get(key);
    if (entry === undefined || entry.blockedUntil <= now) {
      return undefined;
    }
    return Math.max(1, Math.ceil((entry.blockedUntil - now) / 1000));
  }

  /**
   * Count one failed attempt and return the lockout window it triggered.
   * C-986: `maxFailures` lets a global counter tolerate more failures than a
   * per-account one before it locks.
   */
  recordFailure(
    key: string,
    now: number = Date.now(),
    maxFailures: number = MAX_LOGIN_FAILURES,
  ): number {
    const entry = this.#entries.get(key) ?? { failures: 0, blockedUntil: 0 };
    entry.failures += 1;
    if (entry.failures >= maxFailures) {
      const over = entry.failures - maxFailures;
      const window = Math.min(
        LOGIN_LOCKOUT_MS * 2 ** over,
        MAX_LOGIN_LOCKOUT_MS,
      );
      entry.blockedUntil = now + window;
    }
    this.#entries.delete(key);
    this.#entries.set(key, entry);
    if (this.#entries.size > MAX_LOGIN_LIMITER_KEYS) {
      // Drop the oldest counter that is not locking anyone out right now, so
      // spraying names cannot release a locked one; all locked: the oldest.
      let victim: string | undefined;
      let oldest: string | undefined;
      for (const [candidate, value] of this.#entries) {
        if (candidate.endsWith(GLOBAL_LIMITER_KEY_SUFFIX)) continue;
        oldest ??= candidate;
        if (value.blockedUntil <= now) {
          victim = candidate;
          break;
        }
      }
      victim ??= oldest;
      if (victim !== undefined) this.#entries.delete(victim);
    }
    return Math.max(0, entry.blockedUntil - now);
  }

  recordSuccess(key: string): void {
    this.#entries.delete(key);
  }

  /** Number of consecutive failures recorded for a source (tests). */
  failures(key: string): number {
    return this.#entries.get(key)?.failures ?? 0;
  }

  reset(): void {
    this.#entries.clear();
  }
}
