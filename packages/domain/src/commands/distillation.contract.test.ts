import { describe, expect, test } from "vitest";
import {
  type DistillationMemoryFact,
  distillationOfMemoryRevision,
  distillationsAwaitingOwner,
  openDistillation,
} from "../distillation.js";
import type {
  Assignment,
  Attachment,
  Card,
  DistillationMemoryRef,
  Review,
  WorkItem,
} from "../entities.js";
import { postComment } from "./coordination.js";
import type { CommandPorts, CommandState } from "./core.js";
import { CommandDraft } from "./core.js";
import {
  type DistillationComment,
  decideDistillation,
  requestDistillation,
} from "./distillation.js";
import { systemRuleAttention } from "./system-rules.js";
import {
  actor,
  apply,
  assignment,
  card,
  fixture,
  human,
  id,
  ports,
  value,
} from "./test-fixtures.js";

/**
 * C-958 contract: only a human asks; one open distillation per card; PM
 * Office drafts on owner-confirmed memory proposals; UI drafts need a design
 * director's passed review; nothing takes effect before the owner confirms.
 */

const CARD = id("card", 1);
const CHILD = id("card", 3);
const office = actor(4, "pm");
const ops = actor(5, "pm");
const coder = actor(1, "coder");
const system = { kind: "system" as const, project_id: human.project_id };

/** The memory store, as the host reads it inside the command. */
type Memory = Map<string, DistillationMemoryFact>;
const proposal = (
  key: string,
  revision = 1,
  over: Partial<DistillationMemoryFact> = {},
): DistillationMemoryFact => ({
  key,
  revision,
  revision_id: `MR-${key}-${revision}`,
  entry_id: `MEM-${key.length}`,
  title: `规则 ${key}`,
  status: "proposed",
  entry_status: "pending",
  owner_confirm: true,
  delegated: false,
  ...over,
});
const withMemory = (memory: Memory): CommandPorts => ({
  ...ports(),
  memory_revisions: (refs: readonly DistillationMemoryRef[]) =>
    refs.map((r) => {
      const fact = memory.get(r.key);
      return fact?.revision === r.revision ? fact : undefined;
    }),
});

function base(): CommandState {
  const s = fixture();
  const standing = (n: number, mode: "office" | "ops"): Assignment => {
    const { work_item_id: _w, ...rest } = assignment(n, "pm");
    return { ...rest, scope: "standing", standing_mode: mode };
  };
  const child: Card = { ...card(3), parent_card_id: CARD, template: "design" };
  const director: WorkItem = {
    id: id("work_item", 7),
    card_id: CHILD,
    title: "设计审核",
    kind: "verify",
    role_id: "design_director",
    status: "passed",
    required: true,
    depends_on: [],
    completion_criteria: [],
    max_review_rounds: 3,
  };
  const image = (n: number, card_id = CARD, mime = "image/png"): Attachment =>
    ({
      id: `attachment-${n}`,
      sha256: "f".repeat(64),
      mime,
      size: 10,
      card_id,
      uploaded_by: "human",
      storage_path: `x/${n}`,
      attach_to: { kind: "card", id: card_id },
      kind: "evidence",
    }) as unknown as Attachment;
  return {
    ...s,
    cards: [{ ...card(1), status: "done" }, card(2), child],
    work_items: [...s.work_items, director],
    assignments: [
      ...s.assignments.filter((a) => a.id !== id("assignment", 4)),
      standing(4, "office"),
      standing(5, "ops"),
    ],
    attachments: [
      image(1),
      image(2, CHILD),
      image(3, id("card", 2)),
      image(4, CARD, "text/plain"),
    ],
  };
}

const review = (n: number, over: Partial<Review> = {}): Review =>
  ({
    id: id("review", n),
    delivery_id: id("delivery", 1),
    target_sha: "design-v1",
    work_item_id: id("work_item", 7),
    run_id: id("run", 1),
    kind: "design",
    issues: [],
    verdict: "pass",
    blocking: false,
    recheck_required: false,
    attachments: [],
    ...over,
  }) as Review;

const ruleDraft = (
  number = 1,
  over: Partial<Extract<DistillationComment, { step: "draft" }>> = {},
): DistillationComment => ({
  step: "draft",
  number,
  kind: "rule",
  scope: "全 app 的提交类弹窗",
  rule: "提交按钮固定在底部，数量不足时禁用并标红缺口",
  positive_examples: ["SEN-C-695 组合单"],
  negative_examples: ["按钮跟随内容滚动"],
  source_cards: [],
  affected_pages: ["背包页", "任务提交页"],
  memory: [{ key: "ui/submit", revision: 1 }],
  ...over,
});

