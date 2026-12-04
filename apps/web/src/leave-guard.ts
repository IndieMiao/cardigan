/**
 * C-503: in-app ways out that the page itself performs (closing the card
 * drawer) ask an unsent draft first. A guard returns true when it took over;
 * it then calls `leave` itself once the person chooses to discard.
 */
type LeaveGuard = (leave: () => void) => boolean;

const guards = new Set<LeaveGuard>();

export function registerLeaveGuard(guard: LeaveGuard): () => void {
  guards.add(guard);
  return () => {
    guards.delete(guard);
  };
}

/** Leave now, unless a registered draft asks first. */
export function guardLeave(leave: () => void): void {
  for (const guard of guards) if (guard(leave)) return;
  leave();
}

/**
 * C-885: the browser's own ways out (back, forward, a typed hash) ask an
 * unsent draft too. A hash guard gets the new hash and returns true when it
 * holds the page: the address goes back to the old URL (no new hashchange)
 * and the guard calls `allowHash` before it navigates itself on discard.
 */
type HashGuard = (hash: string) => boolean;

const hashGuards = new Set<HashGuard>();
const decided = new WeakMap<Event, boolean>();
let allowed: string | undefined;

export function registerHashGuard(guard: HashGuard): () => void {
  hashGuards.add(guard);
  return () => {
    hashGuards.delete(guard);
  };
}

/** The app itself navigates to `hash` next: no guard asks for it. */
export function allowHash(hash: string): void {
  allowed = normalHash(hash);
}

/** Browsers percent-encode what the app wrote; compare decoded. */
function normalHash(hash: string): string {
  try {
    return decodeURIComponent(hash);
  } catch {
    return hash;
  }
}

const hashOf = (url: string): string => {
  const at = url.indexOf("#");
  return at < 0 ? "" : url.slice(at);
};

/**
 * Whether a hashchange is held by a draft. Every route listener asks for the
 * same event, so the first answer is kept for the others.
 */
export function hashChangeHeld(event: Event): boolean {
  const known = decided.get(event);
  if (known !== undefined) return known;
  // A synthetic `new Event("hashchange")` carries no URLs: nothing to restore.
  const { oldURL, newURL } = event as Partial<HashChangeEvent>;
  if (typeof oldURL !== "string" || typeof newURL !== "string") return false;
  const next = hashOf(newURL);
  let held = false;
  if (allowed !== undefined && allowed === normalHash(next))
    allowed = undefined;
  else
    for (const guard of hashGuards)
      if (guard(next)) {
        held = true;
        break;
      }
  if (held) window.history.replaceState(window.history.state, "", oldURL);
  decided.set(event, held);
  return held;
}
