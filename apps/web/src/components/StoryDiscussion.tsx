import {
  currentStoryProposal,
  type StoryQuestionGroup,
  type StoryReply,
  storyQuestionOpen,
} from "@cardigan/domain";
import { useRef, useState } from "react";
import {
  type CardiganClient,
  type CardView,
  describeWriteError,
} from "../api.js";
import { referenceHref } from "../refs.js";
import { StatusTag } from "./Foundation.js";
import { IdTag } from "./IdTag.js";
import {
  ChecklistAlert,
  ChecklistAnswer,
  ChecklistItem,
  ChecklistPanel,
  ChecklistSection,
} from "./layout/ChecklistLayout.js";
import { Button } from "./ui/button.js";
import { Input } from "./ui/input.js";

/**
 * C-1075: an open question while an unconfirmed proposal exists: the
 * proposal was written on its recommendation and changes once answered.
 */
export const STORY_DRAFTED_OPEN = "未答：方案暂按推荐写，你回答后会改";

/** How a question was settled (also listed in the story overview). */
export const STORY_RESOLUTION_LABELS = {
  answer: "已回答",
  accepted_default: "已按推荐",
  // Legacy (before C-1074): still open, see storyQuestionOpen.
  proposal_default: STORY_DRAFTED_OPEN,
} as const;

/** C-1075: the tag on a question that waits for the human. */
export const STORY_WAITING_LABEL = "待你回答";

/** The comment each reply posts; the server appends what was settled. */
const REPLY_BODIES: Record<StoryReply["action"], string> = {
  answer: "提交回答",
  accept_recommended: "按推荐",
  accept_defaults: "全部按推荐",
  submit_answers: "提交回答",
};

/** Whether open questions currently stand on a proposal's recommendation. */
export function storyDrafted(story: CardView["story"]): boolean {
  const proposal = currentStoryProposal(story);
  return !!proposal && !proposal.confirmed && !proposal.withdrawn;
}

export function StoryDiscussion({
  story,
  closed,
  client,
  projectId,
  cardId,
  reload,
}: {
  story: NonNullable<CardView["story"]>;
  closed: boolean;
  client: CardiganClient;
  projectId: string;
  cardId: string;
  reload: () => void;
}) {
  const drafted = storyDrafted(story);
  return (
    <ChecklistSection
      label="需求澄清"
      title={`需求澄清 · ${story.discussion_rounds ?? 0} 轮`}
    >
      {story.question_groups?.map((group) => (
        <QuestionGroup
          key={group.id}
          group={group}
          href={referenceHref(
            { kind: "timeline_entry", id: group.id },
            projectId,
            cardId,
          )}
          closed={closed}
          drafted={drafted}
          submit={async (reply, key) => {
            await client.addComment(
              projectId,
              cardId,
              {
                body: REPLY_BODIES[reply.action],
                story_discussion: reply,
              },
              key,
            );
            reload();
          }}
        />
      ))}
    </ChecklistSection>
  );
}

/** What is being written: one question, or the whole checklist. */
type Target = number | "all";

/**
 * C-1075: every question is settled on its own, by its typed answer or by
 * "按推荐"; "全部按推荐" takes the recommendation for every open one. Typed
 * text is not kept when the page is left (no prompt). A failed write keeps
 * the text and shows the reason under its question.
 */
