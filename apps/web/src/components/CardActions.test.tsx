// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ApiError, type CardiganClient, HttpCardiganClient } from "../api.js";
import { cardDetail, fakeClient } from "../testing/fixtures.js";
import { selectMenu } from "../testing/menu.js";
import { writeFailures } from "../testing/write-errors.js";
import { CardDetailPage } from "../views/CardDetailPage.js";
import { CardActions } from "./CardActions.js";
import { Drawer } from "./Drawer.js";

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
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

test.each(
  writeFailures.flatMap((failure) =>
    ["edit", "cancel", "supersede"].map((mode) => ({ ...failure, mode })),
  ),
)(
  "$mode shows the right write failure for $label",
  async ({ mode, error, uncertain, reason }) => {
    const card = cardDetail().card;
    const fail = async () => {
      throw error;
    };
    render(
      <CardActions
        card={mode === "supersede" ? { ...card, status: "done" } : card}
        client={fakeClient({
          updateCard: fail,
          cancelCard: fail,
          supersedeCard: fail,
        })}
        projectId="p-1"
        onSaved={() => {}}
      />,
    );
    if (mode === "edit") {
      fireEvent.click(screen.getByRole("button", { name: "编辑" }));
      fireEvent.change(screen.getByLabelText("标题"), {
        target: { value: "新标题" },
      });
    } else
      await selectMenu(
        /^更多卡片操作$/,
        mode === "cancel" ? "取消卡片…" : "标记被取代…",
      );
    if (mode === "supersede")
      fireEvent.change(screen.getByLabelText("被哪张卡取代"), {
        target: { value: "C-2" },
      });
    fireEvent.click(
      screen.getByRole("button", {
        name:
          mode === "edit"
            ? "保存修改"
            : mode === "cancel"
              ? "取消卡片 C-1"
              : "标记被取代",
      }),
    );
    const alert = await screen.findByRole("alert");
    expect(alert.textContent?.includes("可能已经成功")).toBe(uncertain);
    expect(alert.textContent).toContain(
      mode === "cancel" &&
        error instanceof ApiError &&
        error.code === "illegal_transition"
        ? "已完成卡片不能取消"
        : reason,
    );
  },
);

