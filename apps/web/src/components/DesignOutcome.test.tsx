// @vitest-environment jsdom
import type { DesignOutcome } from "@cardigan/domain";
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
  type CardDetail,
  type CardiganClient,
  type CardListItem,
  type TemplateView,
} from "../api.js";
import { DEFAULT_CARD_DISPLAY } from "../card-display.js";
import {
  attachment,
  card,
  cardDetail,
  fakeClient,
} from "../testing/fixtures.js";
import { CardDetailPage } from "../views/CardDetailPage.js";
import { BoardCard } from "./BoardCard.js";
import { designImplementationDraft } from "./DesignOutcome.js";

beforeEach(() => {
  HTMLElement.prototype.scrollIntoView ??= () => {};
  HTMLElement.prototype.hasPointerCapture ??= () => false;
  HTMLElement.prototype.releasePointerCapture ??= () => {};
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
  vi.unstubAllGlobals();
  window.location.hash = "";
});

const view = (
  id: string,
  title: string,
  extra: Partial<TemplateView> = {},
): TemplateView => ({
  id,
  title,
  description: "",
  version: 1,
  builtin: true,
  status: "active",
  requires_repo: false,
  merge: "none",
  require_acceptance_criteria: false,
  primary_work_item_key: null,
  work_items: [],
  completion: { mode: "review", reviewer: "system" },
  ...extra,
});
const designTemplate = view("design", "设计卡");
const uiTemplate = view("ui", "界面卡", {
  requires_repo: true,
  requires_state_and_save: true,
});
const storyTemplate = view("story", "需求卡", { story: true });

const at = "2026-01-01T00:00:00.000Z";
const chosen: DesignOutcome = {
  followups: [
    { kind: "memory", ref: "art/locked-components" },
    { kind: "none", reason: "旧入口不再维护" },
  ],
  options: [
    {
      key: "A",
      description: "筛选改成下拉菜单",
      requires_implementation: true,
    },
    { key: "B", description: "保留按钮组", requires_implementation: false },
  ],
  conclusion: {
    option: "A",
    description: "筛选改成下拉菜单",
    requires_implementation: true,
    decision_id: "Q-5" as never,
    at,
  },
  undecided: {
    reason: "needs_implementation_card",
    decision_id: "Q-5" as never,
    at,
  },
  updated_by: "human",
  updated_at: at,
};

function design(
  outcome: DesignOutcome | null = chosen,
  overrides: Partial<CardDetail> = {},
): CardDetail {
  return cardDetail({
    card: {
      ...card,
      status: "done",
      template: "design",
      template_version: 1,
      title: "卡片页 [筛选] 设计",
      ...(outcome ? { design_outcome: outcome } : {}),
      design_followup: outcome?.undecided
        ? { status: "undecided", reason: outcome.undecided.reason }
        : outcome?.followups.length
          ? { status: "decided" }
          : { status: "undecided", reason: "missing" },
      state_and_save: {
        save_timing: "选中即保存",
        leave_behavior: "不拦截",
        failure_feedback: "全站提示",
        consistency: "以服务端为准",
      },
    },
    template: designTemplate,
    work_items: [
      {
        id: "W-1",
        card_id: "C-1",
        title: "设计稿",
        role_id: "ui_ux_designer",
        kind: "produce",
        status: "accepted",
        required: true,
        depends_on: [],
        completion_criteria: ["交设计稿"],
      },
    ],
    deliveries: [
      {
        id: "V-1",
        work_item_id: "W-1",
        kind: "design",
        summary: "第一版",
        subject: { kind: "doc_version", value: "1" },
        status: "superseded",
      },
      {
        id: "V-2",
        work_item_id: "W-1",
        kind: "design",
        summary: "两个方案的设计稿",
        subject: { kind: "doc_version", value: "2" },
        status: "accepted",
        // As a designer delivers: upload first (onto a timeline entry), then
        // list the files; attachment-99 is not this card's and is dropped.
        attachments: ["attachment-3", "attachment-99"],
      },
    ],
    attachments: [
      attachment({
        id: "attachment-3",
        mime: "image/png",
        attach_to: { kind: "timeline_entry", id: "C-1#1" },
      }),
      // Uploaded onto the delivery itself; it counts too, listed once.
      attachment({
        id: "attachment-4",
        mime: "image/png",
        attach_to: { kind: "delivery", id: "V-2" },
      }),
      attachment({
        id: "attachment-2",
        mime: "image/png",
        attach_to: { kind: "delivery", id: "V-1" },
      }),
    ],
    ...overrides,
  });
}

