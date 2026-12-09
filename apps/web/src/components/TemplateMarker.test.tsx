// @vitest-environment jsdom

import {
  builtinCardTemplatesForFlow,
  builtinCardTemplateVersions,
  CARD_TEMPLATE_ICONS,
} from "@cardigan/domain";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { CardListItem } from "../api.js";
import { DEFAULT_CARD_DISPLAY } from "../card-display.js";
import { card, cardDetail, fakeClient } from "../testing/fixtures.js";
import { CardDetailPage } from "../views/CardDetailPage.js";
import { CardListPage } from "../views/CardListPage.js";
import { BoardCard } from "./BoardCard.js";
import { CARD_LEGEND_GROUPS } from "./CardLegend.js";
import { Drawer } from "./Drawer.js";
import {
  TEMPLATE_GLYPHS,
  TemplateMarker,
  templateIdentity,
} from "./TemplateMarker.js";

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
  vi.unstubAllGlobals();
  window.location.hash = "";
  localStorage.clear();
});
const dev = { id: "dev", title: "开发卡", version: 2, builtin: true };
const example: CardListItem = {
  ...card,
  template: "dev",
  template_version: 2,
  template_info: dev,
};

test("Escape dismisses the template hint before its containing drawer", async () => {
  const onOpenChange = vi.fn();
  render(
    <Drawer open title="卡片" onOpenChange={onOpenChange}>
      <TemplateMarker card={example} info={dev} force />
    </Drawer>,
  );
  const trigger = await screen.findByRole("button", {
    name: "模板：开发卡 · v2",
  });
  act(() => trigger.focus());
  expect(trigger.getAttribute("data-state")).toBe("open");
  fireEvent.keyDown(trigger, { key: "Escape" });
  expect(trigger.getAttribute("data-state")).toBe("closed");
  expect(document.activeElement).toBe(trigger);
  expect(onOpenChange).not.toHaveBeenCalled();
  fireEvent.keyDown(trigger, { key: "Escape" });
  expect(onOpenChange).toHaveBeenCalledWith(false);
});

test.each([false, true])(
  "Escape dismisses a hovered hint without moving focus (drawer=%s)",
  async (inDrawer) => {
    const onOpenChange = vi.fn();
    const marker = <TemplateMarker card={example} info={dev} force />;
    render(
      inDrawer ? (
        <Drawer
          open
          title="卡片"
          initialFocus="close"
          onOpenChange={onOpenChange}
        >
          {marker}
        </Drawer>
      ) : (
        marker
      ),
    );
    const trigger = await screen.findByRole("button", {
      name: "模板：开发卡 · v2",
    });
    const originalFocus = document.activeElement;
    expect(originalFocus).not.toBe(trigger);
    if (inDrawer)
      expect(originalFocus?.classList.contains("drawer-close")).toBe(true);
    if (!originalFocus) throw new Error("Missing natural focus");
    fireEvent.pointerEnter(trigger, { pointerType: "mouse" });
    expect(trigger.getAttribute("data-state")).toBe("open");
    fireEvent.keyDown(originalFocus, { key: "Escape" });
    expect(trigger.getAttribute("data-state")).toBe("closed");
    expect(document.querySelector(".template-marker-tip")).toBeNull();
    expect(document.activeElement).toBe(originalFocus);
    expect(onOpenChange).not.toHaveBeenCalled();
    fireEvent.keyDown(originalFocus, { key: "Escape" });
    if (inDrawer) expect(onOpenChange).toHaveBeenCalledWith(false);
  },
);

test("leaving a card with a visible hint does not consume subsequent Escape keys", () => {
  const view = render(<TemplateMarker card={example} info={dev} force />);
  fireEvent.pointerEnter(
    screen.getByRole("button", { name: "模板：开发卡 · v2" }),
  );
  view.unmount();
  const onEscape = vi.fn();
  document.addEventListener("keydown", onEscape);
  fireEvent.keyDown(document.body, { key: "Escape" });
  expect(onEscape).toHaveBeenCalledOnce();
  document.removeEventListener("keydown", onEscape);
});

test("only a confirmed builtin dev v2 is omitted, including when the number is hidden", () => {
  const { rerender, container } = render(
    <BoardCard
      card={example}
      display={{ ...DEFAULT_CARD_DISPLAY, number: false }}
      projectId="p-1"
    />,
  );
  expect(screen.queryByRole("button", { name: /模板/ })).toBeNull();
  for (const info of [
    undefined,
    null,
    { ...dev, builtin: false },
    { ...dev, version: 1 },
  ]) {
    rerender(
      <BoardCard
        card={{ ...example, template_info: info }}
        display={{ ...DEFAULT_CARD_DISPLAY, number: false }}
        projectId="p-1"
      />,
    );
    expect(screen.getByRole("button", { name: /模板/ })).toBeTruthy();
    expect(
      container.querySelector('[data-template-glyph="custom"]'),
    ).toBeTruthy();
  }
  rerender(<TemplateMarker card={example} info={dev} force />);
  expect(
    screen.getByRole("button", { name: "模板：开发卡 · v2" }),
  ).toBeTruthy();
});