test.each([false, true])(
  "K2 edits all fields and criteria in shared detail (drawer=%s)",
  async (inDrawer) => {
    let detail = cardDetail();
    const updateCard = vi
      .fn<CardiganClient["updateCard"]>()
      .mockImplementation(async (_p, _c, input) => {
        detail = { ...detail, card: { ...detail.card, ...input } };
      });
    const read = vi.fn(async () => detail);
    const client = fakeClient({ card: read, updateCard });
    const page = (revision = 0) => (
      <CardDetailPage
        client={client}
        projectId="p-1"
        cardId="C-1"
        inDrawer={inDrawer}
        revision={revision}
      />
    );
    const display = (revision = 0) =>
      inDrawer ? (
        <Drawer open onOpenChange={() => {}} title="C-1 准备发布">
          {page(revision)}
        </Drawer>
      ) : (
        page(revision)
      );
    const view = render(display());
    fireEvent.click(await screen.findByRole("button", { name: "编辑" }));
    fireEvent.change(screen.getByLabelText("标题"), {
      target: { value: "修改后的标题" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: "目标" }), {
      target: { value: "新的目标" },
    });
    fireEvent.change(screen.getByLabelText("验收标准 1"), {
      target: { value: "修改标准" },
    });
    fireEvent.click(screen.getByRole("button", { name: "删除验收标准 2" }));
    expect(
      (
        screen.getByRole("button", {
          name: "删除验收标准 1",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "添加验收标准" }));
    expect(
      (screen.getByRole("button", { name: "保存修改" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    fireEvent.change(screen.getByLabelText("验收标准 2"), {
      target: { value: "新增标准" },
    });
    fireEvent.click(screen.getByRole("button", { name: "优先级：低" }));
    fireEvent.click(screen.getByRole("option", { name: "紧急" }));
    view.rerender(display(1));
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    expect((screen.getByLabelText("标题") as HTMLInputElement).value).toBe(
      "修改后的标题",
    );
    fireEvent.click(screen.getByRole("button", { name: "保存修改" }));
    await screen.findByText("卡片已更新。");
    expect(updateCard).toHaveBeenCalledWith(
      "p-1",
      "C-1",
      {
        title: "修改后的标题",
        goal: "新的目标",
        acceptance_criteria: ["修改标准", "新增标准"],
        priority: 4,
      },
      expect.any(String),
    );
    const goal = screen.getByRole("region", { name: "目标" });
    expect(goal.textContent).toContain("新的目标");
    const criteria = screen.getByRole("region", { name: "验收标准" });
    expect(criteria.textContent).toContain("新增标准");
    expect(criteria.textContent).not.toContain("文档更新");
    const nav = screen.getByRole("tablist", { name: "卡片区块导航" });
    expect(nav.querySelector(".card-nav-identity")).toBeNull();
    expect(within(nav).queryByRole("button", { name: "写评论" })).toBeNull();
  },
);

test("C-858 a title-only edit enables saving and sends only the title", async () => {
  const card = cardDetail().card;
  const updateCard = vi.fn<CardiganClient["updateCard"]>(async () => {});
  render(
    <CardActions
      card={card}
      client={fakeClient({ updateCard })}
      projectId="p-1"
      onSaved={() => {}}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "编辑" }));
  const save = screen.getByRole("button", {
    name: "保存修改",
  }) as HTMLButtonElement;
  expect(save.disabled).toBe(true);
  fireEvent.change(screen.getByLabelText("标题"), {
    target: { value: "只改标题" },
  });
  expect(save.disabled).toBe(false);
  fireEvent.click(save);
  await screen.findByText("卡片已更新。");
  expect(updateCard).toHaveBeenCalledWith(
    "p-1",
    card.id,
    { title: "只改标题" },
    expect.any(String),
  );
});

test("C-858 a story card without criteria saves a title change", async () => {
  const card = {
    ...cardDetail().card,
    template_id: "story",
    acceptance_criteria: [],
    story: {},
  };
  const updateCard = vi.fn<CardiganClient["updateCard"]>(async () => {});
  render(
    <CardActions
      card={card}
      client={fakeClient({ updateCard })}
      projectId="p-1"
      onSaved={() => {}}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "编辑" }));
  fireEvent.change(screen.getByLabelText("标题"), {
    target: { value: "需求卡新标题" },
  });
  const save = screen.getByRole("button", {
    name: "保存修改",
  }) as HTMLButtonElement;
  expect(save.disabled).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "添加验收标准" }));
  fireEvent.click(screen.getByRole("button", { name: "删除验收标准 1" }));
  expect(save.disabled).toBe(false);
  fireEvent.click(save);
  await screen.findByText("卡片已更新。");
  expect(updateCard).toHaveBeenCalledWith(
    "p-1",
    card.id,
    { title: "需求卡新标题" },
    expect.any(String),
  );
});

test("C-858 a normal card with every criterion emptied cannot be saved and says why", async () => {
  const card = { ...cardDetail().card, acceptance_criteria: ["唯一标准"] };
  const updateCard = vi.fn<CardiganClient["updateCard"]>(async () => {});
  render(
    <CardActions
      card={card}
      client={fakeClient({ updateCard })}
      projectId="p-1"
      onSaved={() => {}}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "编辑" }));
  fireEvent.change(screen.getByLabelText("标题"), {
    target: { value: "新标题" },
  });
  fireEvent.change(screen.getByLabelText("验收标准 1"), {
    target: { value: " " },
  });
  expect(
    (
      screen.getByRole("button", {
        name: "删除验收标准 1",
      }) as HTMLButtonElement
    ).disabled,
  ).toBe(true);
  const save = screen.getByRole("button", {
    name: "保存修改",
  }) as HTMLButtonElement;
  expect(save.disabled).toBe(true);
  expect(
    screen
      .getByRole("group", { name: "验收标准" })
      .getAttribute("aria-describedby"),
  ).toBe(screen.getByText("至少需要一条验收标准").id);
  fireEvent.submit(save.form as HTMLFormElement);
  expect(updateCard).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText("验收标准 1"), {
    target: { value: "唯一标准" },
  });
  expect(screen.queryByText("至少需要一条验收标准")).toBeNull();
  expect(save.disabled).toBe(false);
});

