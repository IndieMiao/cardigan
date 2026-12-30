// @vitest-environment jsdom
import { EXPERIMENT_PATCH_MIME } from "@cardigan/domain";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type {
  CardDetail,
  CardiganClient,
  CardListItem,
  TemplateView,
} from "../api.js";
import { DEFAULT_CARD_DISPLAY } from "../card-display.js";
import {
  attachment,
  card,
  cardDetail,
  fakeClient,
} from "../testing/fixtures.js";
import { CardDetailPage } from "../views/CardDetailPage.js";
import { experimentAdoptionDraft } from "./AdoptExperiment.js";
import { BoardCard } from "./BoardCard.js";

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
  requires_repo: true,
  merge: "none",
  require_acceptance_criteria: false,
  primary_work_item_key: null,
  work_items: [],
  completion: { mode: "review", reviewer: "system" },
  ...extra,
});
const experimentTemplate = view("experiment", "实验");
const storyTemplate = view("story", "需求卡", {
  story: true,
  requires_repo: false,
});

function experiment(overrides: Partial<CardDetail> = {}): CardDetail {
  return cardDetail({
    card: {
      ...card,
      status: "done",
      template: "experiment",
      template_version: 1,
      title: "用 [WASM] 解析补丁",
    },
    template: experimentTemplate,
    work_items: [
      {
        id: "W-1",
        card_id: "C-1",
        title: "实验",
        role_id: "coder",
        kind: "produce",
        status: "accepted",
        required: true,
        depends_on: [],
        completion_criteria: ["交实验报告"],
      },
      {
        id: "W-2",
        card_id: "C-1",
        title: "PM 验收",
        role_id: "pm",
        kind: "verify",
        status: "passed",
        required: true,
        depends_on: [],
        completion_criteria: ["结论可信"],
      },
    ],
    deliveries: [
      {
        id: "V-1",
        work_item_id: "W-1",
        kind: "doc",
        summary: "早先的报告",
        subject: { kind: "doc_version", value: "1" },
        status: "superseded",
      },
      {
        id: "V-2",
        work_item_id: "W-1",
        kind: "doc",
        summary: "WASM 解析快 3 倍，可以采用",
        subject: { kind: "doc_version", value: "2" },
        status: "accepted",
      },
      {
        id: "V-3",
        work_item_id: "W-1",
        kind: "card_completion",
        summary: "系统汇总",
        subject: { kind: "doc_version", value: "3" },
        status: "accepted",
      },
    ],
    attachments: [
      attachment({
        id: "attachment-7",
        mime: EXPERIMENT_PATCH_MIME,
        uploaded_by: "system",
        attach_to: { kind: "delivery", id: "V-2" },
      }),
      attachment({
        id: "attachment-8",
        mime: "image/png",
        attach_to: { kind: "delivery", id: "V-2" },
      }),
      attachment({
        id: "attachment-9",
        mime: EXPERIMENT_PATCH_MIME,
        uploaded_by: "system",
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
  const client = fakeClient({
    card: async () => detail,
    templates: async () => ({
      templates: [storyTemplate, experimentTemplate],
    }),
    createCard,
    ...overrides,
  });
  render(<CardDetailPage projectId="p-1" cardId="C-1" client={client} />);
  return { createCard };
}

test("the draft carries the accepted report, its system patch and a link back", () => {
  expect(experimentAdoptionDraft(experiment(), "p-1")).toEqual({
    title: "采纳实验 C-1：用 [WASM] 解析补丁",
    goal: [
      "实验结论：WASM 解析快 3 倍，可以采用",
      "补丁附件：attachment-7",
      "实验卡：[C-1 用 \\[WASM\\] 解析补丁](#/p/p-1/cards/C-1)",
    ].join("\n\n"),
    related_cards: ["C-1"],
    // C-1087: the experiment is marked adopted by the new card (redo).
    adopt_experiment: { card_id: "C-1", mode: "redo" },
  });
  // No report and no patch (no new commits): only the link remains.
  expect(
    experimentAdoptionDraft(
      experiment({ deliveries: [], attachments: [] }),
      "p-1",
    ).goal,
  ).toBe("实验卡：[C-1 用 \\[WASM\\] 解析补丁](#/p/p-1/cards/C-1)");
});

test("a finished experiment shows its tag and opens a prefilled, editable story linked back", async () => {
  const { createCard } = page(experiment());
  const row = await screen.findByRole("region", { name: "卡片状态" });
  expect(within(row).getByText("实验")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "按实验开需求" }));
  const dialog = within(await screen.findByRole("dialog"));
  expect(dialog.getByRole("heading", { name: "新建需求" })).toBeTruthy();
  const title = dialog.getByLabelText("标题") as HTMLInputElement;
  const goal = dialog.getByLabelText("描述") as HTMLTextAreaElement;
  expect(title.value).toBe("采纳实验 C-1：用 [WASM] 解析补丁");
  expect(goal.value).toContain("实验结论：WASM 解析快 3 倍，可以采用");
  expect(goal.value).toContain("补丁附件：attachment-7");
  expect(goal.value).toContain("(#/p/p-1/cards/C-1)");
  fireEvent.change(title, { target: { value: "采纳 WASM 解析" } });
  await waitFor(() =>
    expect(
      (dialog.getByRole("button", { name: "创建" }) as HTMLButtonElement)
        .disabled,
    ).toBe(false),
  );
  fireEvent.click(dialog.getByRole("button", { name: "创建" }));
  await waitFor(() => expect(createCard).toHaveBeenCalledTimes(1));
  expect(createCard.mock.calls[0]?.[1]).toEqual({
    title: "采纳 WASM 解析",
    goal: goal.value,
    template_id: "story",
    related_cards: ["C-1"],
    adopt_experiment: { card_id: "C-1", mode: "redo" },
    acceptance_criteria: [],
  });
  await waitFor(() => expect(window.location.hash).toBe("#/p/p-1/cards/C-9"));
});

test("only a finished builtin experiment offers it; the tag marks every experiment", async () => {
  const running = experiment();
  page({ ...running, card: { ...running.card, status: "in_progress" } });
  const row = await screen.findByRole("region", { name: "卡片状态" });
  expect(within(row).getByText("实验")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "按实验开需求" })).toBeNull();
  cleanup();
  // Closed as not done (不再做、重复、被取代): no adoption.
  page({
    ...running,
    card: { ...running.card, status: "done", resolution: "wontdo" },
  });
  await screen.findByRole("region", { name: "卡片状态" });
  expect(screen.queryByRole("button", { name: "按实验开需求" })).toBeNull();
  cleanup();
  const done = cardDetail({
    card: { ...card, status: "done", template: "general", template_version: 1 },
    template: view("general", "通用任务"),
  });
  page(done);
  const other = await screen.findByRole("region", { name: "卡片状态" });
  expect(other.querySelector("[data-template-tag]")).toBeNull();
  expect(screen.queryByRole("button", { name: "按实验开需求" })).toBeNull();
  cleanup();
  // A project template drawing the flask is not the builtin experiment.
  page({
    ...experiment(),
    template: { ...experimentTemplate, builtin: false, icon: "experiment" },
  });
  await screen.findByRole("region", { name: "卡片状态" });
  expect(document.querySelector("[data-template-tag]")).toBeNull();
  expect(screen.queryByRole("button", { name: "按实验开需求" })).toBeNull();
});

test("the overview read fetches the records before opening the dialog", async () => {
  const full = experiment();
  const head: CardDetail = {
    ...full,
    work_items: [],
    deliveries: [],
    reviews: [],
    review_matrix: [],
    attachments: [],
    overview: {
      work_count: 2,
      completed_work_count: 2,
      verifiers: [],
      attachment_count: 3,
      waiting_delivery: [],
      conclusion_reviews: [],
    },
  };
  const cardPanel = vi.fn<NonNullable<CardiganClient["cardPanel"]>>(
    async (_project, _card, panel) =>
      panel === "timeline"
        ? {
            work_items: full.work_items,
            deliveries: full.deliveries,
            reviews: [],
            attachments: full.attachments,
          }
        : {},
  );
  page(head, { cardPanel });
  fireEvent.click(await screen.findByRole("button", { name: "按实验开需求" }));
  const dialog = within(await screen.findByRole("dialog"));
  expect(cardPanel).toHaveBeenCalledWith("p-1", "C-1", "timeline");
  expect(
    (dialog.getByLabelText("描述") as HTMLTextAreaElement).value,
  ).toContain("补丁附件：attachment-7");
});

test("board cards tag builtin experiments only", () => {
  const tile = (template: string, title: string, builtin = true) => {
    const item: CardListItem = {
      ...card,
      id: `C-${template}`,
      template,
      template_version: 1,
      template_info: { id: template, title, version: 1, builtin },
    };
    return (
      <BoardCard
        key={item.id}
        card={item}
        projectId="p-1"
        display={DEFAULT_CARD_DISPLAY}
      />
    );
  };
  const { container } = render(
    <>
      {tile("experiment", "实验")}
      {tile("general", "通用任务")}
    </>,
  );
  const [experimentTile, generalTile] = [
    ...container.querySelectorAll(".board-card"),
  ];
  expect(
    experimentTile?.querySelector(".card-tile-head [data-template-tag]")
      ?.textContent,
  ).toBe("实验");
  expect(generalTile?.querySelector("[data-template-tag]")).toBeNull();
});

test("C-1087: an adopted experiment names the card that adopted it in its detail", async () => {
  const adopted = experiment();
  page({
    ...adopted,
    card: { ...adopted.card, adoption: { card_id: "C-12", mode: "promote" } },
  });
  const link = await screen.findByRole("link", { name: "已采纳→C-12" });
  expect(link.getAttribute("href")).toBe("#/p/p-1/cards/C-12");
  cleanup();
  page(experiment());
  await screen.findByRole("region", { name: "卡片状态" });
  expect(screen.queryByText(/已采纳/u)).toBeNull();
});

test("C-1086: the detail names the experiment's ending; the owner gives it up or takes that back", async () => {
  const setExperimentAbandoned = vi.fn<
    NonNullable<CardiganClient["setExperimentAbandoned"]>
  >(async () => undefined);
  const pending = experiment();
  page(
    {
      ...pending,
      card: { ...pending.card, outcome: { kind: "experiment_pending" } },
    },
    { setExperimentAbandoned },
  );
  const row = await screen.findByRole("region", { name: "卡片状态" });
  expect(row.querySelector("[data-template-tag]")?.textContent).toBe(
    "实验·待你决定",
  );
  fireEvent.click(screen.getByRole("button", { name: "标为未采纳" }));
  await waitFor(() =>
    expect(setExperimentAbandoned).toHaveBeenCalledWith("p-1", "C-1", true),
  );
  cleanup();

  page(
    {
      ...pending,
      card: {
        ...pending.card,
        abandoned: { by: "human:M-1", at: "2026-12-27T00:00:00.000Z" },
        outcome: { kind: "experiment_abandoned" },
      },
    },
    { setExperimentAbandoned },
  );
  await screen.findByText("实验·未采纳");
  fireEvent.click(screen.getByRole("button", { name: "撤销未采纳" }));
  await waitFor(() =>
    expect(setExperimentAbandoned).toHaveBeenLastCalledWith(
      "p-1",
      "C-1",
      false,
    ),
  );
  cleanup();

  // C-1088: given up through the version review (不再做): nothing to undo here.
  page(
    {
      ...pending,
      card: {
        ...pending.card,
        resolution: "wontdo",
        outcome: { kind: "experiment_abandoned" },
      },
    },
    { setExperimentAbandoned },
  );
  await screen.findByText("实验·未采纳");
  expect(screen.queryByRole("button", { name: "撤销未采纳" })).toBeNull();
  cleanup();

  // Adopted: the tag links the adopting card; nothing left to adopt or give up.
  page({
    ...pending,
    card: {
      ...pending.card,
      adoption: { card_id: "C-9", mode: "redo" },
      outcome: { kind: "experiment_adopted", card_id: "C-9" },
    },
  });
  const adopted = await screen.findByRole("region", { name: "卡片状态" });
  const tag = adopted.querySelector("[data-template-tag]");
  expect(tag?.textContent).toBe("实验·已采纳→C-9");
  expect(tag?.querySelector("a")?.getAttribute("href")).toBe(
    "#/p/p-1/cards/C-9",
  );
  expect(screen.queryByRole("button", { name: "按实验开需求" })).toBeNull();
  expect(screen.queryByRole("button", { name: "标为未采纳" })).toBeNull();
  cleanup();

  // Replaced by a later version: said once, in the status row.
  page({
    ...pending,
    card: {
      ...pending.card,
      resolution: "superseded",
      superseded_by: "C-5",
      outcome: { kind: "experiment_superseded", card_id: "C-5" },
    },
  });
  const replaced = await screen.findByRole("region", { name: "卡片状态" });
  expect(replaced.querySelector("[data-template-tag]")?.textContent).toBe(
    "已被 C-5 取代",
  );
  expect(document.querySelector(".card-superseded-notice")).toBeNull();
  expect(screen.queryByRole("button", { name: "标为未采纳" })).toBeNull();
});

test("C-1088: a promoted version opens a development card promoted from it, or a redo story when people may not open one", async () => {
  const promoted = experiment({
    experiment_versions: {
      versions: [],
      conclusion: {
        option: "adopt_promote",
        choice: "采纳：直接转正",
        decision_id: "Q-3",
      },
    },
  });
  const devTemplate = view("dev", "开发", { merge: "review" });
  const open = async (allowed: string[]) => {
    const { createCard } = page(promoted, {
      templates: async () => ({
        templates: [storyTemplate, experimentTemplate, devTemplate],
      }),
      preferences: async () => ({
        auto_merge_after_minutes: null,
        merge_gate_enabled: false,
        review_max_rounds_ceiling: 20,
        human_card_templates: allowed,
      }),
    });
    fireEvent.click(
      await screen.findByRole("button", { name: "按实验开开发卡" }),
    );
    const dialog = within(await screen.findByRole("dialog"));
    const create = dialog.getByRole("button", { name: "创建" });
    await waitFor(() =>
      expect((create as HTMLButtonElement).disabled).toBe(false),
    );
    fireEvent.click(create);
    await waitFor(() => expect(createCard).toHaveBeenCalledTimes(1));
    cleanup();
    return createCard.mock.calls[0]?.[1];
  };
  expect(await open(["story", "dev"])).toMatchObject({
    template_id: "dev",
    adopt_experiment: { card_id: "C-1", mode: "promote" },
  });
  expect(await open(["story"])).toMatchObject({
    template_id: "story",
    adopt_experiment: { card_id: "C-1", mode: "redo" },
  });
});

test("C-1086: a failed give-up names what failed and keeps the ending", async () => {
  const setExperimentAbandoned = vi.fn<
    NonNullable<CardiganClient["setExperimentAbandoned"]>
  >(async () => {
    throw new Error("模拟写入失败");
  });
  const pending = experiment();
  page(
    {
      ...pending,
      card: { ...pending.card, outcome: { kind: "experiment_pending" } },
    },
    { setExperimentAbandoned },
  );
  fireEvent.click(await screen.findByRole("button", { name: "标为未采纳" }));
  expect(
    await screen.findByText(/未能标为未采纳：.*模拟写入失败/u),
  ).toBeTruthy();
  expect(screen.getByText("实验·待你决定")).toBeTruthy();
});
