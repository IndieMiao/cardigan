// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import {
  ApiError,
  type AuthorPrecheck,
  type CardDetail,
  type CardiganClient,
  type NeedsDecision,
  type TemplateView,
  type UploadAttachmentInput,
} from "../api.js";
import { chooseFiles, dropFiles, pasteFiles } from "../testing/files.js";
import {
  attachment,
  card,
  cardDetail,
  fakeClient,
  NOW,
} from "../testing/fixtures.js";
import { CardDetailPage } from "../views/CardDetailPage.js";
import { MergePanel } from "../views/MergePanel.js";
import { CardNextStep, cardNextSteps } from "./CardNextStep.js";
import { shortTime } from "./MergeBatch.js";

afterEach(() => {
  cleanup();
  sessionStorage.clear();
});

const blocked = {
  ...card,
  status: "in_progress" as const,
  waiting_on: [{ kind: "blocked" as const, ref: "W-1", label: "W-1 阻塞" }],
};
const check = (status: AuthorPrecheck["status"]): AuthorPrecheck => ({
  attempt_id: "P-1",
  head_sha: "a".repeat(40),
  status,
  log_ref: "P-1.log",
});
const hold = {
  reason: "等待现场".repeat(30),
  resume_condition: "现场证据已核对",
  set_by: "human" as const,
  set_at: NOW,
};
const general: TemplateView = {
  id: "general",
  title: "通用任务",
  description: "",
  version: 1,
  builtin: true,
  status: "active",
  requires_repo: false,
  merge: "none",
  require_acceptance_criteria: false,
  work_items: [],
  primary_work_item_key: null,
  completion: { mode: "human_mark_done" },
};
const merge = (over: Partial<NeedsDecision> = {}): NeedsDecision => ({
  id: "Q-2",
  card_id: "C-1",
  related_cards: [],
  affected_cards: [],
  question: "确认合并",
  context: "",
  why: "等你确认",
  waited_ms: 0,
  trigger: "merge_confirmation",
  category: "general",
  assignment_id: null,
  status: "open",
  blocking: true,
  decider: "human",
  options: [],
  recommended: "merge",
  plain_summary: { changed: "加筛选", impact: "多一个控件", risk: "无" },
  merge_confirmation: {
    blockers: [],
    completion: null,
    deliveries: [],
    reviews: [],
    known_gaps: [],
    merge_gate_enabled: true,
    merge_check: {
      status: "passed",
      completion_id: "D-1",
      attempt_id: "attempt-1",
      checks: [],
      updated_at: NOW,
    },
  },
  ...over,
});

function panel(
  detail: CardDetail,
  {
    client = fakeClient(),
    onReveal = vi.fn(),
    markDone = vi.fn((emphasis: boolean) => (
      <button type="button" data-emphasis={emphasis}>
        标记完成
      </button>
    )),
    onSaved = vi.fn(),
  }: {
    client?: CardiganClient;
    onReveal?: ReturnType<typeof vi.fn>;
    markDone?: (emphasis: boolean) => React.ReactNode;
    onSaved?: () => void;
  } = {},
) {
  render(
    <CardNextStep
      detail={detail}
      client={client}
      projectId="p 1"
      onSaved={onSaved}
      onReveal={onReveal}
      markDone={markDone}
      mergePanel={(q, { title, mine, dockFor }) => (
        <MergePanel
          q={q}
          client={client}
          projectId="p 1"
          done={onSaved}
          title={title}
          mine={mine}
          dockFor={dockFor}
        />
      )}
    />,
  );
  const region = screen.getByRole("region", { name: "下一步" });
  return {
    region,
    title: within(region).getByRole("heading", { level: 2 }).textContent,
    emphasis: region.querySelectorAll(".ui-button-emphasis"),
    onReveal,
  };
}

test("a precheck wait reads 预检中 with its log, not a red blocker (C-567)", () => {
  const { region, title } = panel(
    cardDetail({
      card: {
        ...blocked,
        next_owners: [{ kind: "role", ref: "coder" }],
        prechecks: [check("running")],
        checking: {
          precheck: { attempt_ids: ["P-1"], waiting_items: ["W-1"] },
        },
      },
    }),
  );
  expect(
    within(region).getByRole("link", { name: "预检中" }).getAttribute("href"),
  ).toBe("/api/projects/p%201/prechecks/P-1");
  expect(region.textContent).not.toContain("W-1 阻塞");
  expect(title).not.toContain("被阻塞");
});

test("a queued precheck without a log shows plain 预检中", () => {
  const { region } = panel(
    cardDetail({
      card: {
        ...blocked,
        prechecks: [{ ...check("queued"), log_ref: undefined }],
        checking: {
          precheck: { attempt_ids: ["P-1"], waiting_items: ["W-1"] },
        },
      },
    }),
  );
  expect(screen.queryByRole("link", { name: "预检中" })).toBeNull();
  expect(region.textContent).toContain("预检中");
});

test("after the precheck fails the blocker shows as before", () => {
  const { region, title, emphasis } = panel(
    cardDetail({ card: { ...blocked, prechecks: [check("failed")] } }),
  );
  expect(region.textContent).not.toContain("预检中");
  expect(title).toBe("被阻塞");
  expect(region.textContent).toContain("W-1 阻塞");
  expect(region.dataset.mine).toBeUndefined();
  expect(emphasis).toHaveLength(0);
});

test("a running merge check reads 合并检查中", () => {
  const { region } = panel(
    cardDetail({
      card: {
        ...card,
        status: "awaiting_merge",
        waiting_on: [],
        next_owners: [],
        checking: { merge_check: { attempt_id: "M-1", status: "queued" } },
      },
    }),
  );
  expect(region.textContent).toContain("合并检查中");
});

test("waiting on someone else: owners and the step in the title, only 写评论", () => {
  const onReveal = vi.fn();
  const { region, title, emphasis } = panel(
    cardDetail({
      card: {
        ...card,
        waiting_on: [],
        next_owners: [{ kind: "role", ref: "coder", author_display: "李逵" }],
      },
    }),
    { onReveal },
  );
  expect(title).toContain("等");
  expect(title).toContain("李逵");
  expect(title).toContain("处理工作项");
  expect(region.dataset.mine).toBeUndefined();
  expect(emphasis).toHaveLength(0);
  expect(region.textContent).toContain("工作项 0/2");
  fireEvent.click(within(region).getByRole("button", { name: "写评论" }));
  expect(onReveal).toHaveBeenCalledWith("comment");
});

test("C-697: a merge waiting on you is the panel: 确认合并 is its one emphasis action", async () => {
  const recordDecision = vi.fn(async () => {});
  const onSaved = vi.fn();
  const q = merge({
    plain_summary: { changed: "a", impact: "b", risk: "删库" },
  });
  const { region, title, emphasis } = panel(
    cardDetail({
      card: {
        ...card,
        status: "awaiting_merge",
        waiting_on: [{ kind: "decision", ref: "Q-2", label: "等你确认合并" }],
      },
      merge_confirmations: [q],
      decisions: [q],
    }),
    { client: fakeClient({ recordDecision }), onSaved },
  );
  expect(title).toBe("等你确认合并Q-2");
  expect(region.dataset.mine).toBe("true");
  expect([...emphasis].map((b) => b.textContent)).toEqual(["确认合并"]);
  expect(region.textContent).toContain("合并检查：");
  expect(within(region).getByRole("note").textContent).toContain("删库");
  const actions = within(
    within(region).getByRole("group", { name: "合并处理操作" }),
  );
  expect(
    actions
      .getAllByRole("button")
      .map((b) => b.getAttribute("aria-label") ?? b.textContent),
  ).toEqual(["确认合并", "暂不合并", "退回修改", "更多合并操作"]);
  fireEvent.click(emphasis[0] as HTMLElement);
  await waitFor(() =>
    expect(recordDecision).toHaveBeenCalledWith(
      "p 1",
      "Q-2",
      "merge",
      "",
      expect.any(String),
    ),
  );
  expect(onSaved).toHaveBeenCalled();
});

test("C-697: 合并详情 opens the folded evidence below the panel", () => {
  const { region } = panel(
    cardDetail({
      card: { ...card, status: "awaiting_merge" },
      merge_confirmations: [merge()],
    }),
  );
  const toggle = within(region).getByRole("button", { name: "合并详情" });
  const details = document.getElementById(
    toggle.getAttribute("aria-controls") ?? "",
  );
  expect(details?.hidden).toBe(true);
  expect(region.contains(details)).toBe(true);
  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(details?.hidden).toBe(false);
  expect(details?.textContent).toContain("要合并的交付（0 项）");
  expect(details?.textContent).toContain("审核与验收（0 项）");
  fireEvent.click(toggle);
  expect(details?.hidden).toBe(true);
});

test("a merge PM confirms is not yours: 接手处理 leads until you take it over", async () => {
  const q = merge({ decider: "role:pm" });
  const { region, title, emphasis } = panel(
    cardDetail({
      card: { ...card, status: "awaiting_merge", waiting_on: [] },
      merge_confirmations: [q],
    }),
  );
  expect(title).toBe("等 PM 确认合并Q-2");
  expect(region.dataset.mine).toBeUndefined();
  // C-687 §3.2: before a takeover, 接手处理 is the panel's only main action.
  expect([...emphasis].map((e) => e.textContent)).toEqual(["接手处理"]);
  expect(within(region).queryByRole("button", { name: "确认合并" })).toBeNull();
  expect(within(region).getByRole("button", { name: "合并详情" })).toBeTruthy();
  fireEvent.click(within(region).getByRole("button", { name: "接手处理" }));
  fireEvent.click(await screen.findByRole("button", { name: "确认接手" }));
  await waitFor(() =>
    expect(
      within(region).getByRole("button", { name: "确认合并" }).className,
    ).toContain("ui-button-emphasis"),
  );
  expect(within(region).queryByRole("button", { name: "接手处理" })).toBeNull();
  await waitFor(() =>
    expect(document.activeElement).toBe(
      within(region).getByRole("group", { name: "合并处理操作" }),
    ),
  );
});

