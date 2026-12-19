import { useCallback, useEffect, useState } from "react";

/**
 * C-1037: the 补充说明 of a merge confirmation that was typed and not yet
 * submitted. It outlives the row (folding it, switching tabs, leaving Needs
 * You and coming back) for the rest of the page session; a confirmed merge
 * drops it.
 */
const drafts = new Map<string, string>();
const draftKey = (projectId: string, decisionId: string) =>
  JSON.stringify([projectId, decisionId]);

export function useMergeQuoteDraft(
  projectId: string,
  decisionId: string,
  resolved: boolean,
) {
  const key = draftKey(projectId, decisionId);
  const [draft, setDraft] = useState(() => ({
    key,
    value: drafts.get(key) ?? "",
  }));
  // Another decision in the same place starts from its own draft.
  const value = draft.key === key ? draft.value : (drafts.get(key) ?? "");
  useEffect(() => {
    if (resolved) drafts.delete(key);
  }, [key, resolved]);
  const set = useCallback(
    (next: string) => {
      if (next) drafts.set(key, next);
      else drafts.delete(key);
      setDraft({ key, value: next });
    },
    [key],
  );
  return [value, set] as const;
}

/** Tests start without the drafts an earlier test left. */
export function clearMergeQuoteDrafts() {
  drafts.clear();
}