test("all builtin shapes have legend coverage; old, custom and missing templates keep their identity", () => {
  for (const kind of Object.keys(TEMPLATE_GLYPHS)) {
    expect(
      CARD_LEGEND_GROUPS.flatMap((g) => g.rows).some(
        (r) => r.id === `template-${kind}`,
      ),
    ).toBe(true);
    expect(
      templateIdentity(
        { template: kind, template_version: 1 },
        { ...dev, id: kind, version: 1 },
      ).kind,
    ).toBe(kind);
  }
  expect(
    templateIdentity(
      { template: "dev", template_version: 1 },
      { ...dev, version: 1 },
    ),
  ).toMatchObject({ omitted: false, label: "模板：开发卡 · v1" });
  expect(
    templateIdentity({ template: "dev", template_version: 3 }, dev),
  ).toMatchObject({
    omitted: false,
    kind: "custom",
    label: "模板：未识别模板（dev） · v3",
  });
  // C-771: like the server, a card that recorded no version is bound to v1.
  expect(
    templateIdentity({ template: "dev" }, { ...dev, version: 1 }),
  ).toMatchObject({
    kind: "dev",
    name: "开发卡",
    omitted: false,
    label: "模板：开发卡 · 版本未记录",
  });
  expect(
    templateIdentity(
      { template: "general" },
      { ...dev, id: "general", title: "通用任务", version: 1 },
    ).name,
  ).toBe("通用任务");
  // …never to a newer version the server resolved for someone else.
  expect(templateIdentity({ template: "dev" }, dev)).toMatchObject({
    kind: "custom",
    name: "未识别模板（dev）",
  });
  expect(templateIdentity({})).toMatchObject({
    omitted: false,
    label: "模板：未知模板 · 版本未记录",
  });
  expect(
    templateIdentity(
      { template: "custom", template_version: 3 },
      {
        ...dev,
        id: "custom",
        version: 3,
        builtin: false,
        title: "长名称".repeat(50),
      },
    ).label,
  ).toBe(`模板：${"长名称".repeat(50)} · v3`);
});

test("C-868: every builtin template has its own shape and no two shapes match", () => {
  const ids = [
    ...new Set(
      [...builtinCardTemplateVersions, ...builtinCardTemplatesForFlow(5)].map(
        (t) => t.id,
      ),
    ),
  ];
  expect(ids.sort()).toEqual(
    [
      "artifact",
      "design",
      "dev",
      "experiment",
      "fast_patch",
      "general",
      "integration",
      "product",
      "release",
      "story",
      "ui",
    ].sort(),
  );
  const kinds = ids.map(
    (id) =>
      templateIdentity(
        { template: id, template_version: 1 },
        { id, title: id, version: 1, builtin: true },
      ).kind,
  );
  expect(kinds).toEqual(ids);
  expect(kinds).not.toContain("custom");
  expect(Object.keys(TEMPLATE_GLYPHS).sort()).toEqual(
    [...CARD_TEMPLATE_ICONS].sort(),
  );
  const glyphs = Object.values(TEMPLATE_GLYPHS);
  for (const key of ["path", "shape", "name"] as const)
    expect(new Set(glyphs.map((g) => g[key])).size).toBe(glyphs.length);
});

test("C-868: a project template shows its registered icon and falls back to the hexagon", () => {
  const art = { id: "art", title: "美术卡", version: 2, builtin: false };
  const at = (icon?: string, version = 2) =>
    templateIdentity(
      { template: "art", template_version: version },
      icon === undefined ? art : { ...art, icon },
    );
  expect(at("frame")).toMatchObject({ kind: "frame", name: "美术卡" });
  expect(at("story").kind).toBe("story");
  expect(at().kind).toBe("custom");
  for (const icon of ["star", "", "constructor", "toString"])
    expect(at(icon).kind).toBe("custom");
  // Only the version the card is bound to may lend its icon.
  expect(at("frame", 1).kind).toBe("custom");
  // A builtin keeps the shape of its own id, whatever icon it carries.
  expect(
    templateIdentity(
      { template: "general", template_version: 1 },
      {
        id: "general",
        title: "通用任务",
        version: 1,
        builtin: true,
        icon: "frame",
      },
    ).kind,
  ).toBe("general");
  render(
    <TemplateMarker
      card={{ template: "art", template_version: 2 }}
      info={{ ...art, icon: "frame" }}
    />,
  );
  expect(
    screen
      .getByRole("button", { name: "模板：美术卡 · v2" })
      .querySelector('[data-template-glyph="frame"]'),
  ).toBeTruthy();
});