test("C-777: a system merge confirmation stuck past the threshold offers the human a takeover", async () => {
  const recordDecision = vi.fn(async () => {});
  const awaiting = {
    ...card,
    status: "awaiting_merge" as const,
    waiting_on: [],
  };
  // Not yet stalled: nothing to take over.
  const fresh = merge({ decider: "system", waited_ms: 60_000 });
  expect(
    cardNextSteps(cardDetail({ card: awaiting, merge_confirmations: [fresh] }))
      .current.kind,
  ).not.toBe("merge-system");
  const q = merge({ decider: "system", waited_ms: 31 * 60_000 });
  const { region, title, emphasis } = panel(
    cardDetail({ card: awaiting, merge_confirmations: [q] }),
    { client: fakeClient({ recordDecision }) },
  );
  expect(title).toBe("系统合并确认未决Q-2");
  expect(region.dataset.mine).toBeUndefined();
  expect([...emphasis].map((e) => e.textContent)).toEqual(["接手处理"]);
  expect(within(region).queryByRole("button", { name: "确认合并" })).toBeNull();
  fireEvent.click(within(region).getByRole("button", { name: "接手处理" }));
  expect((await screen.findByRole("dialog")).textContent).toContain(
    "接手系统合并确认",
  );
  fireEvent.click(screen.getByRole("button", { name: "确认接手" }));
  const confirm = await within(region).findByRole("button", {
    name: "确认合并",
  });
  fireEvent.click(confirm);
  await waitFor(() =>
    expect(recordDecision).toHaveBeenCalledWith(
      "p 1",
      "Q-2",
      "merge",
      "",
      expect.any(String),
    ),
  );
});

test("a failed merge check after confirming still waits on you: 重新检查 leads", async () => {
  const recheckMerge = vi.fn(async () => {});
  const q = merge({
    status: "resolved",
    merge_confirmation: {
      ...(merge().merge_confirmation as NonNullable<
        NeedsDecision["merge_confirmation"]
      >),
      merge_check: {
        status: "failed",
        completion_id: "D-1",
        attempt_id: "attempt-1",
        checks: [],
        updated_at: NOW,
      },
    },
  });
  const { region, title, emphasis } = panel(
    cardDetail({
      card: { ...card, status: "awaiting_merge", waiting_on: [] },
      merge_confirmations: [q],
    }),
    { client: fakeClient({ recheckMerge }) },
  );
  expect(title).toBe("合并检查未通过Q-2");
  expect([...emphasis].map((b) => b.textContent)).toEqual(["重新检查"]);
  expect(
    within(region)
      .getAllByRole("button")
      .map((b) => b.getAttribute("aria-label") ?? b.textContent),
  ).toEqual(["合并详情", "重新检查", "退回修改"]);
  fireEvent.click(emphasis[0] as HTMLElement);
  await waitFor(() =>
    expect(recheckMerge).toHaveBeenCalledWith(
      "p 1",
      "C-1",
      "D-1",
      expect.any(String),
    ),
  );
});

test("a confirmed merge waiting for its check is not yours: only 退回修改", () => {
  const q = merge({ status: "resolved" });
  const { region, title, emphasis } = panel(
    cardDetail({
      card: { ...card, status: "awaiting_merge", waiting_on: [] },
      merge_confirmations: [q],
    }),
  );
  expect(title).toBe("已确认合并Q-2");
  expect(region.dataset.mine).toBeUndefined();
  expect(emphasis).toHaveLength(0);
  expect(
    within(within(region).getByRole("group", { name: "合并处理操作" }))
      .getAllByRole("button")
      .map((b) => b.textContent),
  ).toEqual(["退回修改"]);
});

test("C-803: a confirmed merge held by a merge window says which window and when it expires", () => {
  const q = merge({ status: "resolved" });
  const at = (ms: number) => new Date(Date.parse(NOW) + ms).toISOString();
  const { title } = panel(
    cardDetail({
      card: {
        ...card,
        status: "awaiting_merge",
        waiting_on: [],
        merge_stage: {
          stage: "held_by_window",
          protecting_card_id: "C-9",
          protecting_files: ["a.ts"],
          protecting_expires_at: at(3_600_000),
          held_since: NOW,
          release_at: at(7_200_000),
        },
      },
      merge_confirmations: [q],
    }),
  );
  expect(title).toBe(
    `等待合并窗口：保护 C-9 · ${shortTime(at(3_600_000))} 到期 · ${shortTime(at(7_200_000))} 起可进批次Q-2`,
  );
});

const decision = (over: Partial<NeedsDecision> = {}): NeedsDecision =>
  merge({
    id: "Q-3",
    trigger: null,
    question: "放哪里？",
    options: [
      { key: "a", description: "侧栏底部", impact: "与现有习惯一致" },
      { key: "b", description: "侧栏顶部", impact: "更显眼" },
    ],
    recommended: "a",
    merge_confirmation: null,
    plain_summary: undefined,
    ...over,
  });
const advice = {
  version: 1,
  option: "a",
  rationale: "习惯",
  by: "assignment:A-1",
  at: NOW,
  stale: false,
};
const quiet = { ...card, waiting_on: [] };
/** C-1036: the panel's one emphasis button. */
const primary = (region: HTMLElement) => {
  const button = region.querySelector<HTMLButtonElement>(
    "[data-next-actions] .ui-button-emphasis",
  );
  if (!button) throw new Error("no emphasis button");
  return button;
};
/** The panel's action buttons by accessible name, in order. */
const actionNames = (region: HTMLElement) =>
  [...region.querySelectorAll("[data-next-actions] [data-ui='button']")].map(
    (b) => b.getAttribute("aria-label") ?? b.textContent,
  );
const openMenu = (region: HTMLElement, trigger = "其它选项") =>
  fireEvent.keyDown(within(region).getByRole("button", { name: trigger }), {
    key: "ArrowDown",
  });
/** The ⋯ menu's items (name, then the muted detail), left open. */
async function menuItems(region: HTMLElement, trigger = "其它选项") {
  openMenu(region, trigger);
  await screen.findByRole("menu");
  return screen.getAllByRole("menuitem").map((item) => item.textContent);
}
/** Picks one item of the panel's menu (⋯ or 选择方案). */
async function pickMenu(region: HTMLElement, item: string | RegExp) {
  const trigger = within(region).queryByRole("button", { name: "其它选项" })
    ? "其它选项"
    : "选择方案";
  openMenu(region, trigger);
  fireEvent.click(await screen.findByRole("menuitem", { name: item }));
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
}

test("C-1036: a fresh suggestion is the one emphasis button and answers in one click; more items are counted", async () => {
  const suggested = decision({ suggestion: advice });
  const recordDecision = vi.fn().mockResolvedValue(undefined);
  const onSaved = vi.fn();
  const detail = cardDetail({
    card: {
      ...card,
      waiting_on: [
        { kind: "decision", ref: "Q-3", label: "等你拍板" },
        { kind: "human_action", ref: "H-4", label: "等你执行 H-4" },
      ],
    },
    decisions: [suggested],
  });
  const { region, title, emphasis } = panel(detail, {
    client: fakeClient({ recordDecision }),
    onSaved,
  });
  expect(title).toBe("等你拍板Q-3还有 1 件");
  expect(region.textContent).toContain("放哪里？");
  expect(region.textContent).not.toContain("Needs You");
  expect(within(region).queryByRole("link", { name: "处理拍板" })).toBeNull();
  expect(
    within(region)
      .getByRole("link", { name: "还有 1 件" })
      .getAttribute("href"),
  ).toBe("#/p/p%201/needs-you");
  // No option rows and no text box until you ask for one.
  expect(within(region).queryAllByRole("radio")).toHaveLength(0);
  expect(within(region).queryByRole("textbox")).toBeNull();
  expect(emphasis).toHaveLength(1);
  expect(emphasis[0]?.textContent).toBe("侧栏底部");
  expect(actionNames(region)).toEqual(["侧栏底部", "其它选项"]);
  // The rationale is on the button's tooltip, not a line of its own.
  expect(region.textContent).not.toContain("习惯");
  fireEvent.focus(emphasis[0] as HTMLElement);
  expect((await screen.findByRole("tooltip")).textContent).toContain(
    "建议：侧栏底部（习惯）",
  );
  // The other option, a supplement and your own answer are in the menu.
  expect(await menuItems(region)).toEqual([
    "侧栏顶部更显眼",
    "加补充说明…",
    "其他（自己填写）…",
  ]);
  fireEvent.keyDown(document.activeElement as Element, { key: "Escape" });
  fireEvent.click(emphasis[0] as HTMLElement);
  await waitFor(() =>
    expect(recordDecision).toHaveBeenCalledWith(
      "p 1",
      "Q-3",
      "a",
      "",
      expect.any(String),
    ),
  );
  expect(recordDecision).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
});

test("C-1036: another option answers from the ⋯ menu in one pick", async () => {
  const recordDecision = vi.fn().mockResolvedValue(undefined);
  const { region } = panel(
    cardDetail({ card: quiet, decisions: [decision()] }),
    { client: fakeClient({ recordDecision }) },
  );
  await pickMenu(region, /^侧栏顶部/u);
  await waitFor(() =>
    expect(recordDecision).toHaveBeenCalledWith(
      "p 1",
      "Q-3",
      "b",
      "",
      expect.any(String),
    ),
  );
});

