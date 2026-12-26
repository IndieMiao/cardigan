// @vitest-environment jsdom
import { EXPERIMENT_PATCH_MIME } from "@cardigan/domain";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import type { CardDetail, ExperimentVersionsView } from "../api.js";
import { attachment, card, cardDetail } from "../testing/fixtures.js";
import { experimentAdoptionDraft } from "./AdoptExperiment.js";
import { ExperimentVersions } from "./ExperimentVersions.js";

afterEach(cleanup);

const sha = (c: string) => c.repeat(40);
const files = (n: number) => [
  attachment({
    id: `attachment-${n}1`,
    mime: EXPERIMENT_PATCH_MIME,
    original_filename: `C-1-W-1-v${n}.patch`,
    uploaded_by: "system",
    inline: false,
    thumbnail_path: null,
    attach_to: { kind: "delivery", id: `D-${n}` },
  }),
  attachment({
    id: `attachment-${n}2`,
    mime: "application/vnd.android.package-archive",
    original_filename: `app-v${n}.apk`,
    inline: false,
    thumbnail_path: null,
    attach_to: { kind: "delivery", id: `D-${n}` },
  }),
  attachment({
    id: `attachment-${n}3`,
    original_filename: `screen-v${n}.png`,
    attach_to: { kind: "delivery", id: `D-${n}` },
  }),
];
const versions: ExperimentVersionsView = {
  versions: [1, 2, 3].map((n) => ({
    version: n,
    delivery_id: `D-${n}`,
    summary: `第 ${n} 版：按钮与配色`,
    status: n === 3 ? "accepted" : "superseded",
    head_sha: sha(String(4 + n)),
    ...(n > 1 ? { previous_head_sha: sha(String(3 + n)) } : {}),
    commits: n,
    attachment_ids: files(n).map((a) => a.id),
    attachments: files(n),
    review: { id: `V-${n}`, verdict: "pass" },
    owner: {
      decision_id: `Q-${n}`,
      status: "resolved",
      option: n < 3 ? "reject" : "adopt_promote",
      choice: n < 3 ? "再改一版" : "采纳：直接转正",
      words: ["按钮再大一点", "颜色改深一些", "可以，转正"][n - 1] as string,
    },
  })),
  conclusion: {
    option: "adopt_promote",
    choice: "采纳：直接转正",
    decision_id: "Q-3",
  },
};
const detail = (extra: Partial<CardDetail> = {}) =>
  cardDetail({
    card: {
      ...card,
      status: "done",
      template: "experiment",
      template_version: 2,
    },
    experiment_versions: versions,
    ...extra,
  });

test("C-1088: the detail lists v1…v3 with commits, PM acceptance, the owner's words and each version's files", () => {
  render(<ExperimentVersions detail={detail()} />);
  const section = screen.getByRole("region", { name: "实验版本" });
  expect(
    within(section).getByRole("heading", { name: "实验版本（3）" }),
  ).toBeTruthy();
  const rows = within(section).getAllByRole("article");
  expect(rows.map((r) => r.getAttribute("aria-label"))).toEqual([
    "第 1 版",
    "第 2 版",
    "第 3 版",
  ]);
  const second = within(rows[1] as HTMLElement);
  expect(second.getByText("第 2 版：按钮与配色")).toBeTruthy();
  expect(second.getByText(/^666666666666（接着 555555555555）$/u)).toBeTruthy();
  expect(second.getByText(/再改一版：“颜色改深一些”/u)).toBeTruthy();
  // Older versions keep their install package, screenshot and patch.
  for (const n of [1, 2, 3]) {
    const row = within(rows[n - 1] as HTMLElement);
    expect(row.getByText(`app-v${n}.apk`)).toBeTruthy();
    expect(row.getByText(`C-1-W-1-v${n}.patch`)).toBeTruthy();
  }
  expect(
    within(rows[2] as HTMLElement).getByText(/采纳：直接转正/u),
  ).toBeTruthy();
});

test("C-1088: a card without versions shows nothing; promoting drafts a development card promoted from the last version", () => {
  const { container } = render(
    <ExperimentVersions
      detail={detail({ experiment_versions: { versions: [] } })}
    />,
  );
  expect(container.innerHTML).toBe("");
  const draft = experimentAdoptionDraft(
    detail({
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
          completion_criteria: [],
        },
      ],
      deliveries: [
        {
          id: "D-3",
          work_item_id: "W-1",
          kind: "doc",
          summary: "第 3 版可以转正",
          subject: { kind: "doc_version", value: "3" },
          status: "accepted",
        },
      ],
      attachments: files(3),
    }),
    "p-1",
  );
  expect(draft).toMatchObject({
    title: `转正实验 C-1：${card.title}`,
    template_id: "dev",
    related_cards: ["C-1"],
    // C-1087: the development card starts from the last version's commit.
    adopt_experiment: { card_id: "C-1", mode: "promote" },
  });
  expect(draft.goal).toContain(
    "分支从实验最后一版的固定提交开始，变基到最新主线后照常审核合并（补丁附件：attachment-31）",
  );
});
