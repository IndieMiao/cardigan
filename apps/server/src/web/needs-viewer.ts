import type { HumanProjectRole } from "@cardigan/domain";

/**
 * C-988 (ADR 0013 §8): Needs You as one person sees it. The read model is
 * the same for everyone (and cached as such); each row carries
 * `admin_only_reason`. Here, per session:
 *
 * - the administrator: every row stays as it is (no `actionable` field means
 *   actionable, so the body is passed through untouched);
 * - a member: rows without a reason are actionable, administrator-only rows
 *   are shown with `actionable: false`; host and run handling (incidents,
 *   attention, system rules) is the administrator's;
 * - an observer: everything is shown, nothing is actionable, and no pending
 *   count is reported.
 *
 * A row named to one member (`decider: "human:M-n"`) is actionable only for
 * that member and the administrator.
 */
export interface NeedsViewer {
  readonly role: HumanProjectRole;
  readonly member_id: string;
}

type Row = Record<string, unknown>;
type Body = Record<string, unknown>;

const LISTS = [
  "decisions",
  "pm_held_merges",
  "stalled_system_merges",
  "human_actions",
  "story_proposals",
  "cards_to_close",
  "later",
] as const;
/** Lists whose handling is the administrator's (run and host operations). */
const ADMIN_LISTS = [
  "incidents",
  "attention",
  "system_rule_attention",
  "provider_incidents",
  // Memory approval and distillation are the administrator's (ADR 0013 §7.1).
  "memory_confirmations",
  "distillation_confirmations",
] as const;

function rowActionable(row: Row, viewer: NeedsViewer): boolean {
  if (viewer.role === "owner") return true;
  if (viewer.role !== "member") return false;
  if (row.admin_only_reason) return false;
  const decider = row.decider;
  return !(
    typeof decider === "string" &&
    decider.startsWith("human:") &&
    decider !== `human:${viewer.member_id}`
  );
}

function rows(body: Body, key: string): Row[] {
  const value = body[key];
  return Array.isArray(value) ? (value as Row[]) : [];
}

/** The Needs You body for this viewer; unchanged for the administrator. */
export function needsBodyFor(text: string, viewer: NeedsViewer): string {
  if (viewer.role === "owner") return text;
  const body = JSON.parse(text) as Body | null;
  if (body === null || typeof body !== "object") return text;
  const out: Body = { ...body };
  for (const key of LISTS)
    if (Array.isArray(body[key]))
      out[key] = rows(body, key).map((row) => ({
        ...row,
        actionable: rowActionable(row, viewer),
      }));
  for (const key of ADMIN_LISTS)
    if (Array.isArray(body[key]))
      out[key] = rows(body, key).map((row) => ({ ...row, actionable: false }));
  out.viewer_role = viewer.role;
  return JSON.stringify(out);
}

/**
 * The counts body (`/needs-you/counts`) for a member or observer, derived
 * from the full Needs You body so it counts exactly the rows this viewer can
 * act on. Tab sizes (`count`) stay what the page lists; `attention` and
 * `total_pending` count only actionable rows (always 0 for an observer).
 */
export function needsCountsFor(
  fullText: string,
  counts: Body,
  viewer: NeedsViewer,
): Body {
  if (viewer.role === "owner") return counts;
  const body = JSON.parse(needsBodyFor(fullText, viewer)) as Body;
  const actionable = (key: string, keep: (row: Row) => boolean = () => true) =>
    rows(body, key).filter((row) => row.actionable === true && keep(row))
      .length;
  // The page's own split: merge confirmations without a follow-up notice.
  const merge = (row: Row) => !!row.merge_confirmation && !row.followup_notice;
  const decisions =
    actionable("decisions", (row) => !merge(row)) +
    actionable("story_proposals");
  const merges =
    actionable("decisions", merge) +
    actionable("pm_held_merges") +
    actionable("stalled_system_merges");
  const actions =
    actionable("human_actions", (row) => row.handler === "owner") +
    actionable("cards_to_close");
  const tabs = (counts.tabs ?? {}) as Record<string, Row>;
  const tab = (key: string, attention: number) => ({
    ...(tabs[key] ?? {}),
    attention,
  });
  return {
    ...counts,
    total_pending: decisions + merges + actions,
    tabs: {
      ...tabs,
      decisions: tab("decisions", decisions),
      merges: tab("merges", merges),
      actions: tab("actions", actions),
    },
    viewer_role: viewer.role,
  };
}