test("C-900: “加补充说明” opens the words and files; any option takes them; a refusal keeps them", async () => {
  const recordDecision = vi
    .fn()
    .mockRejectedValueOnce(new Error("拍板已结束"))
    .mockResolvedValue(undefined);
  const uploads: UploadAttachmentInput[] = [];
  const onSaved = vi.fn();
  const { region } = panel(
    cardDetail({
      card: quiet,
      decisions: [decision({ card_id: "C-1" })],
    }),
    {
      client: fakeClient({
        recordDecision,
        uploadAttachment: async (_p, _c, input) => {
          uploads.push(input);
          return { id: "F-3" };
        },
      }),
      onSaved,
    },
  );
  expect(
    within(region).queryByRole("button", { name: "上传附件 Q-3" }),
  ).toBeNull();
  await pickMenu(region, "加补充说明…");
  const words = within(region).getByLabelText(
    "Q-3 补充说明",
  ) as HTMLTextAreaElement;
  expect(words.required).toBe(false);
  expect(document.activeElement).toBe(words);
  fireEvent.change(words, { target: { value: "顶部更显眼" } });
  chooseFiles(
    region,
    "Q-3",
    new File(["png"], "mock.png", { type: "image/png" }),
  );
  expect(primary(region).disabled).toBe(true);
  await waitFor(() => expect(primary(region).disabled).toBe(false));
  expect(uploads.map((u) => u.attach_to)).toEqual([
    { kind: "decision", id: "Q-3" },
  ]);
  await pickMenu(region, /^侧栏顶部/u);
  expect(await within(region).findByText("拍板已结束")).toBeTruthy();
  expect(recordDecision).toHaveBeenLastCalledWith(
    "p 1",
    "Q-3",
    "b",
    "顶部更显眼",
    expect.any(String),
    false,
    undefined,
    undefined,
    undefined,
    ["F-3"],
  );
  expect(words.value).toBe("顶部更显眼");
  expect(
    within(region).getByRole("list", { name: "Q-3 的附件" }).textContent,
  ).toContain("mock.png");
  await pickMenu(region, /^侧栏顶部/u);
  await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  expect(uploads).toHaveLength(1);
  expect(recordDecision.mock.calls[1]?.[4]).toBe(
    recordDecision.mock.calls[0]?.[4],
  );
});

test("C-1036: “不加补充说明” closes the words; the button then sends neither words nor files", async () => {
  const recordDecision = vi.fn().mockResolvedValue(undefined);
  const { region } = panel(
    cardDetail({ card: quiet, decisions: [decision({ card_id: "C-1" })] }),
    {
      client: fakeClient({
        recordDecision,
        uploadAttachment: async () => ({ id: "F-3" }),
      }),
    },
  );
  await pickMenu(region, "加补充说明…");
  fireEvent.change(within(region).getByLabelText("Q-3 补充说明"), {
    target: { value: "顶部更显眼" },
  });
  chooseFiles(region, "Q-3", new File(["png"], "a.png", { type: "image/png" }));
  await waitFor(() => expect(primary(region).disabled).toBe(false));
  await pickMenu(region, "不加补充说明");
  expect(within(region).queryByLabelText("Q-3 补充说明")).toBeNull();
  expect(within(region).queryByRole("list", { name: "Q-3 的附件" })).toBe(null);
  fireEvent.click(primary(region));
  await waitFor(() =>
    expect(recordDecision).toHaveBeenCalledWith(
      "p 1",
      "Q-3",
      "a",
      "",
      expect.any(String),
    ),
  );
});

test("C-941: a screenshot pasted or a file dropped into the words joins the decision's files", async () => {
  const uploads: UploadAttachmentInput[] = [];
  const recordDecision = vi.fn().mockResolvedValue(undefined);
  const { region } = panel(
    cardDetail({
      card: quiet,
      decisions: [decision({ card_id: "C-1" })],
    }),
    {
      client: fakeClient({
        recordDecision,
        attachmentMaxBytes: () => 20 * 1048576,
        uploadAttachment: async (_p, _c, input) => {
          uploads.push(input);
          return { id: `F-${uploads.length}` };
        },
      }),
    },
  );
  await pickMenu(region, "加补充说明…");
  const words = within(region).getByLabelText(
    "Q-3 补充说明",
  ) as HTMLTextAreaElement;
  expect(words.placeholder).toBe(
    "可以粘贴图片或拖入文件；单个文件不超过 20 MiB",
  );
  pasteFiles(words);
  pasteFiles(words, new File(["png"], "shot.png", { type: "image/png" }));
  dropFiles(words, new File(["log"], "run.log", { type: "text/plain" }));
  await waitFor(() => expect(uploads).toHaveLength(2));
  expect(uploads.map((u) => [u.original_filename, u.attach_to])).toEqual([
    ["shot.png", { kind: "decision", id: "Q-3" }],
    ["run.log", { kind: "decision", id: "Q-3" }],
  ]);
  await waitFor(() => expect(primary(region).disabled).toBe(false));
  fireEvent.click(primary(region));
  await waitFor(() =>
    expect(recordDecision).toHaveBeenCalledWith(
      "p 1",
      "Q-3",
      "a",
      "",
      expect.any(String),
      false,
      undefined,
      undefined,
      undefined,
      ["F-1", "F-2"],
    ),
  );
});

test("C-1036: only “其他（自己填写）” opens your decision, required; 取消 closes it and keeps the words", async () => {
  const { region } = panel(
    cardDetail({ card: quiet, decisions: [decision()] }),
  );
  expect(within(region).queryByRole("textbox")).toBeNull();
  await pickMenu(region, "其他（自己填写）…");
  const field = within(region).getByLabelText(
    "Q-3 你的决定",
  ) as HTMLTextAreaElement;
  expect(field.required).toBe(true);
  expect(document.activeElement).toBe(field);
  expect(within(region).queryByLabelText("Q-3 补充说明")).toBeNull();
  // Your answer is the one action now; the options wait behind 取消.
  expect(actionNames(region)).toEqual(["提交", "取消"]);
  expect(primary(region).textContent).toBe("提交");
  fireEvent.change(field, { target: { value: "放到页脚" } });
  fireEvent.click(within(region).getByRole("button", { name: "取消" }));
  expect(within(region).queryByRole("textbox")).toBeNull();
  expect(actionNames(region)).toEqual(["侧栏底部", "其它选项"]);
  await pickMenu(region, "其他（自己填写）…");
  expect(
    (within(region).getByLabelText("Q-3 你的决定") as HTMLTextAreaElement)
      .value,
  ).toBe("放到页脚");
});

test("C-1036: without a suggestion the raiser's recommendation is the button; with none you choose from the menu", async () => {
  const recordDecision = vi.fn().mockResolvedValue(undefined);
  const { region } = panel(
    cardDetail({
      card: {
        ...card,
        waiting_on: [{ kind: "decision", ref: "Q-3", label: "等你拍板" }],
      },
      decisions: [decision({ recommended: "b" })],
    }),
    { client: fakeClient({ recordDecision }) },
  );
  expect(primary(region).textContent).toBe("侧栏顶部");
  fireEvent.focus(primary(region));
  expect((await screen.findByRole("tooltip")).textContent).toContain(
    "推荐：侧栏顶部（更显眼）",
  );
  fireEvent.click(primary(region));
  await waitFor(() =>
    expect(recordDecision).toHaveBeenCalledWith(
      "p 1",
      "Q-3",
      "b",
      "",
      expect.any(String),
    ),
  );
  cleanup();
  const none = panel(
    cardDetail({ card: quiet, decisions: [decision({ recommended: "" })] }),
  );
  expect(none.emphasis).toHaveLength(0);
  expect(actionNames(none.region)).toEqual(["选择方案"]);
  expect(await menuItems(none.region, "选择方案")).toEqual([
    "侧栏底部与现有习惯一致",
    "侧栏顶部更显眼",
    "加补充说明…",
    "其他（自己填写）…",
  ]);
});

test("C-698: an expired suggestion, or one with newer progress, is shown but is not the button", async () => {
  const { region, emphasis } = panel(
    cardDetail({
      card: quiet,
      decisions: [decision({ suggestion: { ...advice, stale: true } })],
    }),
  );
  expect(region.textContent).toContain("建议：侧栏底部（习惯）");
  expect(within(region).getByText("已过期")).toBeTruthy();
  expect(emphasis).toHaveLength(0);
  expect(actionNames(region)).toEqual(["选择方案"]);
  expect(await menuItems(region, "选择方案")).toContain(
    "侧栏底部与现有习惯一致",
  );
  cleanup();
  const progressed = panel(
    cardDetail({
      card: quiet,
      decisions: [
        decision({
          suggestion: {
            ...advice,
            progress: { count: 2, token: "t", entries: [] },
          },
        }),
      ],
    }),
  );
  expect(progressed.region.textContent).toContain("建议生成后有 2 条新进展");
  expect(progressed.emphasis).toHaveLength(0);
});

test("C-810: the plain summary sits under the question, the human-only reason in 详细信息", () => {
  const { region } = panel(
    cardDetail({
      card: quiet,
      decisions: [
        decision({
          human_required_reason: "改角色规则",
          plain_summary: {
            changed: "调整入口",
            impact: "找设置更快",
            risk: "无",
          },
        }),
      ],
    }),
  );
  const text = region.textContent ?? "";
  // Question, what changed, impact, risk, then 详细信息 and the buttons.
  expect(text.indexOf("放哪里？")).toBeLessThan(text.indexOf("调整入口"));
  expect(text.indexOf("调整入口")).toBeLessThan(text.indexOf("找设置更快"));
  expect(text).toContain("风险无");
  const reason = within(region).getByText("改角色规则");
  const details = reason.closest("details");
  expect(details?.querySelector("summary")?.textContent).toBe("详细信息");
  expect(details?.open).toBe(false);
  expect(text.indexOf("找设置更快")).toBeLessThan(
    text.indexOf("须由你亲自决定"),
  );
});

test("C-1036: attachments and criteria fold into 详细信息, which counts them", () => {
  const { region } = panel(
    cardDetail({
      card: quiet,
      decisions: [
        decision({
          attachments: [
            attachment({ id: "F-1", original_filename: "a.png" }),
            attachment({ id: "F-2", original_filename: "b.png" }),
          ],
          attachments_omitted: 1,
          acceptance_criteria_snapshot: ["亮暗截图", "测试通过"],
        }),
      ],
    }),
  );
  const details = within(region)
    .getByText("详细信息 · 附件 3 · 验收标准 2")
    .closest("details");
  expect(details?.open).toBe(false);
  expect(
    within(details as HTMLElement).getByRole("list", { name: "拍板附件" }),
  ).toBeTruthy();
  expect(
    within(details as HTMLElement)
      .getAllByRole("listitem")
      .map((li) => li.textContent),
  ).toEqual(expect.arrayContaining(["亮暗截图", "测试通过"]));
  expect(details?.textContent).toContain("还有 1 个");
  // Nothing of it outside the fold.
  const outside = [...region.querySelectorAll("[role=list], ol")].filter(
    (list) => !details?.contains(list),
  );
  expect(outside).toHaveLength(0);
});