test("K2 cancellation requires a second action, can be dismissed, and sends the reason", async () => {
  let detail = cardDetail();
  let finish: () => void = () => {};
  const cancelCard = vi.fn<CardiganClient["cancelCard"]>().mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = () => {
          detail = { ...detail, card: { ...detail.card, status: "cancelled" } };
          resolve();
        };
      }),
  );
  render(
    <CardDetailPage
      client={fakeClient({ card: async () => detail, cancelCard })}
      projectId="p-1"
      cardId="C-1"
    />,
  );
  await screen.findByRole("button", { name: "更多卡片操作" });
  await selectMenu(/^更多卡片操作$/, "取消卡片…");
  expect(cancelCard).not.toHaveBeenCalled();
  await waitFor(() =>
    expect(document.activeElement).toBe(
      screen.getByLabelText("取消原因（可选）"),
    ),
  );
  fireEvent.click(screen.getByRole("button", { name: "返回" }));
  await waitFor(() =>
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "更多卡片操作" }),
    ),
  );
  expect(cancelCard).not.toHaveBeenCalled();
  await screen.findByRole("button", { name: "更多卡片操作" });
  await selectMenu(/^更多卡片操作$/, "取消卡片…");
  fireEvent.change(screen.getByLabelText("取消原因（可选）"), {
    target: { value: "范围已调整" },
  });
  const form = screen.getByRole("form", { name: "取消卡片" });
  fireEvent.submit(form);
  fireEvent.submit(form);
  expect(cancelCard).toHaveBeenCalledTimes(1);
  expect(cancelCard).toHaveBeenCalledWith(
    "p-1",
    "C-1",
    "范围已调整",
    expect.any(String),
  );
  finish();
  await screen.findByText("卡片已取消。");
  await waitFor(() =>
    expect(screen.queryByRole("button", { name: "取消卡片" })).toBeNull(),
  );
});

test.each(
  [false, true].flatMap((inDrawer) =>
    ["hold", "completion", "both"].map((openForm) => ({ inDrawer, openForm })),
  ),
)(
  "cancel focus is scoped even with other mounted forms ($openForm, drawer=$inDrawer)",
  async ({ inDrawer, openForm }) => {
    const cancelCard = vi.fn();
    const page = (
      <CardActions
        card={cardDetail().card}
        client={fakeClient({ cancelCard })}
        projectId="p-1"
        onSaved={() => {}}
        primaryActions={
          <>
            {openForm !== "completion" && (
              <form>
                <label>
                  暂停原因
                  <textarea defaultValue="保留暂停草稿" />
                </label>
              </form>
            )}
            {openForm !== "hold" && (
              <form>
                <label>
                  完成结果
                  <textarea defaultValue="保留完成草稿" />
                </label>
              </form>
            )}
          </>
        }
      />
    );
    render(
      inDrawer ? (
        <Drawer open onOpenChange={() => {}} title="C-1 准备发布">
          {page}
        </Drawer>
      ) : (
        page
      ),
    );
    const drafts = [
      ...document.querySelectorAll<HTMLTextAreaElement>("textarea"),
    ];
    const values = drafts.map((field) => field.value);
    await selectMenu(/^更多卡片操作$/, "取消卡片…");
    const reason =
      screen.getByLabelText<HTMLTextAreaElement>("取消原因（可选）");
    await waitFor(() => expect(document.activeElement).toBe(reason));
    fireEvent.change(document.activeElement as HTMLTextAreaElement, {
      target: { value: "仅写入取消原因" },
    });
    expect(reason.value).toBe("仅写入取消原因");
    expect(drafts.map((field) => field.value)).toEqual(values);
    fireEvent.keyDown(reason, { key: "Escape" });
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole("button", { name: "更多卡片操作" }),
      ),
    );
    expect(drafts.map((field) => field.value)).toEqual(values);
    if (inDrawer) expect(screen.getByRole("dialog")).toBeTruthy();
    expect(cancelCard).not.toHaveBeenCalled();
  },
);

