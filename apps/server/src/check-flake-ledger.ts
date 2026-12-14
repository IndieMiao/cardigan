import type { CardId, ProjectId } from "@cardigan/domain";
import { type CheckFlakeId, checkFlakeCases } from "@cardigan/host";
import { recordNotification, type Store } from "@cardigan/store";

const week = 7 * 24 * 60 * 60 * 1000;
const eventType = "check_case_recovered";

interface FlakeCase {
  readonly key: string;
  readonly file: string;
  readonly name: string;
  readonly signature: string;
}

/** One transaction across concurrent completions, summary replay and PM delivery. */
export function recordCheckFlakes(
  store: Store,
  project: ProjectId,
  card: CardId,
  attempt: string,
  at: string,
  recovered: readonly CheckFlakeId[] | undefined,
  thresholdSetting = process.env.CARDIGAN_FLAKE_WEEKLY_THRESHOLD,
) {
  return recordFlakes(
    store,
    project,
    card,
    attempt,
    at,
    [...new Set(recovered ?? [])].map((key) => ({
      key,
      ...checkFlakeCases[key],
    })),
    thresholdSetting,
  );
}

/**
 * C-1013: a failed merge check whose located failing test files lie outside
 * the card and the drift was rerun automatically. Each file joins the same
 * weekly ledger and PM Ops threshold as the catalogued recovered cases.
 */
export function recordRerunFlakes(
  store: Store,
  project: ProjectId,
  card: CardId,
  attempt: string,
  at: string,
  files: readonly string[] | undefined,
  thresholdSetting = process.env.CARDIGAN_FLAKE_WEEKLY_THRESHOLD,
) {
  return recordFlakes(
    store,
    project,
    card,
    attempt,
    at,
    [...new Set(files ?? [])].map((file) => ({
      key: `rerun:${file}`,
      file,
      name: "合并检查失败后自动重跑",
      signature: "失败文件不在改动内",
    })),
    thresholdSetting,
  );
}

function recordFlakes(
  store: Store,
  project: ProjectId,
  card: CardId,
  attempt: string,
  at: string,
  cases: readonly FlakeCase[],
  thresholdSetting: string | undefined,
) {
  if (!cases.length) return "";
  const configured = Number(thresholdSetting);
  const threshold =
    Number.isSafeInteger(configured) && configured > 0 ? configured : 3;
  const since = new Date(Date.parse(at) - week).toISOString();
  return store.uow.run((tx) =>
    cases
      .map(({ key, file, name, signature }) => {
        const rows = store.database
          .prepare(`SELECT json_extract(doc,'$.payload.attempt') AS attempt,
      json_extract(doc,'$.payload.count') AS count, json_extract(doc,'$.payload.notified') AS notified,
      json_extract(doc,'$.created_at') AS at FROM events WHERE project_id=? AND type=?
      AND json_extract(doc,'$.payload.key')=? AND (json_extract(doc,'$.payload.attempt')=? OR
      json_extract(doc,'$.created_at')>?)`)
          .all(project, eventType, key, attempt, since);
        const existing = rows.find((r) => r.attempt === attempt);
        // `at` was sampled before BEGIN IMMEDIATE. If a later completion
        // committed first, advance this case's settlement clock under the lock.
        const settled = rows.reduce(
          (latest, row) => Math.max(latest, Date.parse(String(row.at))),
          Date.parse(at),
        );
        const settledAt = new Date(settled).toISOString();
        const cutoff = new Date(settled - week).toISOString();
        const window = rows.filter((row) => String(row.at) > cutoff);
        const count = existing ? Number(existing.count) : window.length + 1;
        const text = `偶发：${file} · ${name}（${signature}，近七天 ${count} 次）`;
        if (existing) return text;
        const notified =
          count >= threshold && !window.some((r) => r.notified === 1);
        const event = {
          id: tx.ids.nextEventId(),
          seq: tx.ids.nextEventSequence(project, card),
          type: eventType,
          card_id: card,
          actor: { kind: "system" as const, project_id: project },
          created_at: settledAt,
          payload: { key, attempt, file, name, signature, count, notified },
        };
        tx.events.append(project, event);
        if (notified) {
          const id = tx.ids.nextTimelineEntryId(project, card);
          tx.timeline.put(project, {
            id,
            short_id: id,
            card_id: card,
            event_seq: event.seq,
            type: "system",
            author: "system",
            body: `${text}。已交 PM Ops 排查并修复根因。`,
            refs: [],
            mentions: [],
            retracted: false,
            created_at: settledAt,
          });
          recordNotification(store.database, {
            project_id: project,
            card_id: card,
            event_id: event.id,
            seq: event.seq,
            recipient: { kind: "pm_ops" },
            kind: "escalation",
            at: settledAt,
          });
        }
        return text;
      })
      .join("\n"),
  );
}