test("C-698: “其他” needs your words; a failure stays in the panel with the words kept", async () => {
  const recordDecision = vi
    .fn()
    .mockRejectedValueOnce(new Error("网络断开"))
    .mockResolvedValue(undefined);
  const onSaved = vi.fn();
  const { region } = panel(
    cardDetail({ card: quiet, decisions: [decision()] }),
    {
      client: fakeClient({ recordDecision }),
      onSaved,
    },
  );
  await pickMenu(region, "其他（自己填写）…");
  const words = within(region).getByLabelText(
    "Q-3 你的决定",
  ) as HTMLTextAreaElement;
  expect(words.required).toBe(true);
  fireEvent.click(primary(region));
  expect(recordDecision).not.toHaveBeenCalled();
  fireEvent.change(words, { target: { value: "  " } });
  fireEvent.click(primary(region));
  expect(recordDecision).not.toHaveBeenCalled();
  fireEvent.change(words, { target: { value: "放到设置页里" } });
  fireEvent.click(primary(region));
  await waitFor(() =>
    expect(within(region).getByRole("alert").textContent).toContain("网络断开"),
  );
  expect(onSaved).not.toHaveBeenCalled();
  expect(
    (within(region).getByLabelText("Q-3 你的决定") as HTMLTextAreaElement)
      .value,
  ).toBe("放到设置页里");
  fireEvent.click(primary(region));
  await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  expect(recordDecision).toHaveBeenNthCalledWith(
    1,
    "p 1",
    "Q-3",
    "_other",
    "放到设置页里",
    expect.any(String),
  );
  // The retry reuses the same idempotency key.
  expect(recordDecision.mock.calls[1]?.[4]).toBe(
    recordDecision.mock.calls[0]?.[4],
  );
});

test("C-1036: unsent words survive leaving the card; an accepted answer clears them", async () => {
  const recordDecision = vi.fn().mockResolvedValue(undefined);
  const detail = cardDetail({ card: quiet, decisions: [decision()] });
  const first = panel(detail);
  await pickMenu(first.region, "其他（自己填写）…");
  fireEvent.change(within(first.region).getByLabelText("Q-3 你的决定"), {
    target: { value: "放到页脚" },
  });
  cleanup();
  const back = panel(detail, { client: fakeClient({ recordDecision }) });
  const field = within(back.region).getByLabelText(
    "Q-3 你的决定",
  ) as HTMLTextAreaElement;
  expect(field.value).toBe("放到页脚");
  fireEvent.click(primary(back.region));
  await waitFor(() => expect(recordDecision).toHaveBeenCalledTimes(1));
  cleanup();
  const again = panel(detail);
  expect(within(again.region).queryByRole("textbox")).toBeNull();
});

test("C-698: decisions with their own controls (review limit, rework, cleanup) still open Needs You", () => {
  for (const trigger of [
    "review_limit",
    "accepted_delivery_rework",
    "worktree_cleanup",
  ]) {
    const { region } = panel(
      cardDetail({
        card: {
          ...card,
          waiting_on: [{ kind: "decision", ref: "Q-3", label: "等你拍板" }],
        },
        decisions: [decision({ trigger })],
      }),
    );
    expect(within(region).queryAllByRole("radio")).toHaveLength(0);
    expect(
      within(region)
        .getByRole("link", { name: "处理拍板" })
        .getAttribute("href"),
    ).toBe("#/p/p%201/needs-you");
    cleanup();
  }
});

test("C-698: a non-blocking decision for you takes the panel; one PM decides does not", () => {
  const steps = (q: NeedsDecision) =>
    cardNextSteps(
      cardDetail({
        card: { ...card, next_owners: [{ kind: "role", ref: "coder" }] },
        decisions: [q],
      }),
    ).current.kind;
  expect(steps(decision({ blocking: false }))).toBe("decision");
  expect(steps(decision({ decider: "role:pm" }))).not.toBe("decision");
  expect(steps(decision({ status: "resolved" }))).not.toBe("decision");
});

test("a decision PM decides is not yours", () => {
  const q = merge({ id: "Q-3", trigger: null, decider: "role:pm" });
  const { current } = cardNextSteps(
    cardDetail({
      card: {
        ...card,
        waiting_on: [{ kind: "decision", ref: "Q-3", label: "等 PM 拍板" }],
        next_owners: [{ kind: "role", ref: "pm" }],
      },
      decisions: [q],
    }),
  );
  expect(current).toEqual({ kind: "others", step: "处理拍板" });
});

test("C-900: a human action on a development card is completed in the panel", () => {
  const { region, title, emphasis } = panel(
    cardDetail({
      card: {
        ...card,
        waiting_on: [{ kind: "human_action", ref: "H-4", label: "等你执行" }],
      },
      human_actions: [
        {
          id: "H-4",
          card_id: "C-1",
          instructions: "轮换凭据",
          why_human: "",
          expected_return: "",
          status: "open",
        },
      ],
    }),
  );
  expect(title).toBe("等你执行H-4");
  expect(region.textContent).toContain("轮换凭据");
  expect(emphasis).toHaveLength(1);
  expect(emphasis[0]?.textContent).toBe("确认已完成");
  expect(within(region).queryByRole("link", { name: "处理人工事项" })).toBe(
    null,
  );
  expect(within(region).getByLabelText("H-4 执行结果")).toBeTruthy();
  expect(
    within(region).getByRole("button", { name: "上传附件 H-4" }),
  ).toBeTruthy();
});

test("C-900: a device prompt still opens Needs You", () => {
  const { region, emphasis } = panel(
    cardDetail({
      card: {
        ...card,
        waiting_on: [{ kind: "human_action", ref: "H-4", label: "等你执行" }],
      },
      human_actions: [
        {
          id: "H-4",
          card_id: "C-1",
          instructions: "启用设备",
          why_human: "",
          expected_return: "",
          status: "open",
          device_enablement: { phase: "enable" },
        },
      ],
    }),
  );
  expect(emphasis).toHaveLength(1);
  expect(within(region).queryByLabelText("H-4 执行结果")).toBeNull();
  expect(
    within(region)
      .getByRole("link", { name: "处理人工事项" })
      .getAttribute("href"),
  ).toBe("#/p/p%201/needs-you");
});

