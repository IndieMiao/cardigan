import {
  type CardId,
  type Clock,
  GROUP_COMMENT_TARGETS,
  groupCommentAuthorDisplay,
  localInputKind,
  qualifyId,
  recordGroupComment,
  splitQualifiedInput,
  type TimelineEntryId,
} from "@cardigan/domain";
import { z } from "zod";
import {
  loadCommandState,
  persistEffect,
  unwrap,
} from "../commands/execute.js";
import { idempotency_key } from "../commands/schemas.js";
import { ToolError } from "../errors.js";
import { groupCardRef, groupReader } from "./group-read.js";
import { defineTool, type ToolContext } from "./types.js";

/**
 * C-1108: a standing PM Office or PM Ops leaves a comment on a card of
 * another project in its group, naming that project's PM Office or PM Ops.
 * The comment is the only thing written there; the Token still acts in its
 * own project for every other tool.
 */
export const GROUP_COMMENT_EVENT = "group_comment_posted";

/** `FNKD-C-3#7` on the target card; anything else is refused. */
function replyRef(
  peerCode: string,
  card: CardId,
  value: string,
): TimelineEntryId {
  const split = splitQualifiedInput(value);
  if (
    !split ||
    split.code !== peerCode ||
    localInputKind(split.id) !== "timeline_entry" ||
    !split.id.startsWith(`${card}#`)
  )
    throw ToolError.validation(
      `reply_to 要写这张对方卡上时间线条目的完整编号，例如 ${peerCode}-${card}#2`,
    );
  return split.id as TimelineEntryId;
}

/** The caller's own card, short (`C-5`) or full (`FNKA-C-5`). */
function ownCardRef(
  code: string | null | undefined,
  value: string,
  exists: (id: CardId) => boolean,
): CardId {
  const split = splitQualifiedInput(value);
  const id = split ? (split.code === code ? split.id : undefined) : value;
  if (!id || localInputKind(id) !== "card")
    throw ToolError.validation(
      "source_card_id 要写本项目的卡号，例如 C-5；对方项目的卡写在 card_id",
    );
  if (!exists(id as CardId)) throw ToolError.notFound(`本项目没有卡片 ${id}`);
  return id as CardId;
}

export function createPostGroupCommentTool(
  clock: Clock = { now: () => new Date().toISOString() },
) {
  return defineTool({
    name: "post_group_comment",
    description:
      "Standing PM Office/Ops only: leave a comment on a card of another project in this project's group (full number, e.g. FNKD-C-3) and notify that project's PM Office or PM Ops (mentions: pm_office, pm_ops; nobody else there can be named). The comment shows your project code and your name. It only comments: it cannot change the card, open cards, assign work or decide. Short numbers in body are written as your project's full numbers. source_card_id names your own card it is about, so the other PM can reply there with this same tool; reply_to answers an entry on the target card. Sensitive cards are refused.",
    input: z
      .object({
        card_id: z
          .string()
          .min(1)
          .max(40)
          .describe("The same-group card, full number, e.g. FNKD-C-3."),
        body: z.string().min(1).max(20_000),
        mentions: z
          .array(z.enum(GROUP_COMMENT_TARGETS))
          .min(1)
          .max(GROUP_COMMENT_TARGETS.length)
          .describe("Whom to notify in that project: pm_office and/or pm_ops."),
        source_card_id: z
          .string()
          .min(1)
          .max(40)
          .optional()
          .describe("Your own project's card this is about, e.g. C-5."),
        reply_to: z
          .string()
          .min(1)
          .max(48)
          .optional()
          .describe(
            "An entry on the target card, full number, e.g. FNKD-C-3#2.",
          ),
        idempotency_key,
      })
      // No other field of post_comment (host reports, story or review
      // steps, work items) can ride along on another project's card.
      .strict(),
    handler: ({ idempotency_key: key, ...params }, context: ToolContext) => {
      context.revalidateToken?.();
      const { store, identity } = context;
      const own = identity.actor.project_id;
      const result = unwrap(
        store.runIdempotent(
          {
            project_id: own,
            assignment_id: identity.actor.assignment_id,
            key,
            request: { tool: "post_group_comment", params },
          },
          (tx) => {
            const reader = groupReader(tx, context);
            const { peer, id } = groupCardRef(reader, params.card_id);
            const code = store.getProject?.(own)?.code ?? null;
            if (!code)
              throw ToolError.validation(
                "本项目还没有项目代号，不能跨项目留话",
              );
            const reply_to =
              params.reply_to === undefined
                ? undefined
                : replyRef(peer.code, id, params.reply_to);
            const source_card_id =
              params.source_card_id === undefined
                ? undefined
                : ownCardRef(
                    code,
                    params.source_card_id,
                    (card) => tx.cards.get(own, card) !== undefined,
                  );
            const employee = reader.assignment.employee_id
              ? tx.employees
                  ?.list()
                  .find((e) => e.id === reader.assignment.employee_id)
              : undefined;
            const state = loadCommandState(tx, peer.id, undefined, {
              targets: [id],
            });
            const effect = unwrap(
              recordGroupComment(
                state,
                { kind: "system", project_id: peer.id },
                {
                  writer: {
                    assignment: reader.assignment,
                    project_id: own,
                    project_code: code,
                    group: reader.group,
                    employee_name: employee?.name ?? null,
                  },
                  card_id: id,
                  body: params.body,
                  mentions: params.mentions,
                  ...(reply_to ? { reply_to } : {}),
                  ...(source_card_id ? { source_card_id } : {}),
                },
                { clock, ids: tx.ids },
              ),
            );
            persistEffect(tx, peer.id, effect);
            const entry = effect.data;
            const entry_id = qualifyId(peer.code, entry.id);
            // The speaker's own record: which card of which project it wrote on.
            tx.events.append(own, {
              id: tx.ids.nextEventId(),
              seq: tx.ids.nextEventSequence(own),
              type: GROUP_COMMENT_EVENT,
              actor: identity.actor,
              created_at: entry.created_at,
              payload: {
                tool: "post_group_comment",
                group_projects: [peer.id],
                card_id: qualifyId(peer.code, id),
                entry_id,
                mentions: [...new Set(params.mentions)],
                ...(source_card_id ? { source_card_id } : {}),
                assignment_id: identity.actor.assignment_id,
                employee_id: reader.assignment.employee_id ?? null,
              },
            });
            return {
              card_id: qualifyId(peer.code, id),
              entry_id,
              project: { code: peer.code, name: peer.name },
              notified: [...new Set(params.mentions)],
              ...(entry.group_source
                ? {
                    shown_as: groupCommentAuthorDisplay(entry.group_source),
                  }
                : {}),
            };
          },
        ),
      );
      return result.value;
    },
  });
}

export const postGroupCommentTool = createPostGroupCommentTool();
