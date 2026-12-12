/**
 * M5.3 reference links (plan §3.4).
 *
 * The frontend turns the identifiers the server listed into links and nothing
 * else: an unknown id, or an id listed as text in a different form, stays text.
 */
import { expect, test } from "vitest";
import { linkifyReferences, referenceHref } from "./refs.js";

test("each reference kind has a destination", () => {
  expect(referenceHref({ kind: "card", id: "C-2" }, "p-1", "C-1")).toBe(
    "#/p/p-1/cards/C-2",
  );
  expect(referenceHref({ kind: "decision", id: "Q-2" }, "p-1", "C-1")).toBe(
    "#/p/p-1/cards/C-1?at=decision-Q-2",
  );
  expect(referenceHref({ kind: "delivery", id: "V-4" }, "p-1", "C-1")).toBe(
    "#/p/p-1/cards/C-1?at=delivery-V-4",
  );
  expect(referenceHref({ kind: "human_action", id: "H-3" }, "p-1", "C-1")).toBe(
    "#/p/p-1/cards/C-1?at=human-action-H-3",
  );
  expect(
    referenceHref({ kind: "timeline_entry", id: "C-1#7" }, "p-1", "C-1"),
  ).toBe("#/p/p-1/cards/C-1?at=entry-C-1%237");
  // A server-resolved card target wins over the currently open card.
  expect(
    referenceHref(
      { kind: "decision", id: "Q-2", card_id: "C-9" },
      "p-1",
      "C-1",
    ),
  ).toBe("#/p/p-1/cards/C-9?at=decision-Q-2");
  expect(
    referenceHref(
      { kind: "pr", url: "https://example.com/pr/1" },
      "p-1",
      "C-1",
    ),
  ).toBe("https://example.com/pr/1");
  expect(
    referenceHref({ kind: "pr", url: "javascript:alert(1)" }, "p-1", "C-1"),
  ).toBe(undefined);
  // Without a card target, a non-card reference must not invent a fragment.
  expect(referenceHref({ kind: "decision", id: "Q-2" }, "p-1")).toBe(undefined);
});

test("C-132: legacy q(n) / h(n) text in old comments links to the Q-n / H-n record", () => {
  const body = "旧评论见 q(95)、h(16) 和 Q-95；q(9) 不在列表里。";
  expect(
    linkifyReferences(
      body,
      [
        { kind: "decision", id: "Q-95" },
        { kind: "human_action", id: "H-16" },
      ],
      "p-1",
      "C-1",
    ),
  ).toBe(
    "旧评论见 [q(95) 拍板](#/p/p-1/cards/C-1?at=decision-Q-95)、[h(16) 待你执行](#/p/p-1/cards/C-1?at=human-action-H-16) 和 [Q-95 拍板](#/p/p-1/cards/C-1?at=decision-Q-95)；q(9) 不在列表里。",
  );
});

test("only listed identifiers become links", () => {
  const body = "见 C-1 和 D-3；C-9 还没建。";
  const linked = linkifyReferences(
    body,
    [
      { kind: "card", id: "C-1" },
      { kind: "decision", id: "D-3" },
    ],
    "p-1",
    "C-1",
  );
  expect(linked).toContain("[C-1 卡片](#/p/p-1/cards/C-1)");
  expect(linked).toContain("[D-3 拍板](#/p/p-1/cards/C-1?at=decision-D-3)");
  expect(linked).toContain("C-9 还没建");
});

test("an id inside a word or an existing link is left alone", () => {
  expect(
    linkifyReferences("ABC-1 不是编号", [{ kind: "card", id: "C-1" }], "p-1"),
  ).toBe("ABC-1 不是编号");
  const already = linkifyReferences(
    "[C-1](#/p/p-1/cards/C-1)",
    [{ kind: "card", id: "C-1" }],
    "p-1",
  );
  expect(already).toBe("[C-1](#/p/p-1/cards/C-1)");
  expect(already.match(/\[C-1\]/gu)).toHaveLength(1);
});

test("an empty reference list changes nothing", () => {
  expect(linkifyReferences("见 C-1", [], "p-1")).toBe("见 C-1");
});

test.each([false, true])(
  "mixed references are scanned once, preserving addresses, longest IDs and existing Markdown (reverse=%s)",
  (reverse) => {
    const refs = [
      { kind: "delivery" as const, id: "D-5" },
      { kind: "card" as const, id: "C-1" },
      { kind: "timeline_entry" as const, id: "C-1#98" },
    ];
    const body =
      "见 D-5、C-1#98 和 C-1。已有 [C-1](#/p/p-m5s/cards/C-1?at=decision-q(4))，代码 `C-1 D-5`。\n```\nC-1#98 D-5\n```";
    const result = linkifyReferences(
      body,
      reverse ? refs.reverse() : refs,
      "p-m5s",
      "C-1",
    );
    expect(result).toBe(
      "见 [D-5 交付](#/p/p-m5s/cards/C-1?at=delivery-D-5)、[C-1#98 时间线条目](#/p/p-m5s/cards/C-1?at=entry-C-1%2398) 和 [C-1 卡片](#/p/p-m5s/cards/C-1)。已有 [C-1](#/p/p-m5s/cards/C-1?at=decision-q(4))，代码 `C-1 D-5`。\n```\nC-1#98 D-5\n```",
    );
    expect(linkifyReferences(result, refs, "p-m5s", "C-1")).toBe(result);
  },
);

test("C-674: a full number links into its own project; the short number stays local", () => {
  const foreign = {
    kind: "card",
    id: "SEN-C-34",
    local_id: "C-34",
    card_id: "C-34",
    project_id: "sensen-godot",
  } as const;
  expect(referenceHref(foreign, "cardigan", "C-1")).toBe(
    "#/p/sensen-godot/cards/C-34",
  );
  // A foreign decision without a card never borrows the open card.
  expect(
    referenceHref(
      {
        kind: "decision",
        id: "SEN-Q-5",
        local_id: "Q-5",
        project_id: "sensen-godot",
      },
      "cardigan",
      "C-1",
    ),
  ).toBeUndefined();
  const body = linkifyReferences(
    "见 SEN-C-34 和 C-34；`SEN-C-34` 不改",
    [foreign, { kind: "card", id: "C-34" }],
    "cardigan",
    "C-1",
  );
  expect(body).toBe(
    "见 [SEN-C-34 卡片](#/p/sensen-godot/cards/C-34) 和 [C-34 卡片](#/p/cardigan/cards/C-34)；`SEN-C-34` 不改",
  );
  // An unresolved full number never lends its short tail to a local link.
  expect(
    linkifyReferences("SEN-C-34", [{ kind: "card", id: "C-34" }], "cardigan"),
  ).toBe("SEN-C-34");
});

test("C-975: a copied full timeline number pasted in a comment links to that entry in its project", () => {
  const foreign = {
    kind: "timeline_entry",
    id: "SEN-C-697#76",
    local_id: "C-697#76",
    card_id: "C-697",
    project_id: "sensen",
  } as const;
  const own = {
    kind: "timeline_entry",
    id: "CDG-C-970#3",
    local_id: "C-970#3",
    card_id: "C-970",
    project_id: "cardigan",
  } as const;
  expect(
    linkifyReferences(
      "见 SEN-C-697#76 和 CDG-C-970#3",
      [foreign, own],
      "cardigan",
      "C-975",
    ),
  ).toBe(
    "见 [SEN-C-697#76 时间线条目](#/p/sensen/cards/C-697?at=entry-C-697%2376) 和 [CDG-C-970#3 时间线条目](#/p/cardigan/cards/C-970?at=entry-C-970%233)",
  );
});
