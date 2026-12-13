// @vitest-environment jsdom
/**
 * C-995: the person edits their own comments on the card timeline with the
 * comment box (mentions, `#` references, files); edited comments show
 * “已编辑”, which opens every version.
 */
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  ApiError,
  type AttachmentView,
  type CardiganClient,
  type CommentEditInput,
  type EditedComment,
  type TimelineEntryView,
  type UploadAttachmentInput,
} from "../api.js";
import { missingEditedRefs, usedRefSlots } from "../attachment-refs.js";
import { CurrentMemberProvider } from "../current-member.js";
import { fakeClient, timelineEntry } from "../testing/fixtures.js";
import { notifiedMentions } from "./CommentHistory.js";
import {
  EDIT_NOTICE_MS,
  editableComment,
  Timeline,
  withSavedEdit,
} from "./Timeline.js";

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const me = { id: "M-1", name: "周明", title: "所有者", avatar: null };
const other = { id: "M-2", name: "陈晓", title: "成员", avatar: null };
const agent = { id: "E-3", name: "沈清", title: "前端工程师", avatar: null };
const AT = "2026-11-09T11:00:00Z";

const mine = (over: Partial<TimelineEntryView> = {}) =>
  timelineEntry({
    id: "C-1#2",
    event_seq: 2,
    type: "comment",
    author: "human",
    member: me,
    body: "原来的话",
    created_at: AT,
    ...over,
  });

function edited(
  input: CommentEditInput,
  previous: { body: string; mentions?: string[] }[] = [{ body: "原来的话" }],
): EditedComment {
  const mentions = [...input.body.matchAll(/@(\S+)/gu)].map((m) => `@${m[1]}`);
  const revisions = [
    ...previous.map((p, index) => ({
      revision: index + 1,
      body: p.body,
      mentions: p.mentions ?? [],
      author: "human",
      created_at: AT,
    })),
    {
      revision: previous.length + 1,
      body: input.body,
      mentions,
      author: "human",
      created_at: "2026-11-09T11:30:00Z",
    },
  ];
  return {
    id: input.entry_id,
    body: input.body,
    mentions,
    edited: {
      revision: previous.length + 1,
      at: "2026-11-09T11:30:00Z",
      by: "human",
    },
    revisions,
  };
}

function setup({
  entries = [mine()],
  attachments = [],
  client: over = {},
  withClient = true,
}: {
  entries?: TimelineEntryView[];
  attachments?: AttachmentView[];
  client?: Partial<CardiganClient>;
  withClient?: boolean;
} = {}) {
  const edits: { input: CommentEditInput; key: string | undefined }[] = [];
  const uploads: UploadAttachmentInput[] = [];
  const onEdited = vi.fn();
  const client = fakeClient({
    editComment: async (_project, _card, input, key) => {
      edits.push({ input, key });
      return edited(input);
    },
    uploadAttachment: async (_project, _card, input) => {
      uploads.push(input);
      return { id: `attachment-${100 + uploads.length}` };
    },
    mentionCandidates: async () => ({
      employees: [
        {
          id: "E-2",
          name: "薛宝钗",
          title: "前端工程师",
          avatar: null,
          related: true,
        },
      ],
    }),
    ...over,
  });
  const view = render(
    <CurrentMemberProvider value="M-1">
      <Timeline
        projectId="p-1"
        cardId="C-1"
        entries={entries}
        attachments={attachments}
        {...(withClient ? { client, onEdited } : {})}
      />
    </CurrentMemberProvider>,
  );
  return { edits, uploads, onEdited, view };
}

const box = () => screen.getByRole("region", { name: "修改评论" });
const field = () =>
  within(box()).getByLabelText("评论正文") as HTMLTextAreaElement;
const type = (value: string) =>
  fireEvent.change(field(), { target: { value } });