test("C-891/C-1036: the first quick result is the action's one-click emphasis button", async () => {
  const quick = [
    { key: "done", label: "已执行 /clear", text: "已在会话执行 /clear" },
  ];
  let release: (() => void) | undefined;
  const completeActionOption = vi
    .fn()
    .mockRejectedValueOnce(new Error("待办已被关闭"))
    .mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
  const onSaved = vi.fn();
  const { region, emphasis } = panel(
    cardDetail({
      card: {
        ...card,
        waiting_on: [{ kind: "human_action", ref: "H-4", label: "等你执行" }],
      },
      human_actions: [
        {
          id: "H-4",
          instructions: "清理会话",
          why_human: "",
          expected_return: "",
          status: "open",
          quick_results: quick,
        },
      ],
    }),
    { client: fakeClient({ completeActionOption }), onSaved },
  );
  expect(emphasis).toHaveLength(1);
  const option = within(region).getByRole("button", {
    name: "已执行 /clear H-4",
  });
  expect(option.textContent).toBe("已执行 /clear");
  expect(option).toBe(emphasis[0]);
  expect(within(region).queryByRole("textbox")).toBeNull();
  expect(actionNames(region)).toEqual([
    "已执行 /clear H-4",
    "其它选项",
    "写评论",
  ]);

  // C-900: nothing written or attached: the option alone, in one click.
  fireEvent.click(option);
  expect(await within(region).findByText("待办已被关闭")).toBeTruthy();
  expect(onSaved).not.toHaveBeenCalled();
  fireEvent.click(option);
  await waitFor(() => expect(completeActionOption).toHaveBeenCalledTimes(2));
  expect((option as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(option);
  expect(completeActionOption).toHaveBeenCalledTimes(2);
  expect(completeActionOption.mock.calls[1]).toEqual([
    "p 1",
    "H-4",
    "done",
    completeActionOption.mock.calls[0]?.[3],
  ]);
  await act(async () => release?.());
  await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
});

test("C-1036: the action's other quick results and your own result are in the ⋯ menu", async () => {
  const completeActionOption = vi.fn().mockResolvedValue(undefined);
  const completeAction = vi.fn().mockResolvedValue(undefined);
  const action = {
    id: "H-4",
    card_id: "C-1",
    instructions: "清理会话",
    why_human: "",
    expected_return: "",
    status: "open",
    quick_results: [
      { key: "cleared", label: "已执行 /clear", text: "已清空" },
      { key: "ended", label: "会话已结束", text: "不需要清理" },
    ],
  };
  const detail = cardDetail({
    card: {
      ...card,
      waiting_on: [{ kind: "human_action", ref: "H-4", label: "等你执行" }],
    },
    human_actions: [action],
  });
  const { region } = panel(detail, {
    client: fakeClient({ completeActionOption, completeAction }),
  });
  expect(await menuItems(region)).toEqual([
    "会话已结束",
    "加补充说明…",
    "其他（自己填写）…",
  ]);
  fireEvent.click(await screen.findByRole("menuitem", { name: "会话已结束" }));
  await waitFor(() =>
    expect(completeActionOption).toHaveBeenCalledWith(
      "p 1",
      "H-4",
      "ended",
      expect.any(String),
    ),
  );
  cleanup();
  const own = panel(detail, {
    client: fakeClient({ completeActionOption, completeAction }),
  }).region;
  await pickMenu(own, "其他（自己填写）…");
  expect(actionNames(own)).toEqual(["确认已完成", "取消", "写评论"]);
  const result = within(own).getByLabelText("H-4 执行结果");
  expect(document.activeElement).toBe(result);
  expect(primary(own).disabled).toBe(true);
  fireEvent.change(result, { target: { value: "手动清理了" } });
  fireEvent.click(primary(own));
  await waitFor(() =>
    expect(completeAction).toHaveBeenCalledWith(
      "p 1",
      "H-4",
      "手动清理了",
      expect.any(String),
    ),
  );
});

test("C-900: an action without quick results is completed with its result and files", async () => {
  let fail = true;
  const uploads: UploadAttachmentInput[] = [];
  const uploadAttachment = vi.fn(
    async (_p: string, _c: string, input: UploadAttachmentInput) => {
      if (fail) {
        fail = false;
        throw new Error("网络中断");
      }
      uploads.push(input);
      return { id: "F-7" };
    },
  );
  const completeAction = vi
    .fn()
    .mockRejectedValueOnce(new Error("待办已被关闭"))
    .mockResolvedValue(undefined);
  const onSaved = vi.fn();
  const { region } = panel(
    cardDetail({
      card: {
        ...card,
        waiting_on: [{ kind: "human_action", ref: "H-4", label: "等你执行" }],
      },
      human_actions: [
        {
          id: "H-4",
          card_id: "C-1",
          instructions: "轮换凭据",
          why_human: "",
          expected_return: "",
          status: "open",
        },
      ],
    }),
    { client: fakeClient({ uploadAttachment, completeAction }), onSaved },
  );
  const confirm = within(region).getByRole("button", {
    name: "确认已完成",
  }) as HTMLButtonElement;
  expect(confirm.disabled).toBe(true);
  fireEvent.change(within(region).getByLabelText("H-4 执行结果"), {
    target: { value: "已轮换" },
  });
  expect(confirm.disabled).toBe(false);
  // Uploaded as soon as chosen, to the action; a failure stays on the file.
  chooseFiles(region, "H-4", new File(["log"], "run.log", { type: "" }));
  expect(await within(region).findByText(/run\.log：.*网络中断/u)).toBeTruthy();
  expect(confirm.disabled).toBe(false);

  // The submit retries the upload, then names it; a refusal keeps all.
  fireEvent.click(confirm);
  expect(await within(region).findByText("待办已被关闭")).toBeTruthy();
  expect(uploads.map((u) => u.attach_to)).toEqual([
    { kind: "human_action", id: "H-4" },
  ]);
  expect(uploadAttachment.mock.calls[1]?.[3]).toBe(
    uploadAttachment.mock.calls[0]?.[3],
  );
  expect(completeAction).toHaveBeenLastCalledWith(
    "p 1",
    "H-4",
    "已轮换",
    expect.any(String),
    undefined,
    ["F-7"],
  );
  expect(
    (within(region).getByLabelText("H-4 执行结果") as HTMLTextAreaElement)
      .value,
  ).toBe("已轮换");
  expect(
    within(region).getByRole("list", { name: "H-4 的附件" }).textContent,
  ).toContain("run.log");
  expect(onSaved).not.toHaveBeenCalled();

  fireEvent.click(confirm);
  await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  // Not uploaded twice; the retry reuses the write's key.
  expect(uploads).toHaveLength(1);
  expect(completeAction.mock.calls[1]?.[3]).toBe(
    completeAction.mock.calls[0]?.[3],
  );
});

test("C-941: the action's result box takes dropped files and pasted screenshots", async () => {
  const uploads: UploadAttachmentInput[] = [];
  const { region } = panel(
    cardDetail({
      card: {
        ...card,
        waiting_on: [{ kind: "human_action", ref: "H-4", label: "等你执行" }],
      },
      human_actions: [
        {
          id: "H-4",
          card_id: "C-1",
          instructions: "轮换凭据",
          why_human: "",
          expected_return: "",
          status: "open",
        },
      ],
    }),
    {
      client: fakeClient({
        uploadAttachment: async (_p, _c, input) => {
          uploads.push(input);
          return { id: `F-${uploads.length}` };
        },
      }),
    },
  );
  const result = within(region).getByLabelText(
    "H-4 执行结果",
  ) as HTMLTextAreaElement;
  expect(result.placeholder).toBe("可以粘贴图片或拖入文件");
  dropFiles(result, new File(["log"], "run.log", { type: "text/plain" }));
  pasteFiles(result, new File(["png"], "after.png", { type: "image/png" }));
  await waitFor(() => expect(uploads).toHaveLength(2));
  expect(uploads.map((u) => [u.original_filename, u.attach_to])).toEqual([
    ["run.log", { kind: "human_action", id: "H-4" }],
    ["after.png", { kind: "human_action", id: "H-4" }],
  ]);
  expect(
    within(region).getByRole("list", { name: "H-4 的附件" }).textContent,
  ).toContain("after.png");
});

test("C-900: a quick result takes the supplement and files along", async () => {
  const completeActionOption = vi.fn().mockResolvedValue(undefined);
  const { region } = panel(
    cardDetail({
      card: {
        ...card,
        waiting_on: [{ kind: "human_action", ref: "H-4", label: "等你执行" }],
      },
      human_actions: [
        {
          id: "H-4",
          card_id: "C-1",
          instructions: "清理会话",
          why_human: "",
          expected_return: "",
          status: "open",
          quick_results: [{ key: "done", label: "已执行", text: "已执行" }],
        },
      ],
    }),
    { client: fakeClient({ completeActionOption }) },
  );
  await pickMenu(region, "加补充说明…");
  fireEvent.change(within(region).getByLabelText("H-4 补充说明"), {
    target: { value: "  顺便重启了  " },
  });
  chooseFiles(
    region,
    "H-4",
    new File(["png"], "shot.png", { type: "image/png" }),
  );
  const option = within(region).getByRole("button", {
    name: "已执行 H-4",
  }) as HTMLButtonElement;
  // Disabled while the file is being uploaded.
  expect(option.disabled).toBe(true);
  await waitFor(() => expect(option.disabled).toBe(false));
  fireEvent.click(option);
  await waitFor(() =>
    expect(completeActionOption).toHaveBeenCalledWith(
      "p 1",
      "H-4",
      "done",
      expect.any(String),
      { supplement: "顺便重启了", attachments: ["F-9"] },
    ),
  );
});

test.each([
  ["operator", "交给张良"],
  ["pm", "PM 处理中"],
  ["host", "待主机操作"],
] as const)(
  "C-822: a human action handled by %s is not yours: “%s”, only 写评论",
  (handler, step) => {
    const { region, title, emphasis } = panel(
      cardDetail({
        card: {
          ...card,
          waiting_on: [
            {
              kind: "human_action",
              ref: "H-132",
              label: "等待",
              handler,
            },
          ],
          next_owners: [{ kind: "role", ref: "pm" }],
        },
        human_actions: [
          {
            id: "H-132",
            instructions: "核对中转线路",
            why_human: "",
            expected_return: "",
            status: "open",
          },
        ],
      }),
    );
    expect(title).toBe(`${step}H-132`);
    expect(title).not.toContain("等你执行");
    expect(region.textContent).toContain("核对中转线路");
    expect(emphasis).toHaveLength(0);
    expect(within(region).queryByRole("link", { name: "处理人工事项" })).toBe(
      null,
    );
    expect(within(region).getByRole("button", { name: "写评论" })).toBeTruthy();
  },
);

test("C-822: your own action leads; 张良's is not counted as one more of yours", () => {
  const detail = cardDetail({
    card: {
      ...card,
      waiting_on: [
        { kind: "human_action", ref: "H-1", label: "", handler: "operator" },
        { kind: "human_action", ref: "H-2", label: "", handler: "owner" },
      ],
    },
  });
  expect(cardNextSteps(detail)).toMatchObject({
    current: { kind: "human-action", item: { ref: "H-2" } },
    more: 0,
  });
  // A decision PM decides does not wait on you either.
  expect(
    cardNextSteps(
      cardDetail({
        card: {
          ...card,
          waiting_on: [
            { kind: "decision", ref: "Q-9", label: "", handler: "pm" },
          ],
          next_owners: [{ kind: "human", ref: "human" }],
        },
      }),
    ).current.kind,
  ).not.toBe("decision");
});

test("C-822: a general card lists each action under who handles it", () => {
  const { region } = panel(
    cardDetail({
      card: {
        ...card,
        waiting_on: [
          { kind: "human_action", ref: "H-50", label: "", handler: "owner" },
          { kind: "human_action", ref: "H-51", label: "", handler: "operator" },
        ],
        next_owners: [{ kind: "human", ref: "human" }],
      },
      template: general,
      mark_done: { allowed: true, reason: null },
    }),
  );
  const line = (step: string) =>
    [...region.querySelectorAll("div")].find((n) =>
      n.firstChild?.textContent?.startsWith(step),
    )?.textContent;
  expect(line("等你执行")).toContain("H-50");
  expect(line("等你执行")).not.toContain("H-51");
  expect(line("交给张良")).toContain("H-51");
  expect(line("交给张良")).not.toContain("H-50");
});

test("a general card asks you to mark it done, emphasised, with its human actions as links", () => {
  const markDone = vi.fn((emphasis: boolean) => (
    <button type="button" data-emphasis={emphasis}>
      标记完成
    </button>
  ));
  const { region, title } = panel(
    cardDetail({
      card: {
        ...card,
        waiting_on: [{ kind: "human_action", ref: "H-50", label: "等你执行" }],
        next_owners: [{ kind: "human", ref: "human" }],
      },
      template: general,
      mark_done: { allowed: true, reason: null },
    }),
    { markDone },
  );
  expect(title).toBe("等你标记完成");
  expect(markDone).toHaveBeenCalledWith(true);
  expect(region.textContent).toContain("等你执行");
  expect(
    within(region).getByRole("link", { name: /H-50/ }).getAttribute("href"),
  ).toBe("#/p/p%201/needs-you");
  expect(within(region).getByRole("button", { name: "写评论" })).toBeTruthy();
});

test("marking done stays reachable, not emphasised, behind a more urgent item", () => {
  const markDone = vi.fn(() => null);
  panel(
    cardDetail({
      card: {
        ...card,
        waiting_on: [{ kind: "decision", ref: "Q-3", label: "等你拍板" }],
      },
      template: general,
      mark_done: { allowed: true, reason: null },
    }),
    { markDone },
  );
  expect(markDone).toHaveBeenCalledWith(false);
  expect(markDone).not.toHaveBeenCalledWith(true);
});

test("a story with open questions asks for answers; marking done is secondary", () => {
  const onReveal = vi.fn();
  const markDone = vi.fn(() => null);
  const { region, title, emphasis } = panel(
    cardDetail({
      card: {
        ...card,
        waiting_on: [],
        next_owners: [{ kind: "human", ref: "human" }],
        story: {
          question_groups: [
            {
              id: "C-1#3",
              questions: [
                { question: "格式？", recommended: "CSV", impact: "" },
                { question: "范围？", recommended: "全部", impact: "" },
              ],
            },
          ],
        },
        story_progress: {
          children: [],
          counts: {
            backlog: 0,
            todo: 1,
            in_progress: 1,
            review: 0,
            awaiting_merge: 0,
            done: 1,
            cancelled: 0,
          },
          finished: 1,
          total: 3,
        },
      },
      template: { ...general, id: "story", story: true },
      mark_done: { allowed: false, reason: "子卡未全部结束" },
    }),
    { onReveal, markDone },
  );
  expect(title).toBe("等你回答 2 个问题");
  expect(region.textContent).toContain("子卡已结束 1/3");
  expect(markDone).toHaveBeenCalledWith(false);
  expect(emphasis).toHaveLength(1);
  fireEvent.click(within(region).getByRole("button", { name: "回答问题" }));
  expect(onReveal).toHaveBeenCalledWith("questions");
});

test("a paused card offers 恢复卡片; a retry after an uncertain failure reuses the key", async () => {
  const updateCard = vi
    .fn()
    .mockRejectedValueOnce(new Error("temporary failure"))
    .mockResolvedValue(undefined);
  const onSaved = vi.fn();
  const { region, title, emphasis } = panel(
    cardDetail({
      card: {
        ...card,
        hold,
        waiting_on: [
          { kind: "blocked", ref: card.id, label: `已暂停：${hold.reason}` },
        ],
      },
    }),
    { client: fakeClient({ updateCard }), onSaved },
  );
  expect(title).toBe(`已暂停：${hold.reason}`);
  // The reason is said once; the old “见下方说明” pointer is gone.
  expect(region.textContent?.split(hold.reason)).toHaveLength(2);
  expect(region.textContent).toContain(`恢复条件：${hold.resume_condition}`);
  expect(emphasis).toHaveLength(1);
  const resume = within(region).getByRole("button", { name: "恢复卡片" });
  fireEvent.click(resume);
  await waitFor(() => expect(resume.hasAttribute("disabled")).toBe(false));
  expect(onSaved).not.toHaveBeenCalled();
  fireEvent.click(resume);
  await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  expect(updateCard.mock.calls[0]).toEqual(updateCard.mock.calls[1]);
  expect(updateCard.mock.calls[0]?.[2]).toEqual({ hold: null });
});

test.each(["done", "cancelled"] as const)(
  "a closed card (%s) has no panel action, even while paused",
  (status) => {
    const { title, region } = panel(
      cardDetail({ card: { ...card, status, hold, waiting_on: [] } }),
    );
    expect(title).toBe(status === "done" ? "已完成" : "已取消");
    expect(within(region).queryByRole("button")).toBeNull();
  },
);

test("an unmet prerequisite reads 等 C-x 完成 with a link", () => {
  const { region, title } = panel(
    cardDetail({
      card: {
        ...card,
        status: "todo",
        waiting_on: [],
        next_owners: [],
        dependency: {
          predecessors: [],
          successors: [],
          waiting_on: ["C-9"],
          critical_path_length: 2,
        },
      },
    }),
  );
  expect(title).toBe("等C-9 完成");
  expect(
    within(region).getByRole("link", { name: /C-9/ }).getAttribute("href"),
  ).toBe("#/p/p%201/cards/C-9");
});

test("C-695: the status row keeps only status, time and risk, with 编辑 and ⋯ on it", async () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  const q = merge();
  render(
    <CardDetailPage
      client={fakeClient({
        card: async () =>
          cardDetail({
            card: {
              ...card,
              status: "awaiting_merge",
              risk_tags: ["security"],
              waiting_on: [{ kind: "decision", ref: "Q-2", label: "等你确认" }],
            },
            merge_confirmations: [q],
            decisions: [q],
          }),
      })}
      projectId="p-1"
      cardId="C-1"
    />,
  );
  const row = await screen.findByRole("region", { name: "卡片状态" });
  for (const gone of ["等谁", "下一步：", "检查都已通过", "阻塞后续"])
    expect(row.textContent).not.toContain(gone);
  // The merge risk moved to the panel; the card's risk tags stay.
  expect(row.querySelector(".plain-summary-risk")).toBeNull();
  expect(row.textContent).toContain("风险标签：安全");
  expect(row.textContent).toContain("待合并");
  expect(row.textContent).toContain("更新于");
  expect(within(row).getByRole("button", { name: "编辑" })).toBeTruthy();
  expect(
    within(row).getByRole("button", { name: "更多卡片操作" }),
  ).toBeTruthy();
  // The page has one emphasis button: the panel's own 确认合并 (C-697).
  const next = screen.getByRole("region", { name: "下一步" });
  const emphasis = document.querySelectorAll(".ui-button-emphasis");
  expect(emphasis).toHaveLength(1);
  expect(next.contains(emphasis[0] as Node)).toBe(true);
  expect(emphasis[0]?.textContent).toBe("确认合并");
  // The overview no longer repeats the merge controls.
  expect(screen.queryByRole("region", { name: "合并处理" })).toBeNull();
  expect(screen.getAllByRole("button", { name: "确认合并" })).toHaveLength(1);
  vi.unstubAllGlobals();
});

test("C-695: 写评论 opens the timeline and focuses the comment box", async () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  render(
    <CardDetailPage
      client={fakeClient({
        card: async () =>
          cardDetail({
            card: {
              ...card,
              waiting_on: [],
              next_owners: [{ kind: "role", ref: "coder" }],
            },
          }),
      })}
      projectId="p-1"
      cardId="C-1"
    />,
  );
  const next = await screen.findByRole("region", { name: "下一步" });
  fireEvent.click(within(next).getByRole("button", { name: "写评论" }));
  await waitFor(() =>
    expect(document.activeElement?.getAttribute("aria-label")).toBe("评论正文"),
  );
  expect(
    screen.getByRole("tab", { name: /时间线/ }).getAttribute("aria-selected"),
  ).toBe("true");
  vi.unstubAllGlobals();
});

