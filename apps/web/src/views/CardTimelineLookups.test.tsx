// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import type {
  CardDetail,
  CardiganClient,
  CardReadOptions,
  TimelineLookupsAnswer,
} from "../api.js";
import { selectCardTab } from "../testing/card-tabs.js";
import {
  attachment,
  card as baseCard,
  cardDetail,
  fakeClient,
  timelineEntry,
} from "../testing/fixtures.js";
import { mergeById, mergeLookups } from "../useTimelineLookups.js";
import { CardDetailPage } from "./CardDetailPage.js";

// C-1007: the overview head carries only actionable decisions; the timeline
// panel reads the records of its loaded entries and merges older pages'.

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const decision = (id: string, over: Record<string, unknown> = {}) =>
  ({
    id,
    card_id: "C-1",
    related_cards: [],
    affected_cards: [],
    question: `问题 ${id}`,
    context: "",
    trigger: null,
    category: "general",
    status: "resolved",
    blocking: false,
    decider: "human",
    options: [
      { key: "a", description: "侧栏底部", impact: "与现有习惯一致" },
      { key: "b", description: "侧栏顶部", impact: "更显眼" },
    ],
    recommended: "a",
    merge_confirmation: null,
    ...over,
  }) as unknown as CardDetail["decisions"][number];

const delivery = (n: number) => ({
  id: `V-${n}`,
  work_item_id: "W-1",
  kind: "code" as const,
  summary: `交付摘要 ${n}`,
  subject: { kind: "git_head" as const, value: `${n}`.padStart(7, "a") },
  status: "superseded",
});

/** 45 entries; each fifth a delivery, entry 3 a resolved decision. */
function history() {
  const base = cardDetail();
  const entries = Array.from({ length: 45 }, (_, i) => {
    const n = i + 1;
    return n % 5 === 0
      ? timelineEntry({
          id: `C-1#${n}`,
          event_seq: n,
          type: "delivery",
          delivery_id: `V-${n}`,
          work_item_id: "W-1",
          body: `delivery ${n}`,
        })
      : n === 3 || n === 43
        ? timelineEntry({
            id: `C-1#${n}`,
            event_seq: n,
            type: "decision_resolved",
            decision_id: `Q-${n}`,
            decision_option: "b",
            author: "human",
            body: `拍板原话 ${n}`,
          })
        : timelineEntry({
            id: `C-1#${n}`,
            event_seq: n,
            body: `Comment ${n}`,
          });
  }).reverse();
  const deliveries = Array.from({ length: 9 }, (_, i) => delivery((i + 1) * 5));
  const decisions = [decision("Q-3"), decision("Q-43")];
  const open = decision("Q-50", {
    status: "open",
    blocking: true,
    question: "放哪里？",
  });
  const files = [
    attachment({
      id: "F-1",
      attach_to: { kind: "timeline_entry", id: "C-1#44" },
    }),
    attachment({
      id: "F-2",
      attach_to: { kind: "timeline_entry", id: "C-1#2" },
      download_path: "/api/projects/p-1/attachments/F-2",
    }),
  ];
  const page = (options?: CardReadOptions) => {
    const end = options?.before ? Number(options.before) : entries.length;
    const start = entries.findIndex((e) => e.event_seq < end + 1);
    const timeline = entries.slice(start, start + 20);
    const last = timeline.at(-1);
    return {
      ...base,
      card: {
        ...baseCard,
        waiting_on: [
          { kind: "decision" as const, ref: "Q-50", label: "等你拍板" },
        ],
      },
      work_items: [],
      deliveries: [],
      reviews: [],
      review_matrix: [],
      attachments: [],
      // The overview head: the actionable decision only.
      decisions: [open],
      relations: {
        ...base.relations,
        decisions: [...decisions, open].map((q) => ({
          id: q.id,
          question: q.question,
          status: q.status,
          blocking: q.blocking,
          decider: q.decider,
        })),
      },
      timeline,
      timeline_next_cursor:
        last && last.event_seq > 1 ? String(last.event_seq - 1) : null,
      counts: { ...base.counts, timeline: entries.length, open_decisions: 1 },
      overview: {
        work_count: 2,
        completed_work_count: 0,
        verifiers: [],
        attachment_count: files.length,
        waiting_delivery: [],
        conclusion_reviews: [],
      },
    } as CardDetail;
  };
  const card = vi.fn(
    async (_p: string, _c: string, options?: CardReadOptions) => page(options),
  );
  const cardPanel = vi.fn<NonNullable<CardiganClient["cardPanel"]>>(
    async (_p, _c, panel, options) => {
      if (panel === "attachments") return { attachments: files };
      const asked = new Set(options?.entries ?? []);
      const shown = entries.filter((e) => asked.has(e.id));
      const answer: TimelineLookupsAnswer = {
        lookup_entries: shown.map((e) => e.id),
        work_items: base.work_items.filter((w) => w.id === "W-1"),
        deliveries: deliveries.filter((d) =>
          shown.some((e) => e.delivery_id === d.id),
        ) as never,
        reviews: [],
        decisions: decisions.filter((q) =>
          shown.some((e) => e.decision_id === q.id),
        ),
        attachments: files.filter((a) => asked.has(a.attach_to.id)),
      };
      return answer;
    },
  );
  return { client: fakeClient({ card, cardPanel }), card, cardPanel };
}

const entry = (id: string) => document.getElementById(`entry-${id}`);

