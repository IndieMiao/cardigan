import type { Actor, Card } from "../entities.js";
import type { CardId } from "../ids.js";
import { isRoleActive } from "../role.js";
import { storyTerminal } from "../story.js";
import {
  currentStoryProposal,
  type StoryProposal,
  storyConfirmedProposals,
  storyUnansweredQuestions,
} from "../story-discussion.js";
import { requireCardDependencyStart } from "./card-dependencies.js";
import {
  type CommandPorts,
  type CommandState,
  ensure,
  command as plainCommand,
  text,
} from "./core.js";
import { createCardInDraft } from "./pm.js";
import {
  checkStoryChild,
  openedLine,
  storyChildForm,
  storyProposalOrder,
} from "./story-discussion.js";
import { commandWithReadyVerifiers as command } from "./system-rules.js";

export interface ConfirmStoryProposalParams {
  readonly card_id: CardId;
  /** The version the human saw; any other version is refused. */
  readonly version: number;
}

export interface ConfirmStoryProposalResult {
  readonly card_id: CardId;
  readonly version: number;
  readonly card_ids: readonly CardId[];
  /** True when this version had already been confirmed: nothing was opened. */
  readonly replayed: boolean;
}

/**
 * C-503: the human's one confirmation of the current proposal opens every child
 * card in this one transaction. Any refusal rolls all of them back. Only the
 * human may confirm; PM, Office, delegation and accepted defaults never do.
 */
export function confirmStoryProposal(
  state: CommandState,
  actor: Actor,
  p: ConfirmStoryProposalParams,
  ports: CommandPorts,
) {
  return command(
    state,
    actor,
    "confirm_story_proposal",
    ports,
    (d): ConfirmStoryProposalResult => {
      ensure(
        d.actor.kind === "human",
        "unauthorized",
        "只有人能确认拆解方案并开卡",
      );
      const story = d.card(p.card_id);
      ensure(story.story, "validation_failed", "只有需求卡有拆解方案");
      const current = currentStoryProposal(story.story);
      ensure(current, "illegal_transition", "需求卡还没有可确认的拆解方案");
      ensure(
        Number.isSafeInteger(p.version) && p.version === current.version,
        "stale_target",
        `拆解方案已更新到第 ${current.version} 版，请刷新后再确认`,
        { current_version: current.version },
      );
      if (current.confirmed)
        return {
          card_id: story.id,
          version: current.version,
          card_ids: current.confirmed.card_ids,
          replayed: true,
        };
      ensure(
        !current.withdrawn,
        "illegal_transition",
        `拆解方案第 ${current.version} 版已撤回，不能确认`,
      );
      ensure(
        !storyTerminal(story),
        "illegal_transition",
        "需求卡已结束，不能再开子卡",
      );
      ensure(
        !story.hold && story.status !== "backlog",
        "illegal_transition",
        "需求卡尚未排期或已暂停",
      );
      requireCardDependencyStart(d, story);
      // C-1074: a proposal drafted before the human replied never confirms
      // those questions for them.
      const unanswered = storyUnansweredQuestions(story.story);
      ensure(
        unanswered.length === 0,
        "illegal_transition",
        `还有 ${unanswered.length} 道澄清题待你回答，请回答或选“按推荐”后再确认：${unanswered
          .map((q) => `${q.group_id} 第 ${q.number} 题「${q.question}」`)
          .join("；")}`,
        {
          unanswered_questions: unanswered.map(({ group_id, number }) => ({
            group_id,
            number,
          })),
        },
      );
      const created = openChildren(d, story, current);
      const card_ids = created.map((c) => c.id);
      const latest = d.card(story.id);
      const event = d.emit(
        "story_proposal_confirmed",
        story.id,
        { version: current.version, card_ids },
        {
          type: "status_change",
          body: `已确认拆解方案第 ${current.version} 版，开出 ${card_ids.length} 张子卡：${card_ids.join("、")}`,
          refs: [
            { kind: "timeline_entry", id: current.entry_id },
            ...card_ids.map((id) => ({ kind: "card" as const, id })),
          ],
        },
      );
      // Sequences are per card: match the story card as well, not a child's notice.
      const entry = d.timeline.find(
        (e) => e.card_id === story.id && e.event_seq === event.seq,
      );
      ensure(entry, "invariant_violation", "缺少确认记录");
      d.put("cards", {
        ...latest,
        story: {
          ...latest.story,
          proposals: (latest.story?.proposals ?? []).map((proposal) =>
            proposal.version === current.version
              ? {
                  ...proposal,
                  confirmed: { at: d.now, entry_id: entry.id, card_ids },
                }
              : proposal,
          ),
        },
      });
      return {
        card_id: story.id,
        version: current.version,
        card_ids,
        replayed: false,
      };
    },
  );
}