const ok = <T>(r: { ok: boolean } & ({ value: T } | { error: unknown })) =>
  value(r as never) as T;
const error = (r: {
  ok: boolean;
  error?: { code: string; message: string };
}) => {
  expect(r.ok).toBe(false);
  return r.error as { code: string; message: string };
};
const distillation = (s: CommandState, n = 1) =>
  s.cards
    .find((c) => c.id === CARD)
    ?.distillations?.find((d) => d.number === n);

function requested(s = base(), note = "提炼成全 app 可以使用的提交样式") {
  return apply(
    s,
    ok(requestDistillation(s, human, { card_id: CARD, note }, ports())),
  );
}
function drafted(memory: Memory, s = requested(), draft = ruleDraft()) {
  return apply(
    s,
    ok(
      postComment(
        s,
        office,
        { card_id: CARD, body: "提炼草稿", distillation: draft },
        withMemory(memory),
      ),
    ),
  );
}

describe("C-958 request", () => {
  test("only a human can ask, on a done or running card", () => {
    const s = base();
    for (const who of [office, ops, coder, system])
      expect(["unauthorized", "forbidden_tool"]).toContain(
        error(requestDistillation(s, who, { card_id: CARD }, ports())).code,
      );
    const next = requested(s);
    const d = distillation(next);
    expect(d).toMatchObject({
      number: 1,
      status: "requested",
      request: "提炼成全 app 可以使用的提交样式",
    });
    expect(next.timeline.at(-1)?.body).toContain("所有者发起提炼成规范 #1");
    expect(next.events.at(-1)).toMatchObject({
      type: "distillation_requested",
      payload: { number: 1 },
    });
    // A card still in progress can be distilled too; a cancelled one cannot.
    expect(
      requestDistillation(s, human, { card_id: id("card", 2) }, ports()).ok,
    ).toBe(true);
    const cancelled = {
      ...s,
      cards: s.cards.map((c) =>
        c.id === id("card", 2) ? { ...c, status: "cancelled" as const } : c,
      ),
    };
    expect(
      error(
        requestDistillation(
          cancelled,
          human,
          { card_id: id("card", 2) },
          ports(),
        ),
      ).code,
    ).toBe("illegal_transition");
  });

  test("asking again while one is open does not open a second one", () => {
    let s = requested();
    const again = error(
      requestDistillation(s, human, { card_id: CARD }, ports()),
    );
    expect(again.code).toBe("illegal_transition");
    expect(again.message).toContain("已有进行中的提炼 #1");
    const memory: Memory = new Map([["ui/submit", proposal("ui/submit")]]);
    s = drafted(memory, s);
    expect(
      error(requestDistillation(s, human, { card_id: CARD }, ports())).code,
    ).toBe("illegal_transition");
    // Once it ends the owner may ask again; numbers keep counting.
    s = apply(
      s,
      ok(
        decideDistillation(
          s,
          human,
          { card_id: CARD, number: 1, verdict: "discard" },
          withMemory(memory),
        ),
      ),
    );
    s = requested(s, "");
    expect(
      s.cards
        .find((c) => c.id === CARD)
        ?.distillations?.map((d) => [d.number, d.status]),
    ).toEqual([
      [1, "discarded"],
      [2, "requested"],
    ]);
  });

  test("PM's pending list shows a request until PM Office drafts it", () => {
    const pending = (s: CommandState) =>
      systemRuleAttention(
        new CommandDraft(s, human, "list_needs_you"),
        "2026-01-02T00:00:00.000Z",
      ).filter((a) => a.card_id === CARD);
    let s = requested();
    expect(pending(s)).toEqual([
      expect.objectContaining({
        card_id: CARD,
        detail: expect.stringContaining("请 PM Office 起草"),
        event_id: distillation(s)?.event_id,
      }),
    ]);
    s = drafted(new Map([["ui/submit", proposal("ui/submit")]]), s);
    expect(pending(s)).toEqual([]);
  });
});

