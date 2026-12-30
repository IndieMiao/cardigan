// @vitest-environment jsdom

import { EXPERIMENT_REVIEW_OPTIONS } from "@cardigan/domain";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import type { NeedsDecision } from "../api.js";
import { changeControl } from "../testing/controls.js";
import { decisionPanel, decisionWords } from "../testing/decision-panel.js";
import { fakeClient } from "../testing/fixtures.js";
import { NeedsYouPanel as NeedsYouPage } from "../views/NeedsYouPage.js";
import {
  decisionRisk,
  optionParts,
  recommendedKey,
  recommendedName,
} from "./DecisionPanel.js";

afterEach(cleanup);

/** About 300 characters: one option written out in full. */
const long =
  "导出 Excel 表格：每个月一个工作表，第一行冻结为表头，金额列统一两位小数并带千分位，日期列按“年-月-日”显示。打开时不再出现乱码，也不需要手动调整列宽；公式和筛选都能直接用。导出文件名带月份和项目名，重复导出时覆盖同名文件前先提示。超过一万行时按月份拆成多个文件一起打包下载。旧的 CSV 导出入口保留一个版本，下个版本再移除；帮助页里的导出说明同步更新，截图换成新的表格样式。财务同学的月结模板按新表头改一次，以后每月直接粘贴。";
const five: NeedsDecision = {
  id: "Q-44",
  card_id: "C-55",
  question: "请你确认：月度报表导出用哪种格式",
  context: "财务同学每月初导出一次。",
  why: "等你拍板",
  status: "open",
  blocking: false,
  decider: "human",
  trigger: null,
  category: "general",
  assignment_id: null,
  waited_ms: 0,
  affected_cards: ["C-55"],
  related_cards: [{ id: "C-55", title: "月度报表导出" }],
  merge_confirmation: null,
  options: [
    { key: "csv", description: "继续用 CSV：只修正编码", impact: "改动最小" },
    { key: "pdf", description: "导出 PDF：版式固定", impact: "不能再编辑" },
    { key: "xlsx", description: long, impact: "打开即用" },
    { key: "both", description: "Excel 和 PDF 都提供", impact: "多一步" },
    { key: "later", description: "这个月先不改", impact: "继续手动处理" },
  ],
  recommended: "xlsx",
  plain_summary: {
    changed: "月度报表改成表格文件",
    impact: "导出后不用再处理乱码",
    risk: "无",
  },
};

test("C-1069: a title is the text before the first “：”, up to 24 characters", () => {
  const parts = (description: string, impact = "影响") => {
    const option = { key: "k", description, impact };
    return optionParts({ trigger: null, options: [option] }, option);
  };
  expect(parts("按 v1 做：两端都能邀请")).toEqual({
    title: "按 v1 做",
    description: "两端都能邀请",
    impact: "影响",
  });
  expect(parts("暂不清理", "")).toEqual({ title: "暂不清理" });
  const head = "一".repeat(25);
  expect(parts(`${head}：说明`)).toEqual({
    title: `${head}：说明`,
    impact: "影响",
  });
  expect(parts("：只有冒号")).toEqual({ title: "：只有冒号", impact: "影响" });
  expect(parts("末尾冒号：")).toEqual({ title: "末尾冒号：", impact: "影响" });
  // Fixed names keep the stored text as the description; 其他 is a title.
  const limit = {
    trigger: "review_limit",
    options: [{ key: "pause", description: "原话说明", impact: "保留阻塞" }],
  };
  expect(
    optionParts(limit, {
      key: "pause",
      description: "原话说明",
      impact: "保留阻塞",
    }),
  ).toEqual({ title: "暂停", description: "原话说明", impact: "保留阻塞" });
  expect(
    optionParts(
      { trigger: null, options: [] },
      { key: "_other", description: "其他", impact: "跟进" },
    ),
  ).toEqual({ title: "其他（自己填写）" });
});