test.each([false, true])(
  "primary completion form stays below the toolbar and excludes other actions (drawer=%s)",
  async (inDrawer) => {
    const detail = cardDetail({
      template: {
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
      },
      mark_done: { allowed: true, reason: null },
    });
    const cancelCard = vi.fn(),
      updateCard = vi.fn(),
      markCardDone = vi.fn();
    const page = (
      <CardDetailPage
        client={fakeClient({
          card: async () => detail,
          cancelCard,
          updateCard,
          markCardDone,
        })}
        projectId="p-1"
        cardId="C-1"
        inDrawer={inDrawer}
      />
    );
    const changeDrawer = vi.fn();
    render(
      inDrawer ? (
        <Drawer open onOpenChange={changeDrawer} title="C-1 准备发布">
          {page}
        </Drawer>
      ) : (
        page
      ),
    );
    const name = "标记完成";
    const trigger = await screen.findByRole("button", { name, exact: true });
    fireEvent.click(trigger);
    const field = screen.getByLabelText("完成结果");
    await waitFor(() => expect(document.activeElement).toBe(field));
    // C-696: marking done is a dialog with its own fixed button row.
    expect(field.closest(".card-action-buttons")).toBeNull();
    expect(field.closest("[role=dialog]")).toBeTruthy();
    for (const label of ["编辑", "更多卡片操作"])
      expect(
        // Behind the modal dialog the page is hidden from the a11y tree.
        screen.getByRole<HTMLButtonElement>("button", {
          name: label,
          exact: true,
          hidden: true,
        }).disabled,
      ).toBe(true);
    // C-700: pausing moved into the ⋯ menu; no inline pause button remains.
    expect(screen.queryByRole("button", { name: "暂停卡片" })).toBeNull();
    expect(document.querySelectorAll(".card-header form")).toHaveLength(0);
    fireEvent.keyDown(field, { key: "Escape" });
    await waitFor(() =>
      expect(document.querySelector("form[aria-label='标记完成']")).toBeNull(),
    );
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name, exact: true }),
    );
    if (inDrawer) expect(screen.getByRole("dialog")).toBeTruthy();
    await selectMenu(/^更多卡片操作$/, "取消卡片…");
    const reason = screen.getByLabelText("取消原因（可选）");
    await waitFor(() => expect(document.activeElement).toBe(reason));
    fireEvent.keyDown(reason, { key: "Escape" });
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole("button", { name: "更多卡片操作" }),
      ),
    );
    if (inDrawer) expect(screen.getByRole("dialog")).toBeTruthy();
    expect(cancelCard).not.toHaveBeenCalled();
    expect(updateCard).not.toHaveBeenCalled();
    expect(markCardDone).not.toHaveBeenCalled();
    expect(changeDrawer).not.toHaveBeenCalled();
  },
);

test("C-700: the ⋯ menu lists pause first and separates cancel as the last, destructive item", async () => {
  const user = { key: "ArrowDown" };
  render(
    <CardActions
      card={cardDetail().card}
      client={fakeClient()}
      projectId="p-1"
      onSaved={() => {}}
    />,
  );
  const trigger = screen.getByRole("button", { name: "更多卡片操作" });
  expect(trigger.textContent).toBe("");
  fireEvent.keyDown(trigger, user);
  const menu = await screen.findByRole("menu", { name: "更多卡片操作" });
  const items = [
    ...menu.querySelectorAll('[role="menuitem"], [role="separator"]'),
  ];
  expect(
    items.map((item) =>
      item.getAttribute("role") === "separator" ? "—" : item.textContent,
    ),
  ).toEqual([
    "暂停卡片…",
    "复制链接",
    "新建卡片",
    "标为敏感",
    "—",
    "取消卡片…",
  ]);
  expect(items.at(-1)?.querySelector(".danger")).toBeTruthy();
  fireEvent.keyDown(menu, { key: "Escape" });
  await waitFor(() => expect(document.activeElement).toBe(trigger));
});

test.each(["done", "cancelled"] as const)(
  "C-700: a %s card's menu has no pause or cancel, and supersedes without a separator",
  async (status) => {
    render(
      <CardActions
        card={{ ...cardDetail().card, status }}
        client={fakeClient()}
        projectId="p-1"
        onSaved={() => {}}
      />,
    );
    fireEvent.keyDown(screen.getByRole("button", { name: "更多卡片操作" }), {
      key: "ArrowDown",
    });
    const menu = await screen.findByRole("menu");
    expect(
      [...menu.querySelectorAll('[role="menuitem"]')].map((i) => i.textContent),
    ).toEqual(["复制链接", "新建卡片", "标为敏感", "标记被取代…"]);
    expect(menu.querySelector('[role="separator"]')).toBeNull();
  },
);