function QuestionGroup({
  group,
  href,
  closed,
  drafted,
  submit,
}: {
  group: StoryQuestionGroup;
  href: string | undefined;
  closed: boolean;
  drafted: boolean;
  submit: (reply: StoryReply, key: string) => Promise<void>;
}) {
  const [answers, setAnswers] = useState<Readonly<Record<number, string>>>({});
  const [busy, setBusy] = useState<Target>();
  // Written, locked until the reloaded checklist shows the server's resolution.
  const [sent, setSent] = useState<ReadonlySet<Target>>(new Set());
  const [errors, setErrors] = useState<
    Readonly<Partial<Record<Target, string>>>
  >({});
  const retryKeys = useRef(new Map<string, string>());
  const inputs = useRef(new Map<number, HTMLInputElement>());
  const open = group.questions.flatMap((q, i) =>
    storyQuestionOpen(q) ? [i + 1] : [],
  );
  const editable = !closed && open.length > 0;
  const locked = (target: Target) =>
    busy !== undefined || sent.has("all") || sent.has(target);
  async function send(target: Target, reply: StoryReply) {
    if (locked(target)) return;
    setBusy(target);
    setErrors(({ [target]: _, ...rest }) => rest);
    const payload = JSON.stringify(reply),
      key = retryKeys.current.get(payload) ?? crypto.randomUUID();
    retryKeys.current.set(payload, key);
    try {
      await submit(reply, key);
      retryKeys.current.delete(payload);
      setSent((done) => new Set(done).add(target));
    } catch (e) {
      setErrors((current) => ({ ...current, [target]: describeWriteError(e) }));
    } finally {
      setBusy(undefined);
    }
  }
  function answer(number: number) {
    const text = (answers[number] ?? "").trim();
    if (!text) {
      setErrors((current) => ({ ...current, [number]: "请先填写回答" }));
      inputs.current.get(number)?.focus();
      return;
    }
    void send(number, {
      action: "answer",
      group_id: group.id,
      number,
      answer: text,
    });
  }
  return (
    <ChecklistPanel
      disabled={false}
      title={
        <>
          问题清单 <IdTag id={group.id} label="" href={href} />
        </>
      }
      headActions={
        editable && (
          <Button
            variant="outline"
            aria-disabled={locked("all") || undefined}
            onClick={() =>
              void send("all", {
                action: "accept_defaults",
                group_id: group.id,
              })
            }
          >
            全部按推荐
          </Button>
        )
      }
      actions={errors.all && <ChecklistAlert>{errors.all}</ChecklistAlert>}
    >
      {group.questions.map((q, i) => {
        const number = i + 1;
        const waiting = storyQuestionOpen(q);
        const error = errors[number];
        return (
          <ChecklistItem
            key={`${group.id}-${number}`}
            title={q.question}
            tag={
              waiting && <StatusTag status="open" label={STORY_WAITING_LABEL} />
            }
            context={
              <>
                推荐：{q.recommended} · 影响：{q.impact}
              </>
            }
          >
            {!waiting && q.resolution ? (
              <p>
                {STORY_RESOLUTION_LABELS[q.resolution.source]}：
                {q.resolution.value}
              </p>
            ) : (
              <>
                {drafted && <p>{STORY_DRAFTED_OPEN}</p>}
                {editable && (
                  <ChecklistAnswer
                    label={`第 ${number} 题`}
                    onSubmit={() => answer(number)}
                  >
                    <Input
                      ref={(input) => {
                        if (!input) return;
                        inputs.current.set(number, input);
                        return () => {
                          inputs.current.delete(number);
                        };
                      }}
                      aria-label={`第 ${number} 题回答`}
                      aria-invalid={error ? true : undefined}
                      readOnly={locked(number)}
                      value={answers[number] ?? ""}
                      onChange={(e) => {
                        const value = e.target.value;
                        setAnswers((current) => ({
                          ...current,
                          [number]: value,
                        }));
                      }}
                    />
                    <Button
                      type="submit"
                      variant="primary"
                      aria-disabled={locked(number) || undefined}
                    >
                      提交
                    </Button>
                    <Button
                      variant="outline"
                      aria-label={`第 ${number} 题按推荐`}
                      aria-disabled={locked(number) || undefined}
                      onClick={() =>
                        void send(number, {
                          action: "accept_recommended",
                          group_id: group.id,
                          number,
                        })
                      }
                    >
                      按推荐
                    </Button>
                  </ChecklistAnswer>
                )}
                {error && <ChecklistAlert>{error}</ChecklistAlert>}
              </>
            )}
          </ChecklistItem>
        );
      })}
    </ChecklistPanel>
  );
}