test("C-1069: risk levels follow the category, then the plain summary", () => {
  const summary = (risk: string) => ({ changed: "改", impact: "影响", risk });
  expect(decisionRisk({ category: "spending" })).toBe("high");
  expect(
    decisionRisk({ category: "data_deletion", plain_summary: summary("无") }),
  ).toBe("high");
  expect(
    decisionRisk({ category: "general", plain_summary: summary("要授权") }),
  ).toBe("medium");
  expect(
    decisionRisk({ category: "general", plain_summary: summary("无。") }),
  ).toBe("low");
  expect(decisionRisk({ category: "permission" })).toBeUndefined();
});

test("C-1069: 推荐 is the fresh suggestion, else the raiser's recommendation", () => {
  const options = [
    { key: "a", description: "A", impact: "" },
    { key: "b", description: "B", impact: "" },
  ];
  const suggestion = {
    version: 1,
    option: "b",
    rationale: "理由",
    by: "assignment:A-1",
    at: "2026-01-01T00:00:00.000Z",
    stale: false,
  };
  expect(recommendedKey({ options, recommended: "a" })).toBe("a");
  expect(recommendedKey({ options, recommended: "a", suggestion })).toBe("b");
  expect(
    recommendedKey({
      options,
      recommended: "a",
      suggestion: { ...suggestion, stale: true },
    }),
  ).toBe("a");
  expect(recommendedKey({ options, recommended: "gone" })).toBeUndefined();
  expect(recommendedKey({ options, recommended: "_other" })).toBeUndefined();
});

test("C-1069: five options, one of ~300 characters, all show in full in the raiser's order; 推荐 only marks one", async () => {
  const recordDecision = vi.fn().mockResolvedValue(undefined);
  render(
    <NeedsYouPage
      projectId="p-1"
      client={fakeClient({
        needsYou: async () => ({
          decisions: [five],
          human_actions: [],
          incidents: [],
        }),
        recordDecision,
      })}
    />,
  );
  const form = await screen.findByRole("form", { name: "拍板 Q-44" });
  expect(within(form).getByRole("heading", { level: 3 }).textContent).toBe(
    "选项5",
  );
  const radios = within(form).getAllByRole("radio") as HTMLInputElement[];
  expect(radios.map((r) => r.value)).toEqual([
    "csv",
    "pdf",
    "xlsx",
    "both",
    "later",
    "_other",
  ]);
  const labels = radios.map((r) => r.closest("label"));
  expect(labels.map((l) => l?.textContent)).toEqual([
    "继续用 CSV只修正编码改动最小",
    "导出 PDF版式固定不能再编辑",
    `导出 Excel 表格推荐${long.slice(long.indexOf("：") + 1)}打开即用`,
    "Excel 和 PDF 都提供多一步",
    "这个月先不改继续手动处理",
    "其他（自己填写）",
  ]);
  // Nothing is folded, hidden or cut because one option is recommended.
  for (const label of labels)
    expect(label?.closest("details, [hidden]")).toBeNull();
  expect(within(form).getAllByText("推荐")).toHaveLength(1);
  expect(form.textContent).not.toMatch(/更多选项|…/u);
  expect(
    within(screen.getByRole("article", { name: "拍板 Q-44" })).getByText(
      "推荐：导出 Excel 表格",
    ),
  ).toBeTruthy();
  fireEvent.click(radios[4] as HTMLInputElement);
  fireEvent.click(
    within(decisionPanel(form)).getByRole("button", { name: "提交" }),
  );
  await waitFor(() =>
    expect(recordDecision).toHaveBeenCalledWith(
      "p-1",
      "Q-44",
      "later",
      "",
      expect.any(String),
    ),
  );
});