describe("C-958 draft", () => {
  test("only PM Office drafts, as its own comment", () => {
    const s = requested();
    const memory: Memory = new Map([["ui/submit", proposal("ui/submit")]]);
    for (const who of [ops, coder])
      expect(["unauthorized", "forbidden_tool"]).toContain(
        error(
          postComment(
            s,
            who,
            { card_id: CARD, body: "x", distillation: ruleDraft() },
            withMemory(memory),
          ),
        ).code,
      );
    expect(
      error(
        postComment(
          s,
          human,
          { card_id: CARD, body: "x", distillation: ruleDraft() },
          withMemory(memory),
        ),
      ).code,
    ).toBe("unauthorized");
    expect(
      error(
        postComment(
          s,
          office,
          {
            card_id: CARD,
            body: "x",
            distillation: ruleDraft(),
            story_summary: true,
          },
          withMemory(memory),
        ),
      ).code,
    ).toBe("validation_failed");
  });

  test("a draft names owner-confirmed, open proposals and every required part", () => {
    const s = requested();
    const reject = (
      memory: Memory,
      draft = ruleDraft(),
      p = withMemory(memory),
    ) =>
      error(
        postComment(
          s,
          office,
          { card_id: CARD, body: "x", distillation: draft },
          p,
        ),
      ).message;
    expect(reject(new Map())).toContain("没有 ui/submit r1");
    expect(
      reject(
        new Map([
          ["ui/submit", proposal("ui/submit", 1, { owner_confirm: false })],
        ]),
      ),
    ).toContain("需所有者确认");
    expect(
      reject(
        new Map([["ui/submit", proposal("ui/submit", 1, { delegated: true })]]),
      ),
    ).toContain("委托 PM 代确认");
    expect(
      reject(
        new Map([
          ["ui/submit", proposal("ui/submit", 1, { status: "confirmed" })],
        ]),
      ),
    ).toContain("已处理或已失效");
    const memory: Memory = new Map([["ui/submit", proposal("ui/submit")]]);
    expect(reject(memory, ruleDraft(1, { memory: [] }))).toContain(
      "至少引用 1 条",
    );
    expect(reject(memory, ruleDraft(1, { negative_examples: [] }))).toContain(
      "反例",
    );
    expect(reject(memory, ruleDraft(1, { scope: " " }))).toContain("适用范围");
    expect(
      reject(memory, ruleDraft(1, { affected_pages: undefined as never })),
    ).toContain("受影响页面");
    // Without the host's memory reader the draft is refused, never trusted.
    expect(reject(memory, ruleDraft(), ports())).toContain(
      "主机未提供项目记忆",
    );
    // A UI draft also needs the design doc change and an image of this card or a child.
    const ui = (
      over: Partial<Extract<DistillationComment, { step: "draft" }>>,
    ) => ruleDraft(1, { kind: "ui", ...over });
    expect(reject(memory, ui({ images: ["attachment-1"] }))).toContain(
      "设计文档改动",
    );
    expect(
      reject(
        memory,
        ui({
          doc: {
            path: "docs/governance/locked-components.md",
            change: "LOCK-07",
          },
        }),
      ),
    ).toContain("效果图");
    for (const other of ["attachment-3", "attachment-4"])
      expect(
        reject(
          memory,
          ui({ doc: { path: "docs/x.md", change: "c" }, images: [other] }),
        ),
      ).toContain("本卡或其子卡上的图片");
  });

  test("a rule draft goes to the owner with every part on the timeline, and nothing takes effect", () => {
    const memory: Memory = new Map([["ui/submit", proposal("ui/submit")]]);
    const s = drafted(memory);
    const d = distillation(s);
    expect(d?.status).toBe("awaiting_owner");
    expect(d?.draft).toMatchObject({
      kind: "rule",
      source_cards: [CARD],
      affected_pages: ["背包页", "任务提交页"],
      memory: [
        {
          key: "ui/submit",
          revision: 1,
          entry_id: "MEM-9",
          title: "规则 ui/submit",
        },
      ],
      images: [],
    });
    const body = s.timeline.map((t) => t.body).join("\n");
    for (const part of [
      "适用范围",
      "规则：",
      "正例",
      "反例",
      "来源卡",
      "受影响页面",
      "项目记忆",
      "确认前不生效",
    ])
      expect(body).toContain(part);
    expect(s.events.at(-1)).toMatchObject({
      type: "distillation_drafted",
      payload: { status: "awaiting_owner" },
    });
    expect(distillationsAwaitingOwner(s.cards)).toEqual([
      expect.objectContaining({ card_id: CARD, number: 1 }),
    ]);
    expect(distillationOfMemoryRevision(s.cards, "ui/submit", 1)).toEqual({
      card_id: CARD,
      number: 1,
    });
    // While the owner holds it PM cannot change it.
    expect(
      error(
        postComment(
          s,
          office,
          { card_id: CARD, body: "x", distillation: ruleDraft() },
          withMemory(memory),
        ),
      ).message,
    ).toContain("正等所有者确认");
    // No memory decision is produced until the owner confirms.
    expect(s.events.some((e) => e.type === "distillation_effective")).toBe(
      false,
    );
  });
});