function openChildren(
  d: Parameters<typeof createCardInDraft>[0],
  story: Card,
  proposal: StoryProposal,
): Card[] {
  const order = storyProposalOrder(proposal.children);
  ensure(
    order.length === proposal.children.length,
    "validation_failed",
    "拆解方案的子卡依赖不能成环",
  );
  const opened = new Map<number, Card>();
  for (const index of order) {
    const child = proposal.children[index];
    ensure(child, "invariant_violation", "拆解方案子卡缺失");
    const number = index + 1;
    const siblings = child.depends_on.map((k) => {
      const card = opened.get(k - 1);
      ensure(card, "invariant_violation", "依赖的子卡尚未创建");
      return card.id;
    });
    const depends_on_cards = [...siblings, ...(child.depends_on_cards ?? [])];
    // Name the child on refusal; the whole confirmation still rolls back.
    const card = checkStoryChild(number, child.title, () =>
      createCardInDraft(
        d,
        {
          ...storyChildForm(
            story.id,
            child,
            `需求卡 ${story.id} 拆解方案第 ${proposal.version} 版第 ${number} 张（${proposal.entry_id}）`,
          ),
          story_source: {
            card_id: story.id,
            version: proposal.version,
            entry_id: proposal.entry_id,
            number,
          },
          ...(depends_on_cards.length ? { depends_on_cards } : {}),
        },
        { registered_repo_only: true },
      ),
    );
    opened.set(index, card);
  }
  // Proposal order: card_ids[i] is the card opened for child i + 1.
  return proposal.children.map((_, i) => {
    const card = opened.get(i);
    ensure(card, "invariant_violation", "拆解方案子卡缺失");
    return card;
  });
}

export interface WithdrawStoryProposalParams {
  readonly card_id: CardId;
  readonly version: number;
  /** Required; shown on the timeline as "第 N 版已撤回：原因". */
  readonly reason: string;
}

/**
 * C-1090: the standing PM (Office or Ops) or the human takes back a version
 * nobody confirmed. It leaves Needs You and can no longer be confirmed;
 * confirmed versions and the cards they opened are untouched.
 */
export function withdrawStoryProposal(
  state: CommandState,
  actor: Actor,
  p: WithdrawStoryProposalParams,
  ports: CommandPorts,
) {
  return plainCommand(
    state,
    actor,
    "withdraw_story_proposal",
    ports,
    (d): StoryProposal => {
      const a = d.assignment;
      ensure(
        d.actor.kind === "human" ||
          (a?.scope === "standing" &&
            a.role_id === "pm" &&
            (a.standing_mode === "office" || a.standing_mode === "ops") &&
            isRoleActive(d.state.roles, "pm")),
        "unauthorized",
        "只有常驻 PM（Office 或 Ops）或人能撤回拆解方案",
      );
      text(p.reason, "reason");
      const story = d.card(p.card_id);
      ensure(story.story, "validation_failed", "只有需求卡有拆解方案");
      const proposals = story.story.proposals ?? [];
      const proposal = proposals.find((v) => v.version === p.version);
      ensure(
        Number.isSafeInteger(p.version) && proposal,
        "not_found",
        `需求卡没有拆解方案第 ${p.version} 版`,
      );
      ensure(
        !proposal.confirmed,
        "illegal_transition",
        `拆解方案第 ${proposal.version} 版已确认（${openedLine(
          storyConfirmedProposals(story.story).filter(
            (c) => c.version === proposal.version,
          ),
        )}），不能撤回；要调整请直接改已开的卡`,
      );
      ensure(
        !proposal.withdrawn,
        "illegal_transition",
        `拆解方案第 ${proposal.version} 版已撤回`,
      );
      const reason = p.reason.trim();
      const event = d.emit(
        "story_proposal_withdrawn",
        story.id,
        { version: proposal.version, reason, by: d.author },
        {
          type: "system",
          body: `拆解方案第 ${proposal.version} 版已撤回：${reason}`,
          refs: [{ kind: "timeline_entry", id: proposal.entry_id }],
        },
      );
      const entry = d.timeline.find(
        (e) => e.card_id === story.id && e.event_seq === event.seq,
      );
      ensure(entry, "invariant_violation", "缺少撤回记录");
      const next: StoryProposal = {
        ...proposal,
        withdrawn: { at: d.now, entry_id: entry.id, by: d.author, reason },
      };
      d.put("cards", {
        ...story,
        story: {
          ...story.story,
          proposals: proposals.map((v) =>
            v.version === proposal.version ? next : v,
          ),
        },
      });
      return next;
    },
  );
}