const storyDetail = (answered: boolean) =>
  cardDetail({
    card: {
      ...card,
      waiting_on: [],
      next_owners: [{ kind: "human", ref: "human" }],
      story: {
        question_groups: [
          {
            id: "C-1#3",
            questions: [
              {
                question: "格式？",
                recommended: "CSV",
                impact: "",
                ...(answered
                  ? {
                      resolution: {
                        source: "answer" as const,
                        value: "CSV",
                        entry_id: "C-1#4",
                      },
                    }
                  : {}),
              },
              { question: "范围？", recommended: "全部", impact: "" },
            ],
          },
        ],
      },
    },
    template: { ...general, id: "story", story: true },
    mark_done: { allowed: false, reason: "子卡未全部结束" },
  });

test.each([
  [false, "第 1 题"],
  [true, "第 2 题"],
])(
  "C-695 V-3335: 回答问题 focuses the first open question's choice, not the comment box (first answered: %s)",
  async (answered, label) => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    render(
      <CardDetailPage
        client={fakeClient({ card: async () => storyDetail(answered) })}
        projectId="p-1"
        cardId="C-1"
      />,
    );
    const next = await screen.findByRole("region", { name: "下一步" });
    fireEvent.click(within(next).getByRole("button", { name: "回答问题" }));
    await waitFor(() =>
      expect(document.activeElement).toBe(
        within(screen.getByRole("radiogroup", { name: label })).getByRole(
          "radio",
          { name: "按推荐" },
        ),
      ),
    );
    expect(
      screen.getByRole("tab", { name: /时间线/ }).getAttribute("aria-selected"),
    ).toBe("true");
    vi.unstubAllGlobals();
  },
);

test("C-695: 恢复卡片 waits while another card form is open", () => {
  render(
    <CardNextStep
      detail={cardDetail({ card: { ...card, hold, waiting_on: [] } })}
      client={fakeClient()}
      projectId="p-1"
      onSaved={() => {}}
      onReveal={() => {}}
      markDone={() => null}
      busy
    />,
  );
  expect(
    screen.getByRole("button", { name: "恢复卡片" }).hasAttribute("disabled"),
  ).toBe(true);
});

/** C-701: an IntersectionObserver the test moves the panel through. */
function stubPanelObserver() {
  const observers: ((entries: IntersectionObserverEntry[]) => void)[] = [];
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(callback: (entries: IntersectionObserverEntry[]) => void) {
        observers.push(callback);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  return (where: "above" | "in view" | "below") =>
    act(() => {
      for (const callback of observers)
        callback([
          {
            isIntersecting: where === "in view",
            boundingClientRect: {
              top: where === "above" ? -200 : where === "below" ? 900 : 100,
              bottom: where === "above" ? -40 : where === "below" ? 1100 : 300,
            },
            rootBounds: { top: 0 },
          } as unknown as IntersectionObserverEntry,
        ]);
    });
}

test("C-701: the page dock shows the card and the main action once the panel scrolls away", async () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  const move = stubPanelObserver();
  render(
    <CardDetailPage
      client={fakeClient({
        card: async () =>
          cardDetail({
            card: {
              ...card,
              waiting_on: [],
              next_owners: [{ kind: "human", ref: "human" }],
            },
            template: general,
            mark_done: { allowed: true, reason: null },
          }),
      })}
      projectId="p-1"
      cardId="C-1"
    />,
  );
  const article = await screen.findByRole("article", { name: "卡片 C-1" });
  await screen.findByRole("region", { name: "下一步" });
  expect(screen.queryByRole("region", { name: "主操作" })).toBeNull();
  move("above");
  const dock = screen.getByRole("region", { name: "主操作" });
  // First in the detail, so it sticks to the top of what scrolls.
  expect(article.firstElementChild?.contains(dock)).toBe(true);
  expect(dock.textContent).toContain("C-1");
  expect(dock.textContent).toContain(card.title);
  const action = within(dock).getByRole("button", { name: "标记完成" });
  expect(action.className).toContain("ui-button-emphasis");
  fireEvent.click(action);
  // The panel's own action ran: its form opened and took the focus.
  await waitFor(() =>
    expect(
      screen
        .getByRole("form", { name: "标记完成" })
        .contains(document.activeElement),
    ).toBe(true),
  );
  // The modal dialog hides the page from the accessibility tree.
  expect(
    within(dock)
      .getByRole("button", { name: "标记完成", hidden: true })
      .hasAttribute("disabled"),
  ).toBe(true);
  move("in view");
  expect(screen.queryByRole("region", { name: "主操作" })).toBeNull();
  vi.unstubAllGlobals();
});