test("C-700: pausing confirms in a dialog, writes once, and Esc writes nothing", async () => {
  const card = cardDetail().card;
  let fail = true;
  const updateCard = vi
    .fn<CardiganClient["updateCard"]>()
    .mockImplementation(async () => {
      if (fail) {
        fail = false;
        throw new TypeError("Lost response");
      }
    });
  const onSaved = vi.fn();
  render(
    <CardActions
      card={card}
      client={fakeClient({ updateCard })}
      projectId="p-1"
      onSaved={onSaved}
    />,
  );
  const trigger = screen.getByRole("button", { name: "更多卡片操作" });
  await selectMenu(/^更多卡片操作$/, "暂停卡片…");
  let dialog = within(
    await screen.findByRole("dialog", { name: "暂停卡片 C-1" }),
  );
  const reason = dialog.getByLabelText("暂停原因");
  await waitFor(() => expect(document.activeElement).toBe(reason));
  fireEvent.change(reason, { target: { value: "等上游" } });
  fireEvent.keyDown(reason, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await waitFor(() => expect(document.activeElement).toBe(trigger));
  expect(updateCard).not.toHaveBeenCalled();

  await selectMenu(/^更多卡片操作$/, "暂停卡片…");
  dialog = within(await screen.findByRole("dialog", { name: "暂停卡片 C-1" }));
  // The draft is not kept after dismissing.
  expect((dialog.getByLabelText("暂停原因") as HTMLTextAreaElement).value).toBe(
    "",
  );
  const confirm = dialog.getByRole<HTMLButtonElement>("button", {
    name: "暂停卡片",
  });
  expect(confirm.disabled).toBe(true);
  fireEvent.change(dialog.getByLabelText("暂停原因"), {
    target: { value: " 等上游 " },
  });
  expect(confirm.disabled).toBe(true);
  fireEvent.change(dialog.getByLabelText("恢复条件"), {
    target: { value: "C-9 合并" },
  });
  expect(confirm.className).toContain("ui-button-emphasis");
  fireEvent.click(confirm);
  // The failure stays inside the dialog, which remains open.
  const alert = await dialog.findByRole("alert");
  expect(alert.textContent).toContain("重试不会重复提交");
  expect(onSaved).not.toHaveBeenCalled();
  fireEvent.click(confirm);
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(updateCard).toHaveBeenCalledTimes(2);
  expect(updateCard.mock.calls[0]).toEqual(updateCard.mock.calls[1]);
  expect(updateCard).toHaveBeenCalledWith(
    "p-1",
    "C-1",
    { hold: { reason: "等上游", resume_condition: "C-9 合并" } },
    expect.any(String),
  );
  expect(await screen.findByText("卡片已暂停。")).toBeTruthy();
  expect(onSaved).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(document.activeElement).toBe(trigger));
});

test("C-700: a paused card edits its pause from the menu with the saved values", async () => {
  const updateCard = vi.fn<CardiganClient["updateCard"]>().mockResolvedValue();
  render(
    <CardActions
      card={{
        ...cardDetail().card,
        hold: { reason: "等上游", resume_condition: "C-9 合并" },
      }}
      client={fakeClient({ updateCard })}
      projectId="p-1"
      onSaved={() => {}}
    />,
  );
  await selectMenu(/^更多卡片操作$/, "修改暂停信息…");
  const dialog = within(
    await screen.findByRole("dialog", { name: "修改暂停信息 C-1" }),
  );
  expect((dialog.getByLabelText("恢复条件") as HTMLTextAreaElement).value).toBe(
    "C-9 合并",
  );
  fireEvent.change(dialog.getByLabelText("恢复条件"), {
    target: { value: "C-10 合并" },
  });
  fireEvent.click(dialog.getByRole("button", { name: "保存暂停信息" }));
  await waitFor(() =>
    expect(updateCard).toHaveBeenCalledWith(
      "p-1",
      "C-1",
      { hold: { reason: "等上游", resume_condition: "C-10 合并" } },
      expect.any(String),
    ),
  );
});

test("C-700: the cancel dialog confirms with a destructive button naming the card", async () => {
  render(
    <CardActions
      card={cardDetail().card}
      client={fakeClient()}
      projectId="p-1"
      onSaved={() => {}}
    />,
  );
  await selectMenu(/^更多卡片操作$/, "取消卡片…");
  const dialog = within(
    await screen.findByRole("dialog", { name: "取消卡片 C-1" }),
  );
  const buttons = dialog.getAllByRole("button");
  expect(buttons.map((b) => b.textContent)).toEqual(["返回", "取消卡片 C-1"]);
  expect(buttons[1]?.className).toContain("ui-button-destructive");
});

test("K2 a stale cancellation displays a Chinese reason and the new-card instruction", async () => {
  render(
    <CardDetailPage
      client={fakeClient({
        cancelCard: async () => {
          throw new ApiError(
            409,
            "illegal_transition",
            "Cannot transition card from done via cancel",
          );
        },
      })}
      projectId="p-1"
      cardId="C-1"
    />,
  );
  await screen.findByRole("button", { name: "更多卡片操作" });
  await selectMenu(/^更多卡片操作$/, "取消卡片…");
  fireEvent.click(screen.getByRole("button", { name: "取消卡片 C-1" }));
  expect((await screen.findByRole("alert")).textContent).toContain(
    "已完成卡片不能取消；请建新卡，再把旧卡标记为被取代。",
  );
});

