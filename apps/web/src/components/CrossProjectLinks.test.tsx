// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import type {
  CardListItem,
  CrossProjectLinks,
  CrossProjectLinkView,
  ProjectSummary,
} from "../api.js";
import { DEFAULT_CARD_DISPLAY } from "../card-display.js";
import { changeControl } from "../testing/controls.js";
import { card } from "../testing/fixtures.js";
import { BoardCard } from "./BoardCard.js";
import {
  CrossProjectCell,
  crossProjectEnds,
  crossProjectTipLines,
  inCrossProjectFilter,
} from "./CrossProjectLinks.js";
import { CrossProjectSections } from "./CrossProjectSections.js";
import { projectSwitcherGroups } from "./ProjectIcon.js";
import { SelectControl } from "./ui/select-control.js";

/** C-1110 (C-1109 方案 B): other projects' cards on the detail, board and list. */

afterEach(cleanup);
if (!globalThis.ResizeObserver)
  Object.defineProperty(globalThis, "ResizeObserver", {
    configurable: true,
    value: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  });

const granted = (
  id: string,
  title: string,
  extra: Partial<CrossProjectLinkView & { access: "granted" }> = {},
): CrossProjectLinkView => {
  const [code, ...local] = id.split("-");
  return {
    id,
    access: "granted",
    same_group: true,
    project_id: (code ?? "").toLowerCase(),
    local_id: local.join("-"),
    title,
    status: "in_progress",
    merged: false,
    blocked: false,
    ...extra,
  };
};
const forbidden = (id: string): CrossProjectLinkView => ({
  id,
  access: "forbidden",
});

/** C-12 of the design: three links (one blocked, one merged), one backlink. */
const C12: CrossProjectLinks = {
  links: [
    granted("FNKA-C-5", "库存接口按批次返回"),
    granted("FNKA-C-9", "批次锁定与释放", { blocked: true }),
    granted("FNKD-C-3", "批次字段文档方案", { status: "done", merged: true }),
  ],
  linked_by: [granted("FNKD-C-7", "协同方案总览", { status: "review" })],
};
/** The same card for a member without a grant for FNKD. */
const C12_MEMBER: CrossProjectLinks = {
  links: [C12.links[0], C12.links[1], forbidden("FNKD-C-3")].filter(
    (end): end is CrossProjectLinkView => end !== undefined,
  ),
  linked_by: [forbidden("FNKD-C-7")],
};

test("the detail lists 关联项目 and 被关联 rows with full number, title and status, linking into the other project", () => {
  render(<CrossProjectSections links={C12} />);
  const out = screen.getByRole("list", { name: "关联项目" });
  expect(screen.getByRole("heading", { name: "关联项目（3）" })).toBeTruthy();
  expect(screen.getByRole("heading", { name: "被关联（1）" })).toBeTruthy();
  const rows = within(out).getAllByRole("listitem");
  expect(rows.map((row) => row.textContent)).toEqual([
    "FNKA-C-5库存接口按批次返回进行中",
    "FNKA-C-9批次锁定与释放阻塞",
    "FNKD-C-3批次字段文档方案已合并",
  ]);
  expect(
    within(rows[0] as HTMLElement)
      .getByRole("link", { name: "库存接口按批次返回" })
      .getAttribute("href"),
  ).toBe("#/p/fnka/cards/C-5");
});

test("an ungranted end shows only its number and 无权查看: no link, title or status", () => {
  render(<CrossProjectSections links={C12_MEMBER} />);
  const out = screen.getByRole("list", { name: "关联项目" });
  const hidden = within(out).getAllByRole("listitem")[2] as HTMLElement;
  expect(hidden.textContent).toBe("FNKD-C-3无权查看—");
  expect(within(hidden).queryByRole("link")).toBeNull();
  const back = screen.getByRole("list", { name: "被关联" });
  expect(back.textContent).toBe("FNKD-C-7无权查看—");
  expect(document.body.textContent).not.toContain("批次字段文档方案");
  expect(document.body.textContent).not.toContain("协同方案总览");
  // Still counted: everyone sees the same number of linked cards.
  expect(screen.getByRole("heading", { name: "关联项目（3）" })).toBeTruthy();
});

test("the hover lines put blocked, then cancelled ends first; hidden ends say 无权查看 and keep 关联本卡", () => {
  expect(crossProjectTipLines(crossProjectEnds(C12_MEMBER))).toEqual([
    "FNKA-C-9 批次锁定与释放 · 阻塞",
    "FNKA-C-5 库存接口按批次返回 · 进行中",
    "FNKD-C-3 · 无权查看",
    "FNKD-C-7 · 无权查看 · 关联本卡",
  ]);
});

const boardCard = (links: CrossProjectLinks | undefined) =>
  render(
    <BoardCard
      card={{ ...card, ...(links ? { cross_project: links } : {}) }}
      projectId="fnk-collab"
      display={DEFAULT_CARD_DISPLAY}
    />,
  );