test("C-995 only the person's own plain comments offer “编辑”", () => {
  const entries = [
    mine(),
    mine({ id: "C-1#3", event_seq: 3, member: other }),
    timelineEntry({
      id: "C-1#4",
      event_seq: 4,
      type: "comment",
      author: "assignment:A-7",
      employee: agent,
      author_role: "frontend_engineer",
    }),
    mine({ id: "C-1#5", event_seq: 5, retracted: true }),
    mine({ id: "C-1#6", event_seq: 6, decision_id: "Q-1" }),
    mine({ id: "C-1#7", event_seq: 7 }),
    mine({ id: "C-1#8", event_seq: 8, supersedes: "C-1#7" }),
    timelineEntry({
      id: "C-1#9",
      event_seq: 9,
      type: "system",
      author: "human",
      member: me,
    }),
  ];
  setup({ entries });
  expect(
    screen
      .getAllByRole("button", { name: /^编辑评论/ })
      .map((b) => b.getAttribute("aria-label")),
  ).toEqual(["编辑评论 C-1#8", "编辑评论 C-1#2"]);
  expect(editableComment(entries[5] as never, entries, "M-1")).toBe(false);
  expect(editableComment(entries[0] as never, entries, undefined)).toBe(false);
  cleanup();
  // Without a client that can edit, no entry offers it.
  setup({ withClient: false });
  expect(screen.queryByRole("button", { name: /^编辑评论/ })).toBeNull();
});

