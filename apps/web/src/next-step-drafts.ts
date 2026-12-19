import { useCallback, useState } from "react";

/**
 * C-1036: what the “下一步” panel shows for a decision or a human action
 * besides its buttons: nothing (`pick`), the optional supplement (`note`) or
 * your own answer (`other`, required).
 */
export type NextStepDraftMode = "pick" | "note" | "other";
export interface NextStepDraft {
  readonly mode: NextStepDraftMode;
  readonly text: string;
}
const EMPTY: NextStepDraft = { mode: "pick", text: "" };
const MODES: readonly NextStepDraftMode[] = ["pick", "note", "other"];

const storageKey = (projectId: string, id: string) =>
  `cardigan.next-step-draft.${projectId}.${id}`;

/** The stored draft of an item, or the empty one. */
export function readNextStepDraft(
  projectId: string,
  id: string,
): NextStepDraft {
  if (!id) return EMPTY;
  try {
    const raw = window.sessionStorage.getItem(storageKey(projectId, id));
    if (!raw) return EMPTY;
    const value = JSON.parse(raw) as Partial<NextStepDraft>;
    const mode = MODES.find((m) => m === value.mode) ?? "pick";
    return { mode, text: typeof value.text === "string" ? value.text : "" };
  } catch {
    return EMPTY;
  }
}

function writeNextStepDraft(
  projectId: string,
  id: string,
  draft: NextStepDraft,
) {
  if (!id) return;
  try {
    const key = storageKey(projectId, id);
    if (draft.mode === "pick" && !draft.text)
      window.sessionStorage.removeItem(key);
    else window.sessionStorage.setItem(key, JSON.stringify(draft));
  } catch {
    // Storage full or blocked: the draft stays for this page only.
  }
}

/**
 * C-1036: the unsent words of one item, kept in this tab's session storage
 * so leaving the card and coming back shows them again; `clear` after the
 * answer was accepted.
 */
export function useNextStepDraft(projectId: string, id: string) {
  const [state, setState] = useState<{
    readonly key: string;
    readonly draft: NextStepDraft;
  }>(() => ({
    key: `${projectId}\n${id}`,
    draft: readNextStepDraft(projectId, id),
  }));
  const key = `${projectId}\n${id}`;
  const draft =
    state.key === key ? state.draft : readNextStepDraft(projectId, id);
  const update = useCallback(
    (change: Partial<NextStepDraft>) =>
      setState((current) => {
        const base =
          current.key === key
            ? current.draft
            : readNextStepDraft(projectId, id);
        const next = { ...base, ...change };
        writeNextStepDraft(projectId, id, next);
        return { key, draft: next };
      }),
    [key, projectId, id],
  );
  const clear = useCallback(() => update(EMPTY), [update]);
  return { draft, update, clear } as const;
}