describe("C-958 design check", () => {
  const memory: Memory = new Map([["ui/submit", proposal("ui/submit")]]);
  const uiDraft = ruleDraft(1, {
    kind: "ui",
    doc: {
      path: "docs/governance/locked-components.md",
      change: "新增 LOCK-07 提交样式",
    },
    images: ["attachment-1", "attachment-2"],
  });
  const check = (s: CommandState, review_id = id("review", 8)) =>
    postComment(
      s,
      office,
      {
        card_id: CARD,
        body: "设计总监已核",
        distillation: { step: "design_check", number: 1, review_id },
      },
      ports(),
    );

  test("a UI draft waits for a design director's passed review of this draft", () => {
    let s: CommandState = { ...requested(), reviews: [review(5)] };
    s = drafted(memory, s, uiDraft);
    expect(distillation(s)?.status).toBe("design_review");
    expect(distillationsAwaitingOwner(s.cards)).toEqual([]);
    expect(
      error(
        decideDistillation(
          s,
          human,
          { card_id: CARD, number: 1, verdict: "confirm" },
          withMemory(memory),
        ),
      ).message,
    ).toContain("等设计总监核对");
    // An older review, a rejection, another role or an unrelated card does not count.
    expect(error(check(s, id("review", 5))).message).toContain("早于当前草稿");
    const other = (
      over: Partial<Review>,
      items: readonly WorkItem[] = s.work_items,
    ): CommandState => ({
      ...s,
      work_items: items,
      reviews: [...s.reviews, review(8, over)],
    });
    expect(error(check(other({ verdict: "reject" }))).message).toContain(
      "设计总监给出的通过审核",
    );
    expect(
      error(check(other({ work_item_id: id("work_item", 2) }))).message,
    ).toContain("设计总监给出的通过审核");
    expect(
      error(
        check(
          other(
            {},
            s.work_items.map((w) =>
              w.id === id("work_item", 7)
                ? { ...w, card_id: id("card", 2) }
                : w,
            ),
          ),
        ),
      ).message,
    ).toContain("本卡或其子卡");
    expect(
      error(
        postComment(
          other({}),
          ops,
          {
            card_id: CARD,
            body: "x",
            distillation: {
              step: "design_check",
              number: 1,
              review_id: id("review", 8),
            },
          },
          ports(),
        ),
      ).code,
    ).toBe("unauthorized");
    s = apply(other({}), ok(check(other({}))));
    expect(distillation(s)).toMatchObject({
      status: "awaiting_owner",
      design_check: { review_id: id("review", 8), card_id: CHILD },
    });
    expect(s.events.at(-1)?.type).toBe("distillation_design_checked");
  });
});