test.each(["done", "cancelled"] as const)(
  "K2 closed card %s offers superseding, never cancellation",
  async (status) => {
    let detail = cardDetail();
    detail = { ...detail, card: { ...detail.card, status } };
    const supersedeCard = vi
      .fn<CardiganClient["supersedeCard"]>()
      .mockImplementation(async (_p, _c, target) => {
        detail = {
          ...detail,
          card: {
            ...detail.card,
            superseded_by: target,
            resolution: "superseded",
          },
        };
      });
    render(
      <CardDetailPage
        client={fakeClient({ card: async () => detail, supersedeCard })}
        projectId="p-1"
        cardId="C-1"
      />,
    );
    await screen.findByRole("button", { name: "更多卡片操作" });
    await selectMenu(/^更多卡片操作$/, "标记被取代…");
    expect(screen.queryByRole("button", { name: "取消卡片" })).toBeNull();
    const input = screen.getByLabelText("被哪张卡取代");
    for (const value of ["C-1", "other/C-2", "bad"]) {
      fireEvent.change(input, { target: { value } });
      expect(
        (
          screen.getByRole("button", {
            name: "标记被取代",
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(true);
    }
    fireEvent.change(input, { target: { value: "C-2" } });
    fireEvent.click(screen.getByRole("button", { name: "标记被取代" }));
    await screen.findByText("卡片已更新。");
    expect(supersedeCard).toHaveBeenCalledWith(
      "p-1",
      "C-1",
      "C-2",
      expect.any(String),
    );
    expect(
      (await screen.findByRole("link", { name: "已被 C-2 取代" })).getAttribute(
        "href",
      ),
    ).toBe("#/p/p-1/cards/C-2");
  },
);

test.each([
  { entry: "编辑", submit: "保存修改", operation: "update" },
  { entry: "取消卡片…", submit: "取消卡片 C-1", operation: "cancel" },
  { entry: "标记被取代…", submit: "标记被取代", operation: "supersede" },
])(
  "K2 $operation retries the exact HTTP request and keeps its idempotency key",
  async ({ entry, submit, operation }) => {
    const detail = cardDetail();
    const data =
      operation === "supersede"
        ? { ...detail, card: { ...detail.card, status: "done" } }
        : detail;
    let failed = false;
    const fetcher = vi
      .fn<typeof fetch>()
      .mockImplementation(async (_url, init) => {
        if (init?.method === "GET") return new Response(JSON.stringify(data));
        if (!failed) {
          failed = true;
          throw new TypeError("Lost response");
        }
        return new Response("{}");
      });
    render(
      <CardDetailPage
        client={
          // Automatic retries off: this exercises the person's manual retry.
          new HttpCardiganClient(fetcher, undefined, { delaysMs: [] })
        }
        projectId="p/a"
        cardId="C-1"
      />,
    );
    if (entry === "编辑") {
      fireEvent.click(await screen.findByRole("button", { name: entry }));
      fireEvent.change(screen.getByLabelText("标题"), {
        target: { value: "新标题" },
      });
    } else {
      await screen.findByRole("button", { name: "更多卡片操作" });
      await selectMenu(/^更多卡片操作$/, entry);
    }
    if (operation === "supersede")
      fireEvent.change(screen.getByLabelText("被哪张卡取代"), {
        target: { value: "C-2" },
      });
    fireEvent.click(screen.getByRole("button", { name: submit }));
    expect((await screen.findByRole("alert")).textContent).toContain(
      "重试不会重复提交",
    );
    fireEvent.click(screen.getByRole("button", { name: submit }));
    await screen.findByText(
      operation === "cancel" ? "卡片已取消。" : "卡片已更新。",
    );
    const writes = fetcher.mock.calls.filter(
      ([, init]) => init?.method === "POST",
    );
    expect(writes).toHaveLength(2);
    expect(writes[0]).toEqual(writes[1]);
    expect(writes[0]?.[0]).toBe(`/api/projects/p%2Fa/cards/C-1/${operation}`);
    const init = writes[0]?.[1];
    expect(init?.credentials).toBe("same-origin");
    const key = new Headers(init?.headers).get("Idempotency-Key");
    expect(key).toMatch(/^[0-9a-f-]{36}$/u);
    if (operation === "update") {
      fireEvent.click(screen.getByRole("button", { name: "编辑" }));
      fireEvent.change(screen.getByLabelText("标题"), {
        target: { value: "再改标题" },
      });
      fireEvent.click(screen.getByRole("button", { name: "保存修改" }));
      await screen.findByText("卡片已更新。");
      expect(
        new Headers(
          fetcher.mock.calls.filter(([, i]) => i?.method === "POST").at(-1)?.[1]
            ?.headers,
        ).get("Idempotency-Key"),
      ).not.toBe(key);
    }
  },
);

test("the human marks and unmarks a card sensitive from the card detail", async () => {
  const setCardSensitive = vi
    .fn()
    .mockResolvedValue({ changed: true, auto_merge_due_at: null });
  const onSaved = vi.fn();
  const card = cardDetail().card;
  const { rerender } = render(
    <CardActions
      card={card}
      client={fakeClient({ setCardSensitive })}
      projectId="p-1"
      onSaved={onSaved}
    />,
  );
  await screen.findByRole("button", { name: "更多卡片操作" });
  await selectMenu(/^更多卡片操作$/, "标为敏感");
  await waitFor(() =>
    expect(setCardSensitive).toHaveBeenCalledWith(
      "p-1",
      card.id,
      true,
      expect.any(String),
    ),
  );
  expect(await screen.findByRole("status")).toHaveProperty(
    "textContent",
    "已标为敏感：合并确认将由你亲自处理。",
  );
  expect(onSaved).toHaveBeenCalled();
  rerender(
    <CardActions
      card={{ ...card, sensitive: true }}
      client={fakeClient({ setCardSensitive })}
      projectId="p-1"
      onSaved={onSaved}
    />,
  );
  expect(screen.getByText("敏感卡片：合并确认由你亲自处理。")).toBeTruthy();
  await screen.findByRole("button", { name: "更多卡片操作" });
  await selectMenu(/^更多卡片操作$/, "取消敏感标记");
  await waitFor(() =>
    expect(setCardSensitive).toHaveBeenLastCalledWith(
      "p-1",
      card.id,
      false,
      expect.any(String),
    ),
  );
  // C-69: auto-merge is off in the fixture, so no timeout sentence.
  await waitFor(() =>
    expect(screen.getByRole("status").textContent).toBe("已取消敏感标记。"),
  );
});

test("C-69: unmarking says when the timeout will auto-merge, only if it is on", async () => {
  const card = { ...cardDetail().card, sensitive: true };
  const base = fakeClient();
  for (const [preferences, expected] of [
    [
      async () => ({
        ...(await base.preferences("p-1")),
        auto_merge_after_minutes: 15,
      }),
      "已取消敏感标记。如有等你处理的合并确认，从现在起重新计时，15 分钟内无人处理将按项目设置自动合并。",
    ],
    [
      async () => {
        throw new Error("offline");
      },
      "已取消敏感标记。",
    ],
  ] as const) {
    const { unmount } = render(
      <CardActions
        card={card}
        client={fakeClient({
          setCardSensitive: vi
            .fn()
            .mockResolvedValue({ changed: true, auto_merge_due_at: null }),
          preferences,
        })}
        projectId="p-1"
        onSaved={() => {}}
      />,
    );
    await screen.findByRole("button", { name: "更多卡片操作" });
    await selectMenu(/^更多卡片操作$/, "取消敏感标记");
    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toBe(expected),
    );
    unmount();
  }
});

test("the sensitive toggle posts to the human-only card route", async () => {
  const fetchImpl = vi.fn(
    async () => new Response("{}", { status: 200 }),
  ) as unknown as typeof fetch;
  await new HttpCardiganClient(fetchImpl).setCardSensitive(
    "p-1",
    "C-1",
    true,
    "k-1",
  );
  const [url, init] = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock
    .calls[0] as [string, RequestInit];
  expect(url).toBe("/api/projects/p-1/cards/C-1/sensitive");
  expect(init.method).toBe("POST");
  expect(JSON.parse(String(init.body))).toEqual({ sensitive: true });
});

test("C-72: a repeated unmark does not promise a restarted timeout", async () => {
  const card = { ...cardDetail().card, sensitive: true };
  const base = fakeClient();
  const due = "2030-01-01T00:15:00.000Z";
  const time = new Date(due).toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  for (const [auto_merge_due_at, expected] of [
    [
      due,
      `该卡本来就没有敏感标记，这次没有改动，合并确认的超时计时也没有重新开始。当前合并确认将于 ${time} 按项目设置自动合并。`,
    ],
    [
      null,
      "该卡本来就没有敏感标记，这次没有改动，合并确认的超时计时也没有重新开始。",
    ],
  ] as const) {
    const { unmount } = render(
      <CardActions
        card={card}
        client={fakeClient({
          setCardSensitive: vi
            .fn()
            .mockResolvedValue({ changed: false, auto_merge_due_at }),
          preferences: async () => ({
            ...(await base.preferences("p-1")),
            auto_merge_after_minutes: 15,
          }),
        })}
        projectId="p-1"
        onSaved={() => {}}
      />,
    );
    await screen.findByRole("button", { name: "更多卡片操作" });
    await selectMenu(/^更多卡片操作$/, "取消敏感标记");
    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toBe(expected),
    );
    expect(screen.getByRole("status").textContent).not.toContain("重新计时，");
    unmount();
  }
});

test("C-72: the client reads whether the flag changed", async () => {
  const reply = (body: unknown) =>
    vi.fn(
      async () => new Response(JSON.stringify(body), { status: 200 }),
    ) as unknown as typeof fetch;
  expect(
    await new HttpCardiganClient(
      reply({ card: {}, changed: false, auto_merge_due_at: "x" }),
    ).setCardSensitive("p-1", "C-1", false, "k-1"),
  ).toEqual({ changed: false, auto_merge_due_at: "x" });
  expect(
    await new HttpCardiganClient(reply({})).setCardSensitive(
      "p-1",
      "C-1",
      false,
      "k-2",
    ),
  ).toEqual({ changed: true, auto_merge_due_at: null });
});

test("story cancellation requires choosing what happens to the listed active children", async () => {
  const cancelCard = vi.fn<CardiganClient["cancelCard"]>().mockResolvedValue();
  const card = {
    ...cardDetail().card,
    story: {},
    story_progress: {
      total: 1,
      finished: 0,
      counts: {
        backlog: 0,
        todo: 1,
        in_progress: 0,
        review: 0,
        awaiting_merge: 0,
        done: 0,
        cancelled: 0,
      },
      children: [{ id: "C-2", title: "Child", status: "todo" as const }],
    },
  };
  render(
    <CardActions
      card={card}
      client={fakeClient({ cancelCard })}
      projectId="p-1"
      onSaved={() => {}}
    />,
  );
  await selectMenu(/^更多卡片操作$/, "取消卡片…");
  const submit = screen.getByRole("button", {
    name: "取消卡片 C-1",
  }) as HTMLButtonElement;
  expect(submit.disabled).toBe(true);
  expect(
    screen.getByRole("link", { name: /C-2.*Child/ }).getAttribute("href"),
  ).toBe("#/p/p-1/cards/C-2");
  fireEvent.click(screen.getByRole("radio", { name: "保留并脱离需求卡" }));
  fireEvent.click(submit);
  await waitFor(() =>
    expect(cancelCard).toHaveBeenCalledWith(
      "p-1",
      card.id,
      "",
      expect.any(String),
      { action: "detach", ids: ["C-2"] },
    ),
  );
});

test("a lost create response reuses its key after reopening the child form and releases it after success", async () => {
  const createCard = vi
    .fn<CardiganClient["createCard"]>()
    .mockRejectedValueOnce(new TypeError("lost response"))
    .mockResolvedValue({ id: "C-9" });
  const client = fakeClient({
    createCard,
    preferences: async () => ({
      auto_merge_after_minutes: null,
      merge_gate_enabled: false,
      human_card_templates: ["story", "dev"],
    }),
    templates: async () => ({
      templates: [
        {
          id: "dev",
          title: "开发卡",
          description: "",
          version: 2,
          builtin: true,
          status: "active",
          requires_repo: true,
          merge: "confirm",
          require_acceptance_criteria: true,
          primary_work_item_key: "development",
          work_items: [],
          completion: { mode: "review", reviewer: "system" },
        },
      ],
    }),
  });
  render(
    <CardActions
      card={{ ...cardDetail().card, story: {} }}
      client={client}
      projectId="p-1"
      onSaved={() => {}}
    />,
  );
  async function submit() {
    await selectMenu(/^更多卡片操作$/, "新建子卡");
    const dialog = within(
      await screen.findByRole("dialog", { name: "新建子卡" }),
    );
    expect(
      (dialog.getByLabelText("父需求卡（可选）") as HTMLInputElement).value,
    ).toBe("C-1");
    for (const [label, value] of [
      ["标题", "Part"],
      ["目标", "Outcome"],
      ["验收标准", "Reviewed"],
    ] as const)
      fireEvent.change(dialog.getByLabelText(label), { target: { value } });
    fireEvent.click(dialog.getByRole("button", { name: "创建" }));
  }
  await submit();
  await screen.findByRole("alert");
  // C-684: the typed content asks before it is discarded.
  fireEvent.click(screen.getByRole("button", { name: "取消" }));
  fireEvent.click(await screen.findByRole("button", { name: "放弃修改" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await submit();
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(createCard.mock.calls[1]).toEqual(createCard.mock.calls[0]);
  await submit();
  await waitFor(() => expect(createCard).toHaveBeenCalledTimes(3));
  expect(createCard.mock.calls[2]?.[2]).not.toBe(createCard.mock.calls[1]?.[2]);
  expect(createCard.mock.calls[2]?.[1]).toMatchObject({
    parent_card_id: "C-1",
    template_id: "dev",
  });
});