test("the board marker counts both ways, turns red with 对方阻塞, amber when only cancelled", () => {
  boardCard(C12);
  const marker = screen.getByRole("link", { name: /^跨项目关联：/ });
  expect(marker.getAttribute("aria-label")).toBe("跨项目关联：4 张，对方阻塞");
  expect(marker.textContent).toBe("4对方阻塞");
  expect(marker.className).toMatch(/crossProjectBlocked/);
  cleanup();
  boardCard({
    links: [granted("FNKA-C-11", "离线库存快照", { status: "cancelled" })],
    linked_by: [],
  });
  const amber = screen.getByRole("link", { name: /^跨项目关联：/ });
  expect(amber.textContent).toBe("1对方已取消");
  expect(amber.className).toMatch(/crossProjectCancelled/);
  cleanup();
  boardCard(undefined);
  expect(screen.queryByRole("link", { name: /^跨项目关联：/ })).toBeNull();
});

test("a blocked end the viewer may not see does not color the marker", () => {
  boardCard({
    links: [forbidden("FNKD-C-3"), granted("FNKA-C-6", "评论推送接口")],
    linked_by: [],
  });
  const marker = screen.getByRole("link", { name: /^跨项目关联：/ });
  expect(marker.getAttribute("aria-label")).toBe("跨项目关联：2 张");
  expect(marker.className).not.toMatch(/crossProject(Blocked|Cancelled)/);
});

test("the list cell writes N 张 and the worst end; none is —", () => {
  render(<CrossProjectCell links={C12} />);
  const cell = screen.getByRole("button", {
    name: "跨项目关联：4 张，对方阻塞",
  });
  expect(cell.textContent).toBe("4 张对方阻塞");
  cleanup();
  render(<CrossProjectCell links={undefined} />);
  expect(document.body.textContent).toBe("—");
});

test("the 关联 filter keeps linked cards, and troubled ones by ends the viewer may see", () => {
  const item = (links?: CrossProjectLinks) =>
    ({ ...card, ...(links ? { cross_project: links } : {}) }) as CardListItem;
  expect(inCrossProjectFilter(item(), "")).toBe(true);
  expect(inCrossProjectFilter(item(), "any")).toBe(false);
  expect(inCrossProjectFilter(item(C12_MEMBER), "any")).toBe(true);
  expect(inCrossProjectFilter(item(C12_MEMBER), "trouble")).toBe(true);
  const hiddenOnly = { links: [forbidden("FNKD-C-3")], linked_by: [] };
  expect(inCrossProjectFilter(item(hiddenOnly), "any")).toBe(true);
  expect(inCrossProjectFilter(item(hiddenOnly), "trouble")).toBe(false);
});

test("the switcher puts each group's projects first under its name, then the rest", () => {
  const p = (id: string, group?: string): ProjectSummary => ({
    id,
    name: id,
    created_at: "2026-01-01T00:00:00.000Z",
    ...(group ? { group } : {}),
  });
  expect(
    projectSwitcherGroups([
      p("cardigan"),
      p("fnk-app", "FNK"),
      p("sentinel"),
      p("fuenke", "FNK"),
    ]).map(({ group, projects }) => [group, projects.map((x) => x.id)]),
  ).toEqual([
    ["FNK", ["fnk-app", "fuenke"]],
    [undefined, ["cardigan", "sentinel"]],
  ]);
});

test("SelectControl shows an optgroup as a titled section and keeps every option selectable", () => {
  let chosen = "";
  render(
    <SelectControl
      aria-label="项目"
      value="fnk-collab"
      onValueChange={(v) => {
        chosen = v;
      }}
    >
      <optgroup label="FNK">
        <option value="fnk-app">fnk-app</option>
        <option value="fnk-collab">fnk-collab</option>
      </optgroup>
      <option value="cardigan">cardigan</option>
    </SelectControl>,
  );
  changeControl(screen.getByRole("combobox", { name: "项目" }), {
    target: { value: "cardigan" },
  });
  expect(chosen).toBe("cardigan");
});

test("SelectControl lists optgroup options under the group title, a separator before the rest", async () => {
  const { fireEvent } = await import("@testing-library/react");
  render(
    <SelectControl
      aria-label="项目"
      value="fnk-collab"
      onValueChange={() => {}}
    >
      <optgroup label="FNK">
        <option value="fnk-app">fnk-app</option>
        <option value="fnk-collab">fnk-collab</option>
      </optgroup>
      <option value="cardigan">cardigan</option>
    </SelectControl>,
  );
  if (!HTMLElement.prototype.scrollIntoView)
    HTMLElement.prototype.scrollIntoView = () => {};
  if (!HTMLElement.prototype.hasPointerCapture)
    HTMLElement.prototype.hasPointerCapture = () => false;
  fireEvent.keyDown(screen.getByRole("combobox", { name: "项目" }), {
    key: "ArrowDown",
  });
  const listbox = await screen.findByRole("listbox");
  const [group] = within(listbox).getAllByRole("group") as [HTMLElement];
  expect(within(group).getByText("FNK")).toBeTruthy();
  expect(
    within(group)
      .getAllByRole("option")
      .map((o) => o.textContent),
  ).toEqual(["fnk-app", "fnk-collab"]);
  expect(listbox.querySelector('[data-ui="separator"]')).toBeTruthy();
  expect(
    within(listbox)
      .getAllByRole("option")
      .map((o) => o.textContent),
  ).toEqual(["fnk-app", "fnk-collab", "cardigan"]);
});