test("C-1069: Needs You words go with the answer only while 补充意见 is open", async () => {
  const recordDecision = vi.fn().mockResolvedValue(undefined);
  render(
    <NeedsYouPage
      projectId="p-1"
      client={fakeClient({
        needsYou: async () => ({
          decisions: [five],
          human_actions: [],
          incidents: [],
        }),
        recordDecision,
      })}
    />,
  );
  const form = await screen.findByRole("form", { name: "拍板 Q-44" });
  const panel = within(decisionPanel(form));
  const note = panel.getByRole("button", { name: "补充意见" });
  expect(note.getAttribute("aria-expanded")).toBe("false");
  changeControl(await decisionWords("Q-44"), {
    target: { value: "下个月再看" },
  });
  expect(note.getAttribute("aria-expanded")).toBe("true");
  fireEvent.click(note);
  expect(within(form).queryByRole("textbox")).toBeNull();
  fireEvent.click(within(form).getByRole("radio", { name: /^这个月先不改/u }));
  fireEvent.click(panel.getByRole("button", { name: "提交" }));
  await waitFor(() =>
    expect(recordDecision).toHaveBeenCalledWith(
      "p-1",
      "Q-44",
      "later",
      "",
      expect.any(String),
    ),
  );
  // Opened again, the words are still there and go along.
  fireEvent.click(note);
  expect((within(form).getByRole("textbox") as HTMLTextAreaElement).value).toBe(
    "下个月再看",
  );
});

/** C-1112: an experiment version's review, as Needs You lists it. */
const experiment = (
  review: NonNullable<NeedsDecision["experiment_review"]>,
  extra: Partial<NeedsDecision> = {},
): NeedsDecision => ({
  ...five,
  id: "Q-60",
  card_id: "C-60",
  question: "验收 C-60 的实验第 2 版（完成申请 D-62）",
  trigger: "completion_review",
  kind: "approve",
  affected_cards: ["C-60"],
  related_cards: [{ id: "C-60", title: "丛林关卡换夜景音乐（实验）" }],
  options: EXPERIMENT_REVIEW_OPTIONS,
  recommended: review.recommendation.option,
  plain_summary: {
    changed: "丛林关卡换成夜景配乐，进出关卡淡入淡出。",
    impact: "试玩包里能听到新配乐。",
    risk: "无",
  },
  experiment_review: review,
  ...extra,
});
const paths = [
  "game/levels/jungle/music.ts",
  "game/levels/jungle/scene.ts",
  "game/audio/fade.ts",
  "game/audio/mixer.ts",
  "game/audio/index.ts",
  "game/levels/index.ts",
  "game/ui/pause-menu.tsx",
  "game/ui/settings.tsx",
  "game/config.json",
  "docs/levels.md",
  "assets/audio/jungle_dark_bgm.res",
  "assets/images/jungle_night.png",
];
const renderNeeds = (decision: NeedsDecision) =>
  render(
    <NeedsYouPage
      projectId="p-1"
      client={fakeClient({
        needsYou: async () => ({
          decisions: [decision],
          human_actions: [],
          incidents: [],
        }),
      })}
    />,
  );
const changesRow = (summary: HTMLElement) => {
  const term = within(summary).getByText("改动");
  const text = term.nextElementSibling;
  if (!(text instanceof HTMLElement)) throw new Error("No 改动 text");
  return text;
};

test("C-1112: 改动 under 改了什么 lists the first 10 files and the assets; 展开全部 shows every file", async () => {
  const files = paths.map((path) => ({
    path,
    status: "modified" as const,
    ...(path.startsWith("assets/") ? { asset: true as const } : {}),
  }));
  renderNeeds(
    experiment({
      delivery_id: "D-61",
      changes: {
        code_changed: true,
        file_count: 12,
        files,
        assets: files.filter((f) => f.asset),
      },
      recommendation: {
        option: "adopt_redo",
        reason: "配乐可用，代码要按主线重写",
        source: "pm",
        review_id: "V-61",
      },
    }),
  );
  const row = await screen.findByRole("article", { name: "拍板 Q-60" });
  const summary = within(row).getByRole("region", {
    name: "Q-60 人话概述",
  });
  // 改了什么, then 改动, then the rest of the plain summary.
  expect(
    Array.from(summary.querySelectorAll("dt"), (t) => t.textContent),
  ).toEqual(["改了什么", "改动", "对你的影响", "风险"]);
  const changes = changesRow(summary);
  expect(within(changes).getByText("改了 12 个文件")).toBeTruthy();
  const list = within(changes).getByRole("list");
  expect(
    within(list)
      .getAllByRole("listitem")
      .map((li) => li.textContent),
  ).toEqual(paths.slice(0, 10));
  expect(
    within(changes).getByText(
      "素材 2 个：jungle_dark_bgm.res、jungle_night.png",
    ),
  ).toBeTruthy();
  const toggle = within(changes).getByRole("button", {
    name: "展开全部 12 个",
  });
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(toggle.getAttribute("aria-controls")).toBe(list.id);
  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(toggle.textContent).toBe("收起");
  expect(
    within(list)
      .getAllByRole("listitem")
      .map((li) => li.textContent),
  ).toEqual(paths);
  // The recommendation says it is PM's, why, and which 采纳.
  expect(within(row).getByText("PM 推荐：采纳（从主线重做）")).toBeTruthy();
  expect(within(row).getByText("配乐可用，代码要按主线重写")).toBeTruthy();
});