function page(detail: CardDetail, overrides: Partial<CardiganClient> = {}) {
  const createCard = vi.fn<CardiganClient["createCard"]>(async () => ({
    id: "C-9",
    entry_id: "C-9#1",
  }));
  const linkDesignImplementation = vi.fn<
    CardiganClient["linkDesignImplementation"]
  >(async () => {});
  const client = fakeClient({
    card: async () => detail,
    templates: async () => ({
      templates: [storyTemplate, designTemplate, uiTemplate],
    }),
    preferences: async () => ({
      auto_merge_after_minutes: null,
      merge_gate_enabled: false,
      review_max_rounds_ceiling: 20,
      human_card_templates: ["story", "ui"],
    }),
    createCard,
    linkDesignImplementation,
    ...overrides,
  });
  render(<CardDetailPage projectId="p-1" cardId="C-1" client={client} />);
  return { createCard, linkDesignImplementation };
}

test("the draft carries the chosen scheme, the accepted design files and a link back on the ui template", () => {
  expect(designImplementationDraft(design(), "p-1")).toEqual({
    title: "实现设计 C-1：卡片页 [筛选] 设计",
    goal: [
      "选定方案：筛选改成下拉菜单（A）",
      "设计稿附件：attachment-3、attachment-4",
      "设计卡：[C-1 卡片页 \\[筛选\\] 设计](#/p/p-1/cards/C-1)",
    ].join("\n\n"),
    related_cards: ["C-1"],
    template_id: "ui",
    state_and_save: {
      save_timing: "选中即保存",
      leave_behavior: "不拦截",
      failure_feedback: "全站提示",
      consistency: "以服务端为准",
    },
  });
});

test("a design card shows its chosen scheme and follow-ups; an implementation card links to it", async () => {
  page(
    design({
      ...chosen,
      followups: [
        ...chosen.followups,
        { kind: "implementation_card", card_id: "C-7" as never },
        { kind: "doc", ref: "locked-components.md LOCK-03" },
      ],
      undecided: undefined,
    }),
  );
  const section = within(
    await screen.findByRole("region", { name: "设计结论" }),
  );
  const facts = section.getAllByRole("definition");
  expect(facts[0]?.textContent).toBe("筛选改成下拉菜单");
  const followups = facts[1]?.textContent ?? "";
  expect(followups).not.toContain("未定");
  expect(followups).toContain("项目记忆 art/locked-components");
  expect(followups).toContain("不做：旧入口不再维护");
  expect(followups).toContain("设计文档 locked-components.md LOCK-03");
  expect(
    section
      .getAllByRole("link")
      .find((a) => a.textContent?.includes("C-7"))
      ?.getAttribute("href"),
  ).toBe("#/p/p-1/cards/C-7");
});

test("an undecided design card says 未定; without a conclusion the scheme reads —", async () => {
  const open = design(null);
  page({ ...open, card: { ...open.card, status: "review" } });
  const section = within(
    await screen.findByRole("region", { name: "设计结论" }),
  );
  const [scheme, followups] = section.getAllByRole("definition");
  expect(scheme?.textContent).toBe("—");
  expect(followups?.textContent).toBe("未定");
  expect(screen.queryByRole("button", { name: "按设计开实现卡" })).toBeNull();
});

test("按设计开实现卡 opens a prefilled, editable ui card, links it back and moves to it", async () => {
  const { createCard, linkDesignImplementation } = page(design());
  fireEvent.click(
    await screen.findByRole("button", { name: "按设计开实现卡" }),
  );
  const dialog = within(await screen.findByRole("dialog"));
  const title = dialog.getByLabelText("标题") as HTMLInputElement;
  const goal = dialog.getByLabelText("目标") as HTMLTextAreaElement;
  await waitFor(() =>
    expect((dialog.getByLabelText("保存时机") as HTMLInputElement).value).toBe(
      "选中即保存",
    ),
  );
  expect(title.value).toBe("实现设计 C-1：卡片页 [筛选] 设计");
  expect(goal.value).toContain("选定方案：筛选改成下拉菜单（A）");
  expect(goal.value).toContain("设计稿附件：attachment-3、attachment-4");
  expect(goal.value).toContain("(#/p/p-1/cards/C-1)");
  fireEvent.change(title, { target: { value: "卡片页筛选改成下拉" } });
  fireEvent.change(dialog.getByLabelText("验收标准"), {
    target: { value: "与设计稿一致" },
  });
  fireEvent.click(dialog.getByRole("button", { name: "创建" }));
  await waitFor(() => expect(createCard).toHaveBeenCalledTimes(1));
  expect(createCard.mock.calls[0]?.[1]).toEqual({
    title: "卡片页筛选改成下拉",
    goal: goal.value,
    template_id: "ui",
    related_cards: ["C-1"],
    acceptance_criteria: ["与设计稿一致"],
    state_and_save: {
      save_timing: "选中即保存",
      leave_behavior: "不拦截",
      failure_feedback: "全站提示",
      consistency: "以服务端为准",
    },
  });
  await waitFor(() =>
    expect(linkDesignImplementation).toHaveBeenCalledWith("p-1", "C-1", "C-9"),
  );
  await waitFor(() => expect(window.location.hash).toBe("#/p/p-1/cards/C-9"));
});

