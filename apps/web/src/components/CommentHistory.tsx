import type { CommentRevisionView, TimelineEntryView } from "../api.js";
import type { AttachmentRefs } from "../attachment-refs.js";
import { renderMarkdown } from "../markdown.js";
import { AttachmentRefBody } from "./AttachmentRefBody.js";
import { Time } from "./Foundation.js";
import {
  CommentHistoryItem,
  CommentHistoryList,
} from "./layout/CommentHistoryLayout.js";
import { Button } from "./ui/button.js";
import {
  Dialog,
  DialogBody,
  DialogClose,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "./ui/dialog.js";

const mentionKey = (mention: string) =>
  mention.replace(/^@/u, "").trim().toLowerCase();
const shown = (mention: string) =>
  mention.startsWith("@") ? mention : `@${mention}`;

/**
 * C-995: the mentions each version notified: the original's own, and for a
 * later version only those no earlier version had (C-994 routes just these).
 */
export function notifiedMentions(
  revisions: readonly Pick<CommentRevisionView, "mentions">[],
): readonly (readonly string[])[] {
  const seen = new Set<string>();
  return revisions.map((revision) => {
    const added: string[] = [];
    for (const mention of revision.mentions) {
      const key = mentionKey(mention);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      added.push(shown(mention));
    }
    return added;
  });
}

/** The newest version's newly notified mentions, for the save notice. */
export function lastNotified(
  revisions: readonly Pick<CommentRevisionView, "mentions">[] | undefined,
): readonly string[] {
  return revisions?.length ? (notifiedMentions(revisions).at(-1) ?? []) : [];
}

/**
 * C-995: the “已编辑” mark of an edited comment. It opens the comment's
 * versions, newest first, each with its time, the mentions it notified and
 * its full text.
 */
export function CommentHistory({
  entry,
  attachments,
}: {
  entry: TimelineEntryView;
  /** The numbers the bodies may name, the comment's own slots included. */
  attachments: AttachmentRefs;
}) {
  const revisions = entry.revisions ?? [];
  const notified = notifiedMentions(revisions);
  const latest = revisions.at(-1)?.revision;
  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button
          variant="link"
          size="content"
          aria-label={`已编辑，查看 ${entry.id} 的历史版本`}
        >
          已编辑
        </Button>
      </DialogTrigger>
      <DialogContent aria-describedby={undefined} narrowSheet>
        <DialogHeader>
          <DialogTitle>历史版本</DialogTitle>
        </DialogHeader>
        <DialogBody>
          <CommentHistoryList label={`${entry.id} 的历史版本`}>
            {revisions
              .map((revision, index) => (
                <CommentHistoryItem
                  key={revision.revision}
                  title={
                    revision.revision === 1
                      ? "原文"
                      : `第 ${revision.revision} 版${revision.revision === latest ? "（当前）" : ""}`
                  }
                  meta={
                    <>
                      <Time value={revision.created_at} />
                      {!!notified[index]?.length && (
                        <span>已通知 {notified[index].join("、")}</span>
                      )}
                    </>
                  }
                >
                  <AttachmentRefBody
                    className="markdown"
                    html={renderMarkdown(revision.body, { attachments })}
                  />
                </CommentHistoryItem>
              ))
              .reverse()}
          </CommentHistoryList>
        </DialogBody>
        <DialogFooter>
          <DialogClose asChild>
            <Button size="regular">关闭</Button>
          </DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