test("C-697: the drawer dock names the step and repeats 确认合并 from the merge panel", async () => {
  const move = stubPanelObserver();
  const recordDecision = vi.fn(async () => undefined);
  const client = fakeClient({ recordDecision });
  const slot = document.createElement("div");
  document.body.append(slot);
  const q = merge();
  render(
    <CardNextStep
      detail={cardDetail({
        card: {
          ...card,
          status: "awaiting_merge",
          waiting_on: [{ kind: "decision", ref: "Q-2", label: "等你确认合并" }],
        },
        merge_confirmations: [q],
        decisions: [q],
      })}
      client={client}
      projectId="p-1"
      onSaved={() => {}}
      onReveal={() => {}}
      markDone={() => null}
      mergePanel={(item, { title, mine, dockFor }) => (
        <MergePanel
          q={item}
          client={client}
          projectId="p-1"
          done={() => {}}
          title={title}
          mine={mine}
          dockFor={dockFor}
        />
      )}
      inDrawer
      dock={slot}
    />,
  );
  move("below");
  expect(slot.childElementCount).toBe(0);
  move("above");
  const dock = within(slot).getByRole("region", { name: "主操作" });
  expect(dock.textContent).toBe("等你确认合并Q-2确认合并");
  const action = within(dock).getByRole("button", { name: "确认合并" });
  expect(action.className).toContain("ui-button-emphasis");
  fireEvent.click(action);
  // The panel's own 确认合并 ran, with its idempotency key.
  await waitFor(() =>
    expect(recordDecision).toHaveBeenCalledWith(
      "p-1",
      "Q-2",
      "merge",
      "",
      expect.any(String),
    ),
  );
  slot.remove();
  vi.unstubAllGlobals();
});

test("C-697: before a PM takeover the dock repeats 接手处理 and opens its dialog", async () => {
  const move = stubPanelObserver();
  const client = fakeClient();
  const slot = document.createElement("div");
  document.body.append(slot);
  const q = merge({ decider: "role:pm" });
  render(
    <CardNextStep
      detail={cardDetail({
        card: { ...card, status: "awaiting_merge", waiting_on: [] },
        merge_confirmations: [q],
        decisions: [q],
      })}
      client={client}
      projectId="p-1"
      onSaved={() => {}}
      onReveal={() => {}}
      markDone={() => null}
      mergePanel={(item, { title, mine, dockFor }) => (
        <MergePanel
          q={item}
          client={client}
          projectId="p-1"
          done={() => {}}
          title={title}
          mine={mine}
          dockFor={dockFor}
        />
      )}
      inDrawer
      dock={slot}
    />,
  );
  move("above");
  const dock = within(slot).getByRole("region", { name: "主操作" });
  expect(dock.textContent).toBe("等 PM 确认合并Q-2接手处理");
  const action = within(dock).getByRole("button", { name: "接手处理" });
  expect(action.className).toContain("ui-button-emphasis");
  fireEvent.click(action);
  expect(
    await screen.findByRole("dialog", { name: "接手 PM 合并确认" }),
  ).toBeTruthy();
  slot.remove();
  vi.unstubAllGlobals();
});

test("C-698/C-701: the dock repeats the recommended option, then 提交 for your own answer, and submits the panel", async () => {
  const move = stubPanelObserver();
  const recordDecision = vi.fn().mockResolvedValue(undefined);
  const slot = document.createElement("div");
  document.body.append(slot);
  render(
    <CardNextStep
      detail={cardDetail({
        card: {
          ...card,
          waiting_on: [{ kind: "decision", ref: "Q-3", label: "等你拍板" }],
        },
        decisions: [decision()],
      })}
      client={fakeClient({ recordDecision })}
      projectId="p 1"
      onSaved={() => {}}
      onReveal={() => {}}
      markDone={() => null}
      inDrawer
      dock={slot}
    />,
  );
  move("above");
  const dock = within(slot).getByRole("region", { name: "主操作" });
  const region = screen.getByRole("region", { name: "下一步" });
  await pickMenu(region, "其他（自己填写）…");
  expect(within(dock).getByRole("button", { name: "提交" })).toBeTruthy();
  fireEvent.change(within(region).getByLabelText("Q-3 你的决定"), {
    target: { value: "放到页脚" },
  });
  fireEvent.click(within(region).getByRole("button", { name: "取消" }));
  const action = within(dock).getByRole("button", { name: "侧栏底部" });
  expect(action.hasAttribute("disabled")).toBe(false);
  fireEvent.click(action);
  await waitFor(() =>
    expect(recordDecision).toHaveBeenCalledWith(
      "p 1",
      "Q-3",
      "a",
      "",
      expect.any(String),
    ),
  );
  slot.remove();
  vi.unstubAllGlobals();
});

test.each([
  [
    "waiting on someone else",
    cardDetail({
      card: {
        ...card,
        waiting_on: [],
        next_owners: [{ kind: "role", ref: "coder" }],
      },
    }),
  ],
  [
    "a refused mark done",
    cardDetail({
      card: {
        ...card,
        waiting_on: [],
        next_owners: [{ kind: "human", ref: "human" }],
      },
      template: general,
      mark_done: { allowed: false, reason: "当前会话不能标记完成" },
    }),
  ],
])("C-701: no main action, no dock: %s", (_name, detail) => {
  const move = stubPanelObserver();
  const slot = document.createElement("div");
  render(
    <CardNextStep
      detail={detail}
      client={fakeClient()}
      projectId="p-1"
      onSaved={() => {}}
      onReveal={() => {}}
      markDone={() => (
        <button type="button" aria-disabled="true">
          标记完成
        </button>
      )}
      dock={slot}
    />,
  );
  move("above");
  expect(slot.childElementCount).toBe(0);
  vi.unstubAllGlobals();
});

/** C-917, synthetic SEN-C-515: two questions of one card for the owner. */
const q834 = decision({
  id: "Q-834",
  question: "请你确认：设计验收是否通过",
  author: "assignment:A-6",
  employee: {
    id: "E-6",
    name: "王熙凤",
    title: "项目经理",
    avatar: null,
    role_id: "pm",
  },
});
const q835 = decision({
  id: "Q-835",
  question: "请你确认：锁定界面和玩家规则",
  author: "assignment:A-7",
  employee: {
    id: "E-7",
    name: "林黛玉",
    title: "设计总监",
    avatar: null,
    role_id: "design_director",
  },
});

test("C-917: the panel answers one question and lists the card's other one with its title and raiser", () => {
  const { region, title } = panel(
    cardDetail({ card: quiet, decisions: [q834, q835] }),
  );
  // The other question is listed in the panel, not counted as “还有 1 件”.
  expect(title).toBe("等你拍板Q-834");
  const others = within(region).getByRole("list", { name: "本卡其它待拍板" });
  expect(region.textContent).toContain("本卡还有 1 条待你拍板");
  expect(others.textContent).toContain("Q-835");
  expect(others.textContent).toContain("请你确认：锁定界面和玩家规则");
  expect(others.textContent).toContain("发起方");
  expect(others.textContent).toContain("林黛玉");
  expect(region.textContent).not.toContain("同卡有新答复");
});

test("C-917: answered in the panel, the card's next question takes it at once", async () => {
  const recordDecision = vi.fn().mockResolvedValue(undefined);
  const client = fakeClient({ recordDecision });
  let detail = cardDetail({ card: quiet, decisions: [q834, q835] });
  const onSaved = vi.fn(() => {
    // The server answers the reload with Q-834 settled and Q-835 marked.
    detail = cardDetail({
      card: quiet,
      decisions: [
        { ...q834, status: "resolved" },
        {
          ...q835,
          possibly_stale: { decision_id: "Q-834", at: NOW },
        },
      ],
    });
  });
  const props = {
    client,
    projectId: "p 1",
    onReveal: vi.fn(),
    markDone: () => null,
    mergePanel: () => null,
  };
  const view = render(
    <CardNextStep {...props} detail={detail} onSaved={onSaved} />,
  );
  let region = screen.getByRole("region", { name: "下一步" });
  await pickMenu(region, "其他（自己填写）…");
  fireEvent.change(within(region).getByLabelText("Q-834 你的决定"), {
    target: { value: "按我说的改" },
  });
  fireEvent.click(primary(region));
  await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  view.rerender(<CardNextStep {...props} detail={detail} onSaved={onSaved} />);
  region = screen.getByRole("region", { name: "下一步" });
  expect(within(region).getByRole("heading", { level: 2 }).textContent).toBe(
    "等你拍板Q-835",
  );
  expect(region.textContent).toContain("请你确认：锁定界面和玩家规则");
  expect(
    within(region).queryByRole("list", { name: "本卡其它待拍板" }),
  ).toBeNull();
  // Marked, but answerable as it stands; the old “已提交” stays with Q-834.
  expect(region.textContent).toContain("同卡有新答复，内容可能过时");
  expect(region.textContent).not.toContain("已提交");
  // Q-834's words went with it; Q-835 starts without a text box.
  expect(within(region).queryByRole("textbox")).toBeNull();
  expect(primary(region).disabled).toBe(false);
});