describe("C-958 owner decision", () => {
  const confirm = (s: CommandState, memory: Memory, who = human) =>
    decideDistillation(
      s,
      who,
      { card_id: CARD, number: 1, verdict: "confirm" },
      withMemory(memory),
    );

  test("only the owner confirms; confirmation hands the proposals to the host and records them", () => {
    const memory: Memory = new Map([["ui/submit", proposal("ui/submit")]]);
    const s = drafted(memory);
    for (const who of [office, ops, system])
      expect(["unauthorized", "forbidden_tool"]).toContain(
        error(confirm(s, memory, who)).code,
      );
    const effect = ok(confirm(s, memory));
    expect(effect.data).toEqual({
      card_id: CARD,
      number: 1,
      status: "effective",
      confirm_revision_ids: ["MR-ui/submit-1"],
      reject_revision_ids: [],
    });
    const next = apply(s, effect);
    expect(distillation(next)?.status).toBe("effective");
    expect(
      openDistillation(next.cards.find((c) => c.id === CARD) as Card),
    ).toBeUndefined();
    const line = next.timeline.at(-1)?.body ?? "";
    expect(line).toContain("已提炼（#1）");
    expect(line).toContain("MEM-9 ui/submit r1");
    expect(distillation(next)?.effective?.entry_id).toBe(
      next.timeline.at(-1)?.id,
    );
  });

  test("a UI draft records its design doc on the effective line", () => {
    const memory: Memory = new Map([["ui/submit", proposal("ui/submit")]]);
    let s: CommandState = { ...requested(), reviews: [] };
    s = drafted(
      memory,
      s,
      ruleDraft(1, {
        kind: "ui",
        doc: {
          path: "docs/governance/locked-components.md",
          change: "LOCK-07",
          commit: "abcdef1234567",
        },
        images: ["attachment-1"],
      }),
    );
    s = { ...s, reviews: [review(1)] };
    s = apply(
      s,
      ok(
        postComment(
          s,
          office,
          {
            card_id: CARD,
            body: "ok",
            distillation: {
              step: "design_check",
              number: 1,
              review_id: id("review", 1),
            },
          },
          ports(),
        ),
      ),
    );
    const next = apply(s, ok(confirm(s, memory)));
    expect(next.timeline.at(-1)?.body).toContain(
      "设计文档 docs/governance/locked-components.md（提交 abcdef123456）",
    );
  });

  test("an owner edit made after the draft counts; a rejected or stale proposal refuses confirmation", () => {
    const memory: Memory = new Map([["ui/submit", proposal("ui/submit")]]);
    const s = drafted(memory);
    const edited: Memory = new Map([
      [
        "ui/submit",
        proposal("ui/submit", 1, {
          status: "stale",
          entry_status: "active",
          current: {
            revision: 2,
            decided_by_owner: true,
            decided_at: "2026-01-01T00:00:00.000Z",
          },
        }),
      ],
    ]);
    const effect = ok(confirm(s, edited));
    expect(effect.data.confirm_revision_ids).toEqual([]);
    expect(distillation(apply(s, effect))?.effective?.memory).toEqual([
      { key: "ui/submit", revision: 2, entry_id: "MEM-9" },
    ]);
    for (const fact of [
      proposal("ui/submit", 1, { status: "rejected" }),
      proposal("ui/submit", 1, {
        status: "stale",
        entry_status: "active",
        current: {
          revision: 2,
          decided_by_owner: false,
          decided_at: "2026-01-01T00:00:00.000Z",
        },
      }),
      proposal("ui/submit", 1, {
        status: "stale",
        entry_status: "active",
        current: {
          revision: 2,
          decided_by_owner: true,
          decided_at: "2025-12-31T00:00:00.000Z",
        },
      }),
    ]) {
      const refused = error(confirm(s, new Map([["ui/submit", fact]])));
      expect(refused.code).toBe("stale_target");
      expect(refused.message).toContain("退回 PM 重拟");
    }
    expect(error(confirm(s, new Map())).code).toBe("stale_target");
  });

  test("returning sends it back to PM Office with the note; discarding rejects its open proposals", () => {
    const memory: Memory = new Map([["ui/submit", proposal("ui/submit")]]);
    let s = drafted(memory);
    expect(
      error(
        decideDistillation(
          s,
          human,
          { card_id: CARD, number: 1, verdict: "return" },
          withMemory(memory),
        ),
      ).message,
    ).toContain("退回原因");
    s = apply(
      s,
      ok(
        decideDistillation(
          s,
          human,
          {
            card_id: CARD,
            number: 1,
            verdict: "return",
            note: "正例换成设置页",
          },
          withMemory(memory),
        ),
      ),
    );
    expect(distillation(s)).toMatchObject({
      status: "requested",
      returned: { note: "正例换成设置页" },
    });
    expect(
      error(
        decideDistillation(
          s,
          human,
          { card_id: CARD, number: 1, verdict: "confirm" },
          withMemory(memory),
        ),
      ).message,
    ).toContain("还没有草稿");
    s = drafted(memory, s);
    expect(distillation(s)?.status).toBe("awaiting_owner");
    const discarded = ok(
      decideDistillation(
        s,
        human,
        { card_id: CARD, number: 1, verdict: "discard" },
        withMemory(memory),
      ),
    );
    expect(discarded.data).toMatchObject({
      status: "discarded",
      confirm_revision_ids: [],
      reject_revision_ids: ["MR-ui/submit-1"],
    });
    s = apply(s, discarded);
    expect(
      error(
        decideDistillation(
          s,
          human,
          { card_id: CARD, number: 1, verdict: "confirm" },
          withMemory(memory),
        ),
      ).message,
    ).toContain("已结束");
  });
});