test("C-995 “编辑” opens the comment box on the text; “保存” sends it once and the comment shows the server's version", async () => {
  vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-11-09T12:00:00Z"));
  const { edits, onEdited } = setup();
  fireEvent.click(screen.getByRole("button", { name: "编辑评论 C-1#2" }));
  expect(field().value).toBe("原来的话");
  // Unchanged text cannot be saved; other comments' “编辑” is gone meanwhile.
  expect(
    (within(box()).getByRole("button", { name: "保存" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
  expect(screen.queryByRole("button", { name: /^编辑评论/ })).toBeNull();
  type("改过的话 @reviewer");
  fireEvent.click(within(box()).getByRole("button", { name: "保存" }));
  await waitFor(() =>
    expect(screen.queryByRole("region", { name: "修改评论" })).toBeNull(),
  );
  expect(edits).toEqual([
    {
      input: {
        entry_id: "C-1#2",
        body: "改过的话 @reviewer",
        mentions: ["reviewer"],
      },
      key: expect.any(String),
    },
  ]);
  const entry = document.getElementById("entry-C-1#2") as HTMLElement;
  expect(entry.querySelector(".timeline-body")?.textContent).toContain(
    "改过的话 @reviewer",
  );
  expect(
    within(entry).getByRole("button", { name: /^已编辑/ }).textContent,
  ).toBe("已编辑");
  expect(onEdited).toHaveBeenCalledTimes(1);
  // The new mention reads as notified; the notice then goes away.
  expect(screen.getByRole("status").textContent).toBe(
    "已保存，已通知 @reviewer",
  );
  // Focus returns to the comment's “编辑”.
  expect(document.activeElement?.getAttribute("aria-label")).toBe(
    "编辑评论 C-1#2",
  );
});

test("C-995 the save notice clears after its time", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  setup();
  fireEvent.click(screen.getByRole("button", { name: "编辑评论 C-1#2" }));
  type("只改文字");
  fireEvent.click(within(box()).getByRole("button", { name: "保存" }));
  await waitFor(() =>
    expect(screen.getAllByRole("status").map((s) => s.textContent)).toContain(
      "已保存",
    ),
  );
  act(() => {
    vi.advanceTimersByTime(EDIT_NOTICE_MS);
  });
  expect(screen.getAllByRole("status").map((s) => s.textContent)).not.toContain(
    "已保存",
  );
});

test("C-995 “取消” sends nothing; with changes it asks first and only “放弃修改” discards them", async () => {
  const { edits } = setup();
  fireEvent.click(screen.getByRole("button", { name: "编辑评论 C-1#2" }));
  // Unchanged: closes at once.
  fireEvent.click(within(box()).getByRole("button", { name: "取消" }));
  expect(screen.queryByRole("region", { name: "修改评论" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "编辑评论 C-1#2" }));
  type("改了一半");
  fireEvent.click(within(box()).getByRole("button", { name: "取消" }));
  fireEvent.click(await screen.findByRole("button", { name: "继续编辑" }));
  expect(field().value).toBe("改了一半");
  fireEvent.click(within(box()).getByRole("button", { name: "取消" }));
  fireEvent.click(await screen.findByRole("button", { name: "放弃修改" }));
  await waitFor(() =>
    expect(screen.queryByRole("region", { name: "修改评论" })).toBeNull(),
  );
  expect(
    document.querySelector("#entry-C-1\\#2 .timeline-body")?.textContent,
  ).toContain("原来的话");
  expect(edits).toEqual([]);
});

test("C-995 leaving the card with unsaved changes asks; the browser asks on unload", async () => {
  setup();
  fireEvent.click(screen.getByRole("button", { name: "编辑评论 C-1#2" }));
  const unload = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(unload);
  expect(unload.defaultPrevented).toBe(false);
  type("没保存");
  const again = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(again);
  expect(again.defaultPrevented).toBe(true);
  const link = document.createElement("a");
  link.href = "#/p/p-1/cards";
  link.textContent = "卡片";
  document.body.append(link);
  fireEvent.click(link);
  expect(await screen.findByRole("button", { name: "放弃修改" })).toBeTruthy();
  link.remove();
});

test("C-995 a failed save keeps the text and shows the reason under the box; a retry of the same text reuses its key", async () => {
  let fail = true;
  const keys: (string | undefined)[] = [];
  const { onEdited } = setup({
    client: {
      editComment: async (_p, _c, input, key) => {
        keys.push(key);
        if (fail)
          throw new ApiError(409, "illegal_transition", "这条评论已被替换");
        return edited(input);
      },
    },
  });
  fireEvent.click(screen.getByRole("button", { name: "编辑评论 C-1#2" }));
  type("新的话");
  fireEvent.click(within(box()).getByRole("button", { name: "保存" }));
  const alert = await within(box()).findByRole("alert");
  expect(alert.textContent).toContain("这条评论已被替换");
  // In the box's flow, after the text and before the buttons.
  expect(alert.closest("[data-feedback-host]")).toBeTruthy();
  expect(field().value).toBe("新的话");
  expect(onEdited).not.toHaveBeenCalled();
  fail = false;
  fireEvent.click(within(box()).getByRole("button", { name: "保存" }));
  await waitFor(() =>
    expect(screen.queryByRole("region", { name: "修改评论" })).toBeNull(),
  );
  expect(keys).toHaveLength(2);
  expect(keys[1]).toBe(keys[0]);
});

test("C-995 @ in the edit box suggests employees and inserts the chosen name", async () => {
  const { edits } = setup();
  fireEvent.click(screen.getByRole("button", { name: "编辑评论 C-1#2" }));
  const input = field();
  act(() => input.focus());
  fireEvent.change(input, { target: { value: "原来的话 @薛" } });
  const option = await screen.findByRole("option", { name: /薛宝钗/ });
  fireEvent.click(option);
  expect(field().value).toBe("原来的话 @薛宝钗 ");
  fireEvent.click(within(box()).getByRole("button", { name: "保存" }));
  await waitFor(() => expect(edits).toHaveLength(1));
  expect(edits[0]?.input.body).toBe("原来的话 @薛宝钗 ");
});

test("C-995 files added while editing go to the comment in slots after its own", async () => {
  const entry = mine({ body: "见 attachment-new-1" });
  const attachments = [
    {
      id: "attachment-7",
      card_id: "C-1",
      mime: "image/png",
      size: 10,
      sha256: "a".repeat(64),
      original_filename: "a.png",
      uploaded_by: "human",
      attach_to: { kind: "timeline_entry", id: "C-1#2" },
      ref_slot: 1,
      kind: "evidence",
      download_path: "/x",
    } as unknown as AttachmentView,
  ];
  const { edits, uploads } = setup({ entries: [entry], attachments });
  fireEvent.click(screen.getByRole("button", { name: "编辑评论 C-1#2" }));
  const file = new File(["x"], "b.txt", { type: "text/plain" });
  fireEvent.drop(box(), { dataTransfer: { files: [file], types: ["Files"] } });
  await within(box()).findByText("b.txt");
  type("见 attachment-new-1 和 attachment-new-2");
  fireEvent.click(within(box()).getByRole("button", { name: "保存" }));
  await waitFor(() =>
    expect(screen.queryByRole("region", { name: "修改评论" })).toBeNull(),
  );
  expect(edits[0]?.input.body).toBe("见 attachment-new-1 和 attachment-new-2");
  expect(uploads).toMatchObject([
    {
      attach_to: { kind: "timeline_entry", id: "C-1#2" },
      ref_slot: 2,
      original_filename: "b.txt",
    },
  ]);
});

test("C-995 slot helpers: the comment's own slots stay, unknown new ones are reported", () => {
  expect(usedRefSlots("attachment-new-3 文", "C-1#2", [])).toBe(3);
  expect(
    usedRefSlots("无", "C-1#2", [
      {
        ref_slot: 4,
        attach_to: { kind: "timeline_entry", id: "C-1#2" },
      } as AttachmentView,
      {
        ref_slot: 9,
        attach_to: { kind: "timeline_entry", id: "C-1#5" },
      } as AttachmentView,
    ]),
  ).toBe(4);
  expect(
    missingEditedRefs(
      "attachment-new-1 attachment-new-3 attachment-new-4",
      2,
      [3],
    ),
  ).toEqual(["attachment-new-4"]);
});

test("C-995 “已编辑” opens every version, newest first, with its time, notified mentions and full text", async () => {
  const entry = mine({
    body: "第三版 @tester",
    mentions: ["@reviewer", "@tester"],
    edited: { revision: 3, at: "2026-11-09T11:40:00Z", by: "human" },
    revisions: [
      {
        revision: 1,
        body: "原文 @reviewer",
        mentions: ["@reviewer"],
        author: "human",
        created_at: AT,
      },
      {
        revision: 2,
        body: "第二版 @Reviewer",
        mentions: ["@Reviewer"],
        author: "human",
        created_at: "2026-11-09T11:20:00Z",
      },
      {
        revision: 3,
        body: "第三版 @tester",
        mentions: ["@reviewer", "@tester"],
        author: "human",
        created_at: "2026-11-09T11:40:00Z",
      },
    ],
  });
  setup({ entries: [entry] });
  fireEvent.click(screen.getByRole("button", { name: /^已编辑/ }));
  const dialog = await screen.findByRole("dialog", { name: "历史版本" });
  const items = within(dialog).getAllByRole("listitem");
  expect(items.map((item) => item.querySelector("p")?.textContent)).toEqual([
    expect.stringMatching(/^第 3 版（当前）.*已通知 @tester$/u),
    expect.not.stringContaining("已通知"),
    expect.stringMatching(/^原文.*已通知 @reviewer$/u),
  ]);
  expect(
    items.map((item) => item.querySelector(".markdown")?.textContent),
  ).toEqual([
    expect.stringContaining("第三版 @tester"),
    expect.stringContaining("第二版 @Reviewer"),
    expect.stringContaining("原文 @reviewer"),
  ]);
  expect(items[0]?.querySelector("time")?.getAttribute("datetime")).toBe(
    "2026-11-09T11:40:00Z",
  );
  fireEvent.click(within(dialog).getByRole("button", { name: "关闭" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

test("C-995 the saved version shows until a read brings it or a newer one", () => {
  const entry = mine();
  const saved = edited({ entry_id: "C-1#2", body: "新" });
  expect(withSavedEdit(entry, saved).body).toBe("新");
  expect(withSavedEdit(entry, undefined)).toBe(entry);
  const read = mine({
    body: "更新的",
    edited: { revision: 3, at: AT, by: "human" },
  });
  expect(withSavedEdit(read, saved)).toBe(read);
  expect(
    notifiedMentions([
      { mentions: ["@A-1"] },
      { mentions: ["@a-1", "@pm"] },
      { mentions: [] },
    ]),
  ).toEqual([["@A-1"], ["@pm"], []]);
});

test("C-995 a filter that would hide the comment being edited keeps it and its draft", () => {
  const entries = [mine()];
  const client = fakeClient({
    editComment: async (_p, _c, input) => edited(input),
  });
  const view = (typeFilter: string) => (
    <CurrentMemberProvider value="M-1">
      <Timeline
        projectId="p-1"
        cardId="C-1"
        entries={entries}
        attachments={[]}
        client={client}
        typeFilter={typeFilter}
      />
    </CurrentMemberProvider>
  );
  const { rerender } = render(view(""));
  fireEvent.click(screen.getByRole("button", { name: "编辑评论 C-1#2" }));
  type("草稿");
  rerender(view("decision"));
  expect(field().value).toBe("草稿");
});
