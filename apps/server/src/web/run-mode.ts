import type { IncomingMessage, ServerResponse } from "node:http";
import {
  activeOwner,
  type Clock,
  expireRunMode,
  setRunMode,
} from "@cardigan/domain";
import {
  persistRunModeEffect,
  readRunMode,
  type Store,
  type WebSession,
} from "@cardigan/store";
import { runModeView } from "../run-mode.js";
import {
  HttpRejection,
  methodNotAllowed,
  readJsonBody,
  sendJson,
} from "./http.js";

const FIELDS = new Set(["mode", "until", "patrol_interval_minutes"]);

/** The request shape only; the domain owns every value rule and its message. */
function parseInput(body: Record<string, unknown>) {
  const { mode, until, patrol_interval_minutes: interval } = body;
  if (
    Object.keys(body).some((key) => !FIELDS.has(key)) ||
    typeof mode !== "string" ||
    !(until === undefined || until === null || typeof until === "string") ||
    !(interval === undefined || typeof interval === "number")
  )
    throw new HttpRejection(400, "validation_failed", "运行模式请求无效");
  return {
    mode,
    until: until ?? null,
    ...(interval === undefined ? {} : { patrol_interval_minutes: interval }),
  };
}

/**
 * C-896 read / C-897 switch of the global run mode. Switching needs the
 * active owner's own session, as the CLI is human only; the answer is the
 * same view `GET` returns, read back after the write.
 */
export async function serveRunMode(context: {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly store: Store;
  readonly clock: Clock;
  readonly normalPatrolMs: number;
  readonly authorize: () => WebSession;
}): Promise<void> {
  const { req, res, store, clock } = context;
  const view = () => runModeView(store, clock.now(), context.normalPatrolMs);
  if (req.method === "GET") {
    sendJson(res, 200, view());
    return;
  }
  if (req.method !== "POST") methodNotAllowed(["GET", "POST"]);
  const input = parseInput(await readJsonBody(req));
  store.uow.run((tx) => {
    const member = context.authorize().member_id;
    if (!member || activeOwner(tx.members.list())?.id !== member)
      throw new HttpRejection(403, "unauthorized", "需要有效的人成员身份");
    let current = readRunMode(store.database);
    // A restore already due is recorded first, so its event is not lost.
    const expired = expireRunMode(current, { clock, ids: tx.global_ids });
    if (expired) {
      persistRunModeEffect(store.database, tx, expired);
      current = expired.setting;
    }
    const effect = setRunMode({ kind: "human" }, input, {
      current,
      member_id: member,
      clock,
      ids: tx.global_ids,
    });
    // Throwing rolls the restore back with the refused switch.
    if (!effect.ok)
      throw new HttpRejection(
        effect.error.code === "validation_failed" ? 400 : 403,
        effect.error.code,
        effect.error.message,
      );
    persistRunModeEffect(store.database, tx, effect.value);
  });
  sendJson(res, 200, view());
}