test("hover, focus and tap expose the name without duplicate screen-reader descriptions or opening the card", () => {
  const onOpenCard = vi.fn();
  const view = render(
    <BoardCard
      card={{
        ...example,
        template_version: 1,
        template_info: { ...dev, version: 1 },
      }}
      display={DEFAULT_CARD_DISPLAY}
      projectId="p-1"
      onOpenCard={onOpenCard}
    />,
  );
  const button = screen.getByRole("button", { name: "模板：开发卡 · v1" });
  expect(button.closest("a")).toBeNull();
  fireEvent.pointerEnter(button, { pointerType: "mouse" });
  expect(
    document.querySelector('.template-marker-tip.ui-tip[aria-hidden="true"]')
      ?.textContent,
  ).toBe(button.getAttribute("aria-label"));
  expect(button.hasAttribute("aria-describedby")).toBe(false);
  expect(button.hasAttribute("aria-expanded")).toBe(false);
  fireEvent.pointerLeave(button);
  expect(document.querySelector(".template-marker-tip")).toBeNull();
  act(() => button.focus());
  expect(button.getAttribute("data-state")).toBe("open");
  fireEvent.keyDown(button, { key: "Escape" });
  expect(document.activeElement).toBe(button);
  expect(button.getAttribute("data-state")).toBe("closed");
  fireEvent.click(button);
  expect(onOpenCard).not.toHaveBeenCalled();
  fireEvent.pointerDown(document.body);
  expect(button.getAttribute("data-state")).toBe("closed");
  fireEvent.click(button);
  fireEvent.scroll(window);
  expect(button.getAttribute("data-state")).toBe("closed");
  fireEvent.click(button);
  fireEvent.blur(button);
  expect(button.getAttribute("data-state")).toBe("closed");
  fireEvent.click(button);
  view.rerender(
    <BoardCard
      card={{
        ...example,
        template: "unknown",
        template_version: 8,
        template_info: null,
      }}
      display={DEFAULT_CARD_DISPLAY}
      projectId="p-1"
      onOpenCard={onOpenCard}
    />,
  );
  expect(document.querySelector(".template-marker-tip")).toBeNull();
  fireEvent.click(screen.getByRole("link", { name: /准备发布/ }));
  expect(onOpenCard).toHaveBeenCalledOnce();
});

test.each([false, true])(
  "list marker has a single focus stop in visual order (narrow=%s), without detail fetches",
  async (narrow) => {
    vi.stubGlobal("matchMedia", () => ({
      matches: narrow,
      addEventListener() {},
      removeEventListener() {},
    }));
    const detailRead = vi.fn(async () => cardDetail());
    window.location.hash = "#/p/p-1/cards?view=list";
    const { container } = render(
      <CardListPage
        projectId="p-1"
        client={fakeClient({
          cards: async () => ({
            cards: [
              {
                ...example,
                template_version: 1,
                template_info: { ...dev, version: 1 },
              },
            ],
            counts: { total: 1, needs_me: 0, agent: 0 },
          }),
          card: detailRead,
        })}
      />,
    );
    const marker = await screen.findByRole("button", {
      name: "模板：开发卡 · v1",
    });
    expect(container.querySelectorAll(".template-marker")).toHaveLength(1);
    expect(
      marker
        .closest("td")
        ?.classList.contains(
          narrow ? "card-table-number" : "card-table-template",
        ),
    ).toBe(true);
    fireEvent.click(marker);
    expect(detailRead).not.toHaveBeenCalled();
  },
);

test("detail replaces the static text with a marker while preserving human completion", async () => {
  const definition = {
    ...dev,
    id: "general",
    version: 1,
    title: "通用任务",
    description: "",
    status: "active" as const,
    requires_repo: false,
    merge: "none" as const,
    require_acceptance_criteria: false,
    primary_work_item_key: null,
    work_items: [],
    completion: { mode: "human_mark_done" as const },
  };
  const detail = cardDetail({
    card: { ...card, template: "general", template_version: 1 },
    template: definition,
    mark_done: { allowed: true, reason: null },
  });
  render(
    <CardDetailPage
      projectId="p-1"
      cardId="C-1"
      client={fakeClient({ card: async () => detail })}
    />,
  );
  expect(
    await screen.findByRole("button", { name: "模板：通用任务 · v1" }),
  ).toBeTruthy();
  expect(screen.queryByText("模板：通用任务 · v1")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "标记完成" }));
  expect(screen.getByRole("textbox", { name: "完成结果" })).toBeTruthy();
});
