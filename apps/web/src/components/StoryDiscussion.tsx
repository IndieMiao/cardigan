import type { StoryQuestionGroup, StoryReply } from "@cardigan/domain";
import { useEffect, useRef, useState } from "react";
import {
  type CardiganClient,
  type CardView,
  describeWriteError,
} from "../api.js";
import { referenceHref } from "../refs.js";
import { IdTag } from "./IdTag.js";
import {
  ChecklistActions,
  ChecklistChoices,
  ChecklistField,
  ChecklistItem,
  ChecklistNote,
  ChecklistPanel,
  ChecklistSection,
} from "./layout/ChecklistLayout.js";
import { RequestFeedback } from "./RequestFeedback.js";
import { Button } from "./ui/button.js";
import { Input, RadioChoice } from "./ui/input.js";
import { useDraftLeaveGuard } from "./useDraftLeaveGuard.js";

/** How a question was settled (also listed in the story overview). */
export const STORY_RESOLUTION_LABELS = {
  answer: "已回答",
  accepted_default: "已接受默认",
  proposal_default: "未答，方案按默认",
} as const;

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
          projectId={projectId}
          cardId={cardId}
          submit={async (reply, key) => {
            await client.addComment(
              projectId,
              cardId,
              {
                body:
                  reply.action === "accept_defaults"
                    ? "清单按默认"
                    : "提交回答",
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

/**
 * C-715: unsent answers survive the ways out a page cannot intercept (browser
 * back/forward); every other way out asks first. Keyed by card and checklist.
 * C-938: each question takes its recommendation until "自己填写" is chosen;
 * text typed there is kept while it is switched back, but only sent for the
 * questions still on "自己填写".
 */
interface Draft {
  readonly custom: Readonly<Record<number, boolean>>;
  readonly answers: Readonly<Record<number, string>>;
}
const drafts = new Map<string, Draft>();

function QuestionGroup({
  group,
  href,
  closed,
  projectId,
  cardId,
  submit,
}: {
  group: StoryQuestionGroup;
  href: string | undefined;
  closed: boolean;
  projectId: string;
  cardId: string;
  submit: (reply: StoryReply, key: string) => Promise<void>;
}) {
  const draftId = `${projectId}/${cardId}/${group.id}`;
  const [draft, setDraft] = useState<Draft>(
    () => drafts.get(draftId) ?? { custom: {}, answers: {} },
  );
  const { custom, answers } = draft;
  const inputs = useRef(new Map<number, HTMLInputElement>());
  const focusOn = useRef<number>(undefined);
  const [busy, setBusy] = useState(false),
    [sent, setSent] = useState(false),
    [error, setError] = useState("");
  const retryKeys = useRef(new Map<string, string>());
  const open = group.questions.flatMap((q, i) => (q.resolution ? [] : [i + 1]));
  const own = open.filter((number) => custom[number]);
  const filled = own.flatMap((number) => {
    const answer = (answers[number] ?? "").trim();
    return answer ? [{ number, answer }] : [];
  });
  const editable = !closed && !sent && open.length > 0;
  const forget = () => drafts.delete(draftId);
  const { ask, dialog } = useDraftLeaveGuard(
    editable && filled.length > 0,
    projectId,
    cardId,
    forget,
    "放弃未提交的回答？",
  );
  useEffect(() => {
    if (
      editable &&
      (Object.values(draft.custom).some(Boolean) ||
        Object.values(draft.answers).some((a) => a.trim()))
    )
      drafts.set(draftId, draft);
    else drafts.delete(draftId);
  }, [draftId, editable, draft]);
  function choose(number: number, typed: boolean) {
    if (typed) focusOn.current = number;
    setDraft({ answers, custom: { ...custom, [number]: typed } });
  }
  async function send(reply: StoryReply) {
    if (busy || sent) return;
    setBusy(true);
    setError("");
    const payload = JSON.stringify(reply),
      key = retryKeys.current.get(payload) ?? crypto.randomUUID();
    retryKeys.current.set(payload, key);
    try {
      await submit(reply, key);
      retryKeys.current.delete(payload);
      forget();
      // Locked until the reloaded checklist shows the server's resolutions.
      setSent(true);
    } catch (e) {
      setError(describeWriteError(e));
    } finally {
      setBusy(false);
    }
  }
  const defaults = open.length - own.length;
  function submitAnswers() {
    const blank = own.find((number) => !(answers[number] ?? "").trim());
    if (blank !== undefined) {
      setError(`第 ${blank} 题未填写`);
      inputs.current.get(blank)?.focus();
      return;
    }
    void send({
      action: "submit_answers",
      group_id: group.id,
      answers: filled,
    });
  }
  return (
    <>
      <ChecklistPanel
        disabled={busy || (sent && open.length > 0)}
        title={
          <>
            问题清单 <IdTag id={group.id} label="" href={href} />
          </>
        }
        actions={
          !closed &&
          open.length > 0 && (
            <ChecklistActions>
              <Button variant="primary" onClick={submitAnswers}>
                提交
              </Button>
              {defaults > 0 && (
                <ChecklistNote>{defaults} 题按推荐</ChecklistNote>
              )}
              <Button
                variant="outline"
                onClick={() =>
                  ask(
                    () =>
                      void send({
                        action: "accept_defaults",
                        group_id: group.id,
                      }),
                  )
                }
              >
                整组按默认
              </Button>
            </ChecklistActions>
          )
        }
      >
        {group.questions.map((q, i) => {
          const number = i + 1;
          return (
            <ChecklistItem
              key={`${group.id}-${number}`}
              title={q.question}
              context={
                <>
                  推荐：{q.recommended} · 影响：{q.impact}
                </>
              }
            >
              {q.resolution ? (
                <p>
                  {STORY_RESOLUTION_LABELS[q.resolution.source]}：
                  {q.resolution.value}
                </p>
              ) : (
                !closed && (
                  <>
                    <ChecklistChoices label={`第 ${number} 题`}>
                      <RadioChoice
                        name={`${group.id}-${number}`}
                        checked={!custom[number]}
                        onChange={() => choose(number, false)}
                      >
                        按推荐
                      </RadioChoice>
                      <RadioChoice
                        name={`${group.id}-${number}`}
                        checked={!!custom[number]}
                        onChange={() => choose(number, true)}
                      >
                        自己填写
                      </RadioChoice>
                    </ChecklistChoices>
                    {custom[number] && (
                      <ChecklistField>
                        <Input
                          aria-label={`第 ${number} 题回答`}
                          ref={(input) => {
                            if (!input) return;
                            inputs.current.set(number, input);
                            if (focusOn.current === number) {
                              focusOn.current = undefined;
                              input.focus();
                            }
                            return () => {
                              inputs.current.delete(number);
                            };
                          }}
                          value={answers[number] ?? ""}
                          onChange={(e) =>
                            setDraft({
                              custom,
                              answers: { ...answers, [number]: e.target.value },
                            })
                          }
                        />
                      </ChecklistField>
                    )}
                  </>
                )
              )}
            </ChecklistItem>
          );
        })}
      </ChecklistPanel>
      {error && <RequestFeedback error={error} />}
      {dialog}
    </>
  );
}