test("C-1112: a version without code changes reads “没有代码改动”, with the system's reason", async () => {
  renderNeeds(
    experiment({
      delivery_id: "D-61",
      changes: { code_changed: false },
      recommendation: {
        option: "abandon",
        reason: "这一版相对起点没有代码改动，没有可采纳的代码",
        source: "system",
      },
    }),
  );
  const row = await screen.findByRole("article", { name: "拍板 Q-60" });
  const summary = within(row).getByRole("region", {
    name: "Q-60 人话概述",
  });
  const changes = changesRow(summary);
  expect(changes.textContent).toBe("没有代码改动");
  expect(within(changes).queryByRole("button")).toBeNull();
  expect(within(row).getByText("推荐：不采纳，结束实验")).toBeTruthy();
  expect(within(row).queryByText(/^PM 推荐/u)).toBeNull();
  expect(
    within(row).getByText("这一版相对起点没有代码改动，没有可采纳的代码"),
  ).toBeTruthy();
});

test("C-1112: past the host's list limit the rest is counted; without a plain summary 改动 still shows; another recommendation drops the reason", async () => {
  const listed = Array.from({ length: 11 }, (_, i) => ({
    path: `src/file-${i + 1}.ts`,
    status: "added" as const,
  }));
  renderNeeds(
    experiment(
      {
        delivery_id: "D-61",
        changes: { code_changed: true, file_count: 15, files: listed },
        recommendation: {
          option: "adopt_redo",
          reason: "这一版改了 15 个文件，实验代码默认从主线重做",
          source: "system",
        },
      },
      {
        plain_summary: undefined,
        suggestion: {
          option: "adopt_promote",
          rationale: "可以直接用",
          stale: false,
        } as unknown as NeedsDecision["suggestion"],
      },
    ),
  );
  const row = await screen.findByRole("article", { name: "拍板 Q-60" });
  const summary = within(row).getByRole("region", {
    name: "Q-60 人话概述",
  });
  expect(
    Array.from(summary.querySelectorAll("dt"), (t) => t.textContent),
  ).toEqual(["改动"]);
  const changes = changesRow(summary);
  expect(within(changes).queryByText("另有 4 个未列出")).toBeNull();
  fireEvent.click(
    within(changes).getByRole("button", { name: "展开全部 11 个" }),
  );
  expect(within(changes).getAllByRole("listitem")).toHaveLength(11);
  expect(within(changes).getByText("另有 4 个未列出")).toBeTruthy();
  // The suggestion is recommended now; the default's reason is not its.
  expect(within(row).getByText("推荐：采纳（直接转正）")).toBeTruthy();
  expect(within(row).queryByText(/实验代码默认从主线重做/u)).toBeNull();
});

test("C-1112: the badge names an option by its title unless another shares it", () => {
  const q = { trigger: null, options: EXPERIMENT_REVIEW_OPTIONS };
  const name = (key: string) =>
    recommendedName(
      q,
      EXPERIMENT_REVIEW_OPTIONS.find((o) => o.key === key) as NonNullable<
        (typeof EXPERIMENT_REVIEW_OPTIONS)[number]
      >,
    );
  expect(name("adopt_redo")).toBe("采纳（从主线重做）");
  expect(name("adopt_promote")).toBe("采纳（直接转正）");
  expect(name("abandon")).toBe("不采纳，结束实验");
  expect(name("reject")).toBe("再改一版");
});
