// @vitest-environment jsdom
import type { CardDistillation } from "@cardigan/domain";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ApiError, type CardDetail, type CardiganClient } from "../api.js";
import { card, cardDetail, fakeClient } from "../testing/fixtures.js";
import { CardDetailPage } from "../views/CardDetailPage.js";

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

const at = "2026-01-01T00:00:00.000Z";
const distillation = (
  extra: Partial<CardDistillation> = {},
): CardDistillation =>
  ({
    number: 1,
    status: "requested",
    request: "提炼成全站的提交样式",
    requested_at: at,
    request_entry_id: "C-1#5",
    event_id: "0".repeat(26),
    updated_at: at,
    ...extra,
  }) as CardDistillation;

function detail(
  distillations?: CardDistillation[],
  status: CardDetail["card"]["status"] = "done",
): CardDetail {
  return cardDetail({
    card: {
      ...card,
      status,
      ...(distillations ? { distillations } : {}),
    },
  });
}

function page(data: CardDetail, overrides: Partial<CardiganClient> = {}) {
  let current = data;
  const requestDistillation = vi.fn<CardiganClient["requestDistillation"]>(
    async () => {
      current = detail([distillation()]);
    },
  );
  const client = fakeClient({
    card: async () => current,
    requestDistillation,
    ...overrides,
  });
  render(<CardDetailPage projectId="p-1" cardId="C-1" client={client} />);
  return { requestDistillation };
}

const status = () => screen.findByRole("region", { name: "卡片状态" });

test("提炼成规范 asks with one optional line; written on 提交, then the detail shows the progress", async () => {
  const { requestDistillation } = page(detail());
  const button = await within(await status()).findByRole("button", {
    name: "提炼成规范",
  });
  expect(screen.queryByRole("region", { name: "提炼成规范" })).toBeNull();
  fireEvent.click(button);
  const dialog = await screen.findByRole("dialog", { name: /提炼成规范/ });
  fireEvent.change(within(dialog).getByLabelText("要求（可选）"), {
    target: { value: "  提炼成全站的提交样式 " },
  });
  expect(requestDistillation).not.toHaveBeenCalled();
  fireEvent.click(within(dialog).getByRole("button", { name: "提交" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(requestDistillation).toHaveBeenCalledWith(
    "p-1",
    "C-1",
    "提炼成全站的提交样式",
    expect.any(String),
  );
  // The re-read shows the progress; the entry shows it and starts nothing.
  const progress = await screen.findByRole("region", { name: "提炼成规范" });
  expect(progress.textContent).toContain("#1");
  expect(progress.textContent).toContain("整理中");
  expect(progress.textContent).toContain("提炼成全站的提交样式");
  const entry = within(await status()).getByRole("button", {
    name: "查看提炼 #1 进度：整理中",
  });
  expect(entry.textContent).toBe("提炼整理中");
  // The notice stays after the entry turned into the progress.
  expect(screen.getByText("已发起提炼")).toBeTruthy();
  expect(
    within(await status()).queryByRole("button", { name: "提炼成规范" }),
  ).toBeNull();
});

test("closing the dialog drops the text; a failure stays next to the buttons and the retry reuses the key", async () => {
  const requestDistillation = vi
    .fn<CardiganClient["requestDistillation"]>()
    .mockRejectedValueOnce(
      new ApiError(409, "conflict", "这张卡已有进行中的提炼"),
    )
    .mockResolvedValue(undefined);
  page(detail(), { requestDistillation });
  const open = await within(await status()).findByRole("button", {
    name: "提炼成规范",
  });
  fireEvent.click(open);
  let dialog = await screen.findByRole("dialog");
  fireEvent.change(within(dialog).getByLabelText("要求（可选）"), {
    target: { value: "不保存的文字" },
  });
  fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await waitFor(() => expect(document.activeElement).toBe(open));
  fireEvent.click(open);
  dialog = await screen.findByRole("dialog");
  const field = within(dialog).getByLabelText("要求（可选）");
  expect((field as HTMLTextAreaElement).value).toBe("");
  fireEvent.change(field, { target: { value: "提炼成规则" } });
  fireEvent.click(within(dialog).getByRole("button", { name: "提交" }));
  expect(
    await within(dialog).findByText(/这张卡已有进行中的提炼/),
  ).toBeTruthy();
  expect(screen.getByRole("dialog")).toBe(dialog);
  fireEvent.click(within(dialog).getByRole("button", { name: "提交" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  const [first, second] = requestDistillation.mock.calls;
  expect(first?.[3]).toBeTruthy();
  expect(second?.[3]).toBe(first?.[3]);
});

test("a draft waiting for the owner leads to Needs You; effective ones link the memory entry and the document commit", async () => {
  page(
    detail([
      distillation({
        number: 1,
        status: "effective",
        effective: {
          memory: [{ key: "ui/submit", revision: 2, entry_id: "MEM-3" }],
          doc: {
            path: "docs/design/submit.md",
            change: "加提交样式",
            commit: "abcdef1234567890",
          },
          entry_id: "C-1#9",
          at,
        } as never,
      }),
      distillation({ number: 2, status: "awaiting_owner", request: "" }),
    ]),
  );
  const entry = await within(await status()).findByRole("link", {
    name: "提炼 #2 待你确认，到 Needs You 处理",
  });
  expect(entry.getAttribute("href")).toBe("#/p/p-1/needs-you");
  expect(entry.textContent).toBe("提炼待你确认");
  const progress = screen.getByRole("region", { name: "提炼成规范" });
  // Newest first.
  const facts = within(progress).getAllByRole("term");
  expect(facts.map((t) => t.textContent)).toEqual(["#2", "#1"]);
  expect(progress.textContent).toContain("待你确认");
  expect(progress.textContent).toContain("已生效");
  const memory = within(progress).getByRole("link", {
    name: "MEM-3 ui/submit r2",
  });
  expect(memory.getAttribute("href")).toBe("#/p/p-1/memory?entry=ui%2Fsubmit");
  expect(progress.textContent).toContain("docs/design/submit.md");
  expect(progress.textContent).toContain("abcdef123456");
  expect(progress.textContent).not.toContain("abcdef1234567890");
});

test("a design check in progress reveals the overview's progress; a cancelled card has no entry", async () => {
  page(detail([distillation({ status: "design_review" })]));
  const entry = await within(await status()).findByRole("button", {
    name: "查看提炼 #1 进度：设计核对中",
  });
  fireEvent.click(entry);
  await waitFor(() =>
    expect(document.activeElement).toBe(
      screen.getByRole("region", { name: "提炼成规范" }),
    ),
  );
  cleanup();
  page(detail(undefined, "cancelled"));
  await within(await status()).findByRole("button", { name: "编辑" });
  expect(screen.queryByRole("button", { name: /提炼/ })).toBeNull();
});