test("C-1007: the timeline reads its loaded entries' records, page by page, and keeps the earlier ones", async () => {
  const { client, cardPanel } = history();
  render(<CardDetailPage client={client} projectId="p-1" cardId="C-1" />);
  await screen.findByRole("article", { name: "卡片 C-1" });
  expect(cardPanel).not.toHaveBeenCalled();
  await selectCardTab(/^时间线/);
  await waitFor(() =>
    expect(entry("C-1#45")?.textContent).toContain("交付摘要 45"),
  );
  expect(cardPanel).toHaveBeenCalledTimes(1);
  const first = cardPanel.mock.calls[0];
  expect(first?.[2]).toBe("timeline");
  expect(first?.[3]?.entries).toEqual(
    Array.from({ length: 20 }, (_, i) => `C-1#${45 - i}`),
  );
  // A resolved decision renders from the lookups, with the chosen option.
  expect(entry("C-1#43")?.textContent).toContain("问题 Q-43");
  expect(entry("C-1#43")?.textContent).toContain("侧栏顶部");
  // Files attached to the page's entries.
  expect(
    entry("C-1#44")?.querySelector('img[src$="/F-1/thumbnail"]'),
  ).not.toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "加载更早的记录" }));
  await waitFor(() =>
    expect(entry("C-1#25")?.textContent).toContain("交付摘要 25"),
  );
  // Only the new page's entries were asked for; the first page's records stay.
  expect(cardPanel).toHaveBeenCalledTimes(2);
  expect(cardPanel.mock.calls[1]?.[3]?.entries).toEqual(
    Array.from({ length: 20 }, (_, i) => `C-1#${25 - i}`),
  );
  expect(entry("C-1#45")?.textContent).toContain("交付摘要 45");
  expect(entry("C-1#43")?.textContent).toContain("问题 Q-43");
});

test("C-1007: a new revision reads every loaded entry's records again, keeping the shown ones meanwhile", async () => {
  const { client, cardPanel } = history();
  const view = (revision: number) => (
    <CardDetailPage
      client={client}
      projectId="p-1"
      cardId="C-1"
      revision={revision}
    />
  );
  const { rerender } = render(view(0));
  await selectCardTab(/^时间线/);
  await waitFor(() =>
    expect(entry("C-1#45")?.textContent).toContain("交付摘要 45"),
  );
  const later = Promise.withResolvers<TimelineLookupsAnswer>();
  cardPanel.mockImplementationOnce(() => later.promise);
  rerender(view(1));
  await waitFor(() => expect(cardPanel).toHaveBeenCalledTimes(2));
  expect(cardPanel.mock.calls[1]?.[3]?.entries).toHaveLength(20);
  expect(entry("C-1#45")?.textContent).toContain("交付摘要 45");
  await act(async () =>
    later.resolve({
      lookup_entries: ["C-1#45"],
      work_items: [],
      deliveries: [{ ...delivery(45), summary: "新的摘要" }] as never,
      reviews: [],
      decisions: [],
      attachments: [],
    }),
  );
  await waitFor(() =>
    expect(entry("C-1#45")?.textContent).toContain("新的摘要"),
  );
});

test("C-1007: the overview's pending decision stays whole and answerable, also beside the timeline", async () => {
  const { client, cardPanel } = history();
  render(<CardDetailPage client={client} projectId="p-1" cardId="C-1" />);
  const region = await screen.findByRole("region", { name: /下一步/ });
  expect(region.textContent).toContain("放哪里？");
  const answer = () =>
    region.querySelector("[data-next-actions] [data-ui='button']")?.textContent;
  const first = answer();
  expect(first).toBeTruthy();
  expect(cardPanel).not.toHaveBeenCalled();
  await selectCardTab(/^时间线/);
  await waitFor(() => expect(cardPanel).toHaveBeenCalled());
  // The timeline's own decisions merge in; the pending one stays.
  const still = screen.getByRole("region", { name: /下一步/ });
  expect(still.textContent).toContain("放哪里？");
  expect(
    still.querySelector("[data-next-actions] [data-ui='button']")?.textContent,
  ).toBe(first);
  expect(answer()).toBe(first);
});

test("C-1007: the comment box reads the card's attachments for `#` once someone writes", async () => {
  const { client, cardPanel } = history();
  render(<CardDetailPage client={client} projectId="p-1" cardId="C-1" />);
  await selectCardTab(/^时间线/);
  await waitFor(() => expect(cardPanel).toHaveBeenCalledTimes(1));
  expect(cardPanel.mock.calls.map((c) => c[2])).toEqual(["timeline"]);
  const input = screen.getByRole("textbox", { name: "评论正文" });
  fireEvent.focus(input);
  await waitFor(() =>
    expect(cardPanel.mock.calls.map((c) => c[2])).toContain("attachments"),
  );
  // F-2 belongs to an entry not loaded yet; the `#` list offers it.
  fireEvent.change(input, { target: { value: "#F-2", selectionStart: 4 } });
  (input as HTMLTextAreaElement).setSelectionRange(4, 4);
  fireEvent.select(input);
  await waitFor(() =>
    expect(screen.getByRole("option", { name: /F-2/ })).toBeTruthy(),
  );
});

test("C-1007: merged lookups replace by number and keep first-seen order", () => {
  expect(
    mergeById(
      [
        { id: "a", v: 1 },
        { id: "b", v: 1 },
      ],
      [
        { id: "b", v: 2 },
        { id: "c", v: 1 },
      ],
    ),
  ).toEqual([
    { id: "a", v: 1 },
    { id: "b", v: 2 },
    { id: "c", v: 1 },
  ]);
  const empty = {
    work_items: [],
    deliveries: [],
    reviews: [],
    decisions: [],
    attachments: [],
  };
  const once = mergeLookups(empty, { attachments: [attachment({})] });
  expect(
    mergeLookups(once, { attachments: [attachment({})] }).attachments,
  ).toHaveLength(1);
});
