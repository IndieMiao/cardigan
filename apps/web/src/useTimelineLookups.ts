import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  type CardDetail,
  type CardiganClient,
  describeError,
  type TimelineLookupsAnswer,
} from "./api.js";

/** C-1007: the records the loaded timeline entries render. */
export type TimelineLookups = Pick<
  CardDetail,
  "work_items" | "deliveries" | "reviews" | "decisions" | "attachments"
>;

/** The server's per-read limit (`MAX_TIMELINE_LOOKUP_ENTRIES`). */
export const TIMELINE_LOOKUP_BATCH = 100;

const EMPTY: TimelineLookups = {
  work_items: [],
  deliveries: [],
  reviews: [],
  decisions: [],
  attachments: [],
};
const NONE: ReadonlySet<string> = new Set();

/** Newer copies replace older ones by number; first-seen order is kept. */
export function mergeById<T extends { readonly id: string }>(
  old: readonly T[],
  fresh: readonly T[] | undefined,
): readonly T[] {
  if (!fresh?.length) return old;
  const all = new Map(old.map((item) => [item.id, item]));
  for (const item of fresh) all.set(item.id, item);
  return [...all.values()];
}

export function mergeLookups(
  old: TimelineLookups,
  fresh: Partial<TimelineLookups>,
): TimelineLookups {
  return {
    work_items: mergeById(old.work_items, fresh.work_items),
    deliveries: mergeById(old.deliveries, fresh.deliveries),
    reviews: mergeById(old.reviews, fresh.reviews),
    decisions: mergeById(old.decisions, fresh.decisions),
    attachments: mergeById(old.attachments, fresh.attachments),
  };
}

interface State {
  /** The `revision` the covered entries were read at. */
  readonly revision: number;
  readonly covered: ReadonlySet<string>;
  readonly lookups: TimelineLookups;
  readonly error?: string | undefined;
}

/**
 * C-1007: the timeline panel's records, read for the loaded entries only and
 * merged as older pages arrive (C-298's whole set was 7 MB for 20 entries).
 * A new `revision` reads every loaded entry's records again; until then the
 * previous answers stay shown. A failed read is shown until retried.
 */
export function useTimelineLookups(
  client: Pick<CardiganClient, "cardPanel">,
  projectId: string,
  cardId: string,
  entries: readonly string[],
  revision: number,
  enabled: boolean,
): {
  readonly lookups: TimelineLookups;
  readonly pending: boolean;
  readonly error: string | undefined;
  readonly retry: () => void;
} {
  const [state, setState] = useState<State>({
    revision,
    covered: NONE,
    lookups: EMPTY,
  });
  const [attempt, setAttempt] = useState(0);
  const latest = useRef({ revision, projectId, cardId });
  latest.current = { revision, projectId, cardId };
  // Entries asked for at a revision and not answered yet, and those answered:
  // an effect may run before the answer's state update is rendered.
  const inflight = useRef(new Set<string>());
  const answered = useRef({ revision, ids: new Set<string>() });
  const covered = state.revision === revision ? state.covered : NONE;
  const error = state.revision === revision ? state.error : undefined;
  const missing = useMemo(
    () => [...new Set(entries)].filter((id) => !covered.has(id)),
    [entries, covered],
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` is the retry signal.
  useEffect(() => {
    if (!enabled || !missing.length || !client.cardPanel || error) return;
    const done =
      answered.current.revision === revision ? answered.current.ids : NONE;
    const asked = missing.filter(
      (id) => !inflight.current.has(`${revision}\n${id}`) && !done.has(id),
    );
    if (!asked.length) return;
    const read = client.cardPanel.bind(client);
    for (let i = 0; i < asked.length; i += TIMELINE_LOOKUP_BATCH) {
      const batch = asked.slice(i, i + TIMELINE_LOOKUP_BATCH);
      const keys = batch.map((id) => `${revision}\n${id}`);
      for (const key of keys) inflight.current.add(key);
      const settle = () => {
        for (const key of keys) inflight.current.delete(key);
      };
      const current = () =>
        latest.current.revision === revision &&
        latest.current.projectId === projectId &&
        latest.current.cardId === cardId;
      read(projectId, cardId, "timeline", { entries: batch }).then(
        (answer: Partial<TimelineLookupsAnswer>) => {
          settle();
          // An answer for an older revision or another card is dropped.
          if (!current()) return;
          if (answered.current.revision !== revision)
            answered.current = { revision, ids: new Set() };
          for (const id of batch) answered.current.ids.add(id);
          setState((old) => ({
            revision,
            covered: new Set([
              ...(old.revision === revision ? old.covered : []),
              ...batch,
            ]),
            lookups: mergeLookups(old.lookups, answer),
            error: old.revision === revision ? old.error : undefined,
          }));
        },
        (cause: unknown) => {
          settle();
          if (!current()) return;
          setState((old) => ({
            ...old,
            revision,
            covered: old.revision === revision ? old.covered : NONE,
            error: describeError(cause),
          }));
        },
      );
    }
  }, [enabled, missing, client, projectId, cardId, revision, error, attempt]);
  const retry = useCallback(() => {
    setState((old) => ({ ...old, error: undefined }));
    setAttempt((n) => n + 1);
  }, []);
  return {
    lookups: state.lookups,
    pending: enabled && !!client.cardPanel && missing.length > 0 && !error,
    error: enabled ? error : undefined,
    retry,
  };
}