test("when the link back fails the design card says the card is not linked and retries", async () => {
  let fail = true;
  const linkDesignImplementation = vi.fn<
    CardiganClient["linkDesignImplementation"]
  >(async () => {
    if (fail) throw new ApiError(500, "internal", "数据库忙");
  });
  page(design(), { linkDesignImplementation });
  fireEvent.click(
    await screen.findByRole("button", { name: "按设计开实现卡" }),
  );
  const dialog = within(await screen.findByRole("dialog"));
  await waitFor(() =>
    expect(
      (dialog.getByRole("button", { name: "创建" }) as HTMLButtonElement)
        .disabled,
    ).toBe(false),
  );
  fireEvent.click(dialog.getByRole("button", { name: "创建" }));
  const section = within(
    await screen.findByRole("region", { name: "设计结论" }),
  );
  await waitFor(() =>
    expect(section.getAllByRole("definition")[1]?.textContent).toMatch(
      /实现卡 C-9\s+未关联/u,
    ),
  );
  expect(window.location.hash).toBe("");
  expect((await screen.findByRole("alert")).textContent).toContain(
    "C-9 未关联到本卡",
  );
  fail = false;
  await act(async () => {
    fireEvent.click(section.getByRole("button", { name: "重试" }));
  });
  expect(linkDesignImplementation).toHaveBeenCalledTimes(2);
  await waitFor(() => expect(window.location.hash).toBe("#/p/p-1/cards/C-9"));
});

test("the ui template falls back to the project's own choices when people cannot open it", async () => {
  page(design(), {
    preferences: async () => ({
      auto_merge_after_minutes: null,
      merge_gate_enabled: false,
      review_max_rounds_ceiling: 20,
      human_card_templates: ["story"],
    }),
  });
  fireEvent.click(
    await screen.findByRole("button", { name: "按设计开实现卡" }),
  );
  const dialog = within(await screen.findByRole("dialog"));
  expect(await dialog.findByRole("heading", { name: "新建需求" })).toBeTruthy();
});

test("only a design card whose chosen scheme changes code offers it; other cards show none of it", async () => {
  page(
    design({
      ...chosen,
      conclusion: {
        option: "B",
        description: "保留按钮组",
        requires_implementation: false,
        decision_id: "Q-5" as never,
        at,
      },
      undecided: undefined,
    }),
  );
  await screen.findByRole("region", { name: "设计结论" });
  expect(screen.queryByRole("button", { name: "按设计开实现卡" })).toBeNull();
  cleanup();
  const cancelled = design();
  page({ ...cancelled, card: { ...cancelled.card, status: "cancelled" } });
  await screen.findByRole("region", { name: "设计结论" });
  expect(screen.queryByRole("button", { name: "按设计开实现卡" })).toBeNull();
  cleanup();
  // Not a design card: the server sends no design_followup.
  const { design_followup: _, ...plain } = design().card;
  page(
    cardDetail({
      card: { ...plain, template: "dev", template_version: 2 },
      template: view("dev", "开发卡"),
    }),
  );
  await screen.findByRole("region", { name: "卡片状态" });
  expect(screen.queryByRole("region", { name: "设计结论" })).toBeNull();
  expect(screen.queryByRole("button", { name: "按设计开实现卡" })).toBeNull();
});

test("the board marks a finished design card with an undecided follow-up, with 方案未定 on hover", async () => {
  const tile = (design_undecided?: boolean): CardListItem => ({
    ...card,
    status: "done",
    template: "design",
    template_version: 1,
    ...(design_undecided === undefined ? {} : { design_undecided }),
  });
  const { rerender } = render(
    <BoardCard
      card={tile(true)}
      projectId="p-1"
      display={DEFAULT_CARD_DISPLAY}
    />,
  );
  const icon = screen.getByRole("link", { name: "方案未定" });
  expect(icon.className).toContain("board-card-badge");
  // The same "!" glyph and tone as a story's open questions.
  expect(icon.querySelector("path")?.getAttribute("d")).toMatch(
    /v4m0 2\.5v\.1$/,
  );
  act(() => icon.focus());
  expect((await screen.findByRole("tooltip")).textContent).toBe("方案未定");
  for (const value of [false, undefined]) {
    rerender(
      <BoardCard
        card={tile(value)}
        projectId="p-1"
        display={DEFAULT_CARD_DISPLAY}
      />,
    );
    expect(screen.queryByRole("link", { name: "方案未定" })).toBeNull();
  }
});