test("C-917: a question answered meanwhile is refused; the panel says to refresh", async () => {
  const recordDecision = vi
    .fn()
    .mockRejectedValue(
      new ApiError(409, "illegal_transition", "Cannot apply resolve"),
    );
  const { region } = panel(
    cardDetail({ card: quiet, decisions: [q834, q835] }),
    { client: fakeClient({ recordDecision }) },
  );
  fireEvent.click(primary(region));
  await waitFor(() =>
    expect(within(region).getByRole("alert").textContent).toContain(
      "这条拍板已经处理过了，请刷新后查看。",
    ),
  );
});

/**
 * C-920, synthetic SEN-C-539: Q-852 (older, still open) was outdated by the
 * owner's answer to the newer Q-854; Q-856 is a current question.
 */
const q852 = decision({
  id: "Q-852",
  question: "请你确认：旧版关卡规则",
  possibly_stale: { decision_id: "Q-854", at: NOW },
  author: "assignment:A-6",
  employee: { id: "E-6", name: "王熙凤", title: "项目经理", avatar: null },
});
const q854 = decision({
  id: "Q-854",
  question: "请你确认：新版关卡规则",
  status: "resolved",
});
const q856 = decision({
  id: "Q-856",
  question: "请你确认：关卡难度",
  author: "assignment:A-9",
  employee: { id: "E-9", name: "林黛玉", title: "设计总监", avatar: null },
});

test("C-920: an outdated question does not lead while a current one waits; it is listed, marked", () => {
  const detail = cardDetail({ card: quiet, decisions: [q852, q854, q856] });
  expect(
    cardNextSteps(detail).current.kind === "decision" &&
      cardNextSteps(detail).current,
  ).toMatchObject({ ref: "Q-856" });
  const { region, title } = panel(detail);
  expect(title).toBe("等你拍板Q-856");
  expect(region.textContent).not.toMatch(/^.*同卡有新答复.*Q-856/u);
  const others = within(region).getByRole("list", { name: "本卡其它待拍板" });
  expect(others.textContent).toContain("Q-852");
  expect(others.textContent).toContain("同卡有新答复，内容可能过时");
  expect(others.textContent).toContain("王熙凤");
});

test("C-920: with only the outdated question left it leads, marked, and still answers", () => {
  const detail = cardDetail({ card: quiet, decisions: [q852, q854] });
  const { region, title } = panel(detail);
  expect(title).toBe("等你拍板Q-852");
  expect(region.textContent).toContain("同卡有新答复，内容可能过时");
  expect(
    within(region).queryByRole("list", { name: "本卡其它待拍板" }),
  ).toBeNull();
  expect(primary(region).disabled).toBe(false);
});

test("C-920: “还有 N 件” names each remaining item with its title and who asked", async () => {
  const detail = cardDetail({
    card: {
      ...card,
      waiting_on: [
        { kind: "decision", ref: "Q-856", label: "等你拍板" },
        { kind: "human_action", ref: "H-4", label: "等你执行 H-4" },
      ],
    },
    decisions: [q856],
    human_actions: [
      {
        id: "H-4",
        card_id: "C-1",
        instructions: "连接测试设备",
        why_human: "需要实体设备",
        expected_return: "已连接",
        status: "open",
        author: "assignment:A-6",
        employee: {
          id: "E-6",
          name: "王熙凤",
          title: "项目经理",
          avatar: null,
        },
      } as CardDetail["human_actions"][number],
    ],
  });
  const { region } = panel(detail);
  const more = within(region).getByRole("link", { name: "还有 1 件" });
  fireEvent.focus(more);
  const tip = await screen.findByRole("tooltip");
  expect(tip.textContent).toContain("H-4 连接测试设备 · 发起方 王熙凤");
});

const ctrlEnter = (
  field: HTMLElement,
  mod: "ctrlKey" | "metaKey" = "ctrlKey",
) => fireEvent.keyDown(field, { key: "Enter", [mod]: true });

test("C-936: Ctrl/Cmd+Enter in your own decision submits it, only with words", async () => {
  const recordDecision = vi.fn().mockResolvedValue(undefined);
  const { region } = panel(
    cardDetail({ card: quiet, decisions: [decision()] }),
    {
      client: fakeClient({ recordDecision }),
    },
  );
  await pickMenu(region, "其他（自己填写）…");
  const field = within(region).getByLabelText("Q-3 你的决定");
  // “其他” without words: the required field stops the submit, as a click.
  ctrlEnter(field);
  fireEvent.change(field, { target: { value: "放到页脚" } });
  fireEvent.keyDown(field, { key: "Enter" });
  fireEvent.keyDown(field, { key: "Enter", shiftKey: true });
  expect(recordDecision).not.toHaveBeenCalled();
  ctrlEnter(field, "metaKey");
  await waitFor(() =>
    expect(recordDecision).toHaveBeenCalledWith(
      "p 1",
      "Q-3",
      "_other",
      "放到页脚",
      expect.any(String),
    ),
  );
  expect(recordDecision).toHaveBeenCalledTimes(1);
});

test("C-936: Ctrl+Enter in a supplement presses the recommended option with the words", async () => {
  const recordDecision = vi.fn().mockResolvedValue(undefined);
  const { region } = panel(
    cardDetail({ card: quiet, decisions: [decision()] }),
    { client: fakeClient({ recordDecision }) },
  );
  await pickMenu(region, "加补充说明…");
  const field = within(region).getByLabelText("Q-3 补充说明");
  fireEvent.change(field, { target: { value: "顺手改个色" } });
  ctrlEnter(field);
  await waitFor(() =>
    expect(recordDecision).toHaveBeenCalledWith(
      "p 1",
      "Q-3",
      "a",
      "顺手改个色",
      expect.any(String),
    ),
  );
});

test("C-936: Ctrl+Enter in a suggested return's reason submits the return", async () => {
  const recordDecision = vi.fn().mockResolvedValue(undefined);
  const { region } = panel(
    cardDetail({
      card: quiet,
      decisions: [
        decision({
          options: [
            { key: "a", description: "侧栏底部", impact: "与现有习惯一致" },
            { key: "request_changes", description: "退回修改", impact: "返工" },
          ],
          suggestion: {
            ...advice,
            option: "request_changes",
            return_reason: "补暗色截图",
          },
        }),
      ],
    }),
    { client: fakeClient({ recordDecision }) },
  );
  ctrlEnter(within(region).getByLabelText("Q-3 建议的退回原因"));
  await waitFor(() =>
    expect(recordDecision).toHaveBeenCalledWith(
      "p 1",
      "Q-3",
      "request_changes",
      "补暗色截图",
      expect.any(String),
    ),
  );
});

test("C-936: Ctrl+Enter in a host action's result presses “确认已完成”, not when empty", async () => {
  const completeAction = vi.fn().mockResolvedValue(undefined);
  const onSaved = vi.fn();
  const { region } = panel(
    cardDetail({
      card: {
        ...card,
        waiting_on: [{ kind: "human_action", ref: "H-4", label: "等你执行" }],
      },
      human_actions: [
        {
          id: "H-4",
          card_id: "C-1",
          instructions: "轮换凭据",
          why_human: "",
          expected_return: "",
          status: "open",
        },
      ],
    }),
    { client: fakeClient({ completeAction }), onSaved },
  );
  const field = within(region).getByLabelText("H-4 执行结果");
  ctrlEnter(field);
  fireEvent.change(field, { target: { value: "  " } });
  ctrlEnter(field);
  expect(completeAction).not.toHaveBeenCalled();
  fireEvent.change(field, { target: { value: "已轮换" } });
  ctrlEnter(field);
  await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  expect(completeAction).toHaveBeenCalledWith(
    "p 1",
    "H-4",
    "已轮换",
    expect.any(String),
  );
});

test("C-1036: an action's unsent result survives leaving the card", async () => {
  const detail = cardDetail({
    card: {
      ...card,
      waiting_on: [{ kind: "human_action", ref: "H-4", label: "等你执行" }],
    },
    human_actions: [
      {
        id: "H-4",
        card_id: "C-1",
        instructions: "清理会话",
        why_human: "",
        expected_return: "",
        status: "open",
        quick_results: [{ key: "done", label: "已执行", text: "已执行" }],
      },
    ],
  });
  const first = panel(detail).region;
  await pickMenu(first, "其他（自己填写）…");
  fireEvent.change(within(first).getByLabelText("H-4 执行结果"), {
    target: { value: "手动清理了一半" },
  });
  cleanup();
  const back = panel(detail).region;
  expect(
    (within(back).getByLabelText("H-4 执行结果") as HTMLTextAreaElement).value,
  ).toBe("手动清理了一半");
  expect(actionNames(back)).toEqual(["确认已完成", "取消", "写评论"]);
});

test("C-1036 (V-3884): a suggested return keeps one words box; no supplement to lose", async () => {
  const recordDecision = vi.fn().mockResolvedValue(undefined);
  const returning = decision({
    options: [
      { key: "a", description: "侧栏底部", impact: "与现有习惯一致" },
      { key: "request_changes", description: "退回修改", impact: "返工" },
    ],
    suggestion: {
      ...advice,
      option: "request_changes",
      return_reason: "补暗色截图",
    },
  });
  // A supplement left open on an earlier visit does not come back here.
  sessionStorage.setItem(
    "cardigan.next-step-draft.p 1.Q-3",
    JSON.stringify({ mode: "note", text: "另外请补 390 截图" }),
  );
  const { region } = panel(
    cardDetail({ card: quiet, decisions: [returning] }),
    {
      client: fakeClient({ recordDecision }),
    },
  );
  expect(within(region).getAllByRole("textbox")).toHaveLength(1);
  expect(within(region).queryByLabelText("Q-3 补充说明")).toBeNull();
  const reason = within(region).getByLabelText("Q-3 建议的退回原因");
  expect(await menuItems(region)).toEqual([
    "侧栏底部与现有习惯一致",
    "其他（自己填写）…",
  ]);
  fireEvent.keyDown(document.activeElement as Element, { key: "Escape" });
  fireEvent.change(reason, {
    target: { value: "补暗色截图，另外请补 390 截图" },
  });
  fireEvent.click(primary(region));
  await waitFor(() =>
    expect(recordDecision).toHaveBeenCalledWith(
      "p 1",
      "Q-3",
      "request_changes",
      "补暗色截图，另外请补 390 截图",
      expect.any(String),
    ),
  );
});
