import { type Route, routeHash } from "./route.js";

/**
 * C-879: "only this story and its children" on the cards page.
 *
 * The route carries `parent=<story>`, so refreshing or sharing the link keeps
 * it. Setting it drops the filters that would hide part of the story (search,
 * type, status, overview, page, open drawer) and remembers the cards page as
 * it was, per tab; clearing it restores that view. A shared link has nothing
 * to restore and just drops `parent`.
 */
export const STORY_FILTER = "parent";
const NARROWING = ["q", "template", "status", "overview", "page", "card"];
const storageKey = (projectId: string) =>
  `cardigan.cards.story-filter.${projectId}`;
const memory = new Map<string, string>();

function save(projectId: string, value: string) {
  memory.set(projectId, value);
  try {
    sessionStorage.setItem(storageKey(projectId), value);
  } catch {
    /* Optional: the in-memory copy still restores within this page. */
  }
}
function forget(projectId: string) {
  memory.delete(projectId);
  try {
    sessionStorage.removeItem(storageKey(projectId));
  } catch {
    /* Nothing stored. */
  }
}
function load(projectId: string): string | undefined {
  try {
    const stored = sessionStorage.getItem(storageKey(projectId));
    if (stored !== null) return stored;
  } catch {
    /* Fall back to the in-memory copy. */
  }
  return memory.get(projectId);
}

/** The cards route showing `storyId` and its children, from `current` filters. */
export function storyFilterRoute(
  projectId: string,
  storyId: string,
  current: Readonly<Record<string, string>>,
): Route {
  const filters = Object.fromEntries(
    Object.entries(current).filter(([key]) => !NARROWING.includes(key)),
  );
  return {
    kind: "cards",
    projectId,
    filters: { ...filters, [STORY_FILTER]: storyId },
  };
}

/**
 * Remember what to restore when the story filter is cleared. Switching from
 * one story to another keeps the view from before the first.
 */
export function rememberStoryReturn(
  projectId: string,
  storyId: string,
  current: Readonly<Record<string, string>>,
) {
  const previous = current[STORY_FILTER]
    ? readReturn(projectId, current[STORY_FILTER])
    : undefined;
  const { card: _card, ...rest } = current;
  save(
    projectId,
    JSON.stringify({ parent: storyId, filters: previous ?? rest }),
  );
}

function readReturn(
  projectId: string,
  storyId: string,
): Record<string, string> | undefined {
  try {
    const raw = load(projectId);
    if (raw === undefined) return undefined;
    const parsed = JSON.parse(raw) as {
      parent?: unknown;
      filters?: unknown;
    };
    if (parsed.parent !== storyId || typeof parsed.filters !== "object")
      return undefined;
    return Object.fromEntries(
      Object.entries(parsed.filters ?? {}).filter(
        ([key, value]) => typeof value === "string" && key !== STORY_FILTER,
      ),
    ) as Record<string, string>;
  } catch {
    return undefined;
  }
}

/**
 * Filters after clearing the story filter: the remembered view, if any. The
 * memory is used once, so a later shared link does not restore an old view.
 */
export function storyReturnFilters(
  projectId: string,
  current: Readonly<Record<string, string>>,
): Record<string, string> {
  const remembered = current[STORY_FILTER]
    ? readReturn(projectId, current[STORY_FILTER])
    : undefined;
  forget(projectId);
  if (remembered) return remembered;
  const { [STORY_FILTER]: _parent, page: _page, ...rest } = current;
  return rest;
}

/** Plain link to the filtered cards page (new tab, copy link). */
export function storyFilterHref(projectId: string, storyId: string) {
  return routeHash(storyFilterRoute(projectId, storyId, {}));
}
