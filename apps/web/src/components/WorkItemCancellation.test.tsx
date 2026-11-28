// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import {
  ApiError,
  type CardDetail,
  type TemplateView,
  type WorkItemView,
} from "../api.js";
import { cardDetail, fakeClient } from "../testing/fixtures.js";
import { CardWorkItems } from "./CardSidebar.js";

afterEach(cleanup);

const template = {
  id: "dev",
  title: "开发卡",
  version: 2,
  description: "",
  builtin: true,
  status: "active",
  requires_repo: true,
  merge: "confirm",
  require_acceptance_criteria: true,
  work_items: [],
  primary_work_item_key: "development",
  completion: { mode: "review", reviewer: "role:pm" },
} as TemplateView;

function detail(patch: Partial<CardDetail["card"]> = {}): CardDetail {
  const base = cardDetail();
  const [primary, verifier] = base.work_items as [WorkItemView, WorkItemView];
  const item = (
    id: string,
    title: string,
    kind: "produce" | "verify",
    status: string,
    extra: Partial<WorkItemView> = {},
  ): WorkItemView =>
    ({
      id,
      card_id: "C-1",
      title,
      kind,
      role_id: kind === "produce" ? "release_ops" : "tablet_tester",
      required: false,
      status,
      depends_on: [],
      completion_criteria: [],
      ...extra,
    }) as WorkItemView;
  return {
    ...base,
    card: { ...base.card, ...patch },
    template,
    work_items: [
      { ...primary, template_key: "development" },
      { ...verifier, template_key: "code_review" },
      item("W-7", "旧送签", "produce", "todo"),
      item("W-8", "旧平板冒烟", "verify", "ready"),
      item("W-9", "送签", "produce", "accepted"),
      item("W-10", "平板冒烟", "verify", "passed"),
      item("W-11", "已取消的产出", "produce", "cancelled"),
    ],
  };
}

function show(d: CardDetail, client = fakeClient(), changed = vi.fn()) {
  render(
    <CardWorkItems
      detail={d}
      projectId="p-1"
      cardId="C-1"
      client={client}
      changed={changed}
    />,
  );
  return changed;
}

const row = (id: string) =>
  document.getElementById(`work-item-${id}`) as HTMLElement;
const menu = (id: string) =>
  within(row(id)).queryByRole("button", { name: `${id} 工作项操作` });

async function openDialog(id: string) {
  const trigger = menu(id) as HTMLElement;
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
  fireEvent.click(await screen.findByRole("menuitem", { name: "取消工作项…" }));
  return screen.findByRole("form", { name: `取消工作项 ${id}` });
}

test("C-853: only items that can still be cancelled offer “取消工作项…”, while the card is open", () => {
  show(detail());
  expect(menu("W-7")).toBeTruthy();
  expect(menu("W-8")).toBeTruthy();
  // Template items, delivered producers, passed verifiers and cancelled items stay.
  for (const id of ["W-2", "W-9", "W-10", "W-11"]) expect(menu(id)).toBe(null);
  cleanup();
  for (const status of ["done", "cancelled"]) {
    show(detail({ status }));
    expect(menu("W-7")).toBe(null);
    cleanup();
  }
  // An awaiting-merge card still lets superseded items go.
  show(detail({ status: "awaiting_merge" }));
  expect(menu("W-7")).toBeTruthy();
});

test("C-853: the dialog writes only after confirmation with the chosen replacement", async () => {
  const cancelWorkItem = vi.fn(async () => {});
  const changed = show(detail(), fakeClient({ cancelWorkItem }));
  const form = await openDialog("W-7");
  const choices = within(form).getAllByRole("radio");
  expect(choices.map((c) => c.closest("label")?.textContent)).toEqual([
    "无",
    "W-1 写迁移脚本（coder）",
    "W-9 送签（release_ops）",
  ]);
  const confirm = within(form).getByRole("button", { name: "确认取消" });
  expect((confirm as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(choices[2] as HTMLElement);
  fireEvent.change(within(form).getByRole("textbox", { name: "取消原因" }), {
    target: { value: "  已被新送签项取代  " },
  });
  expect(cancelWorkItem).not.toHaveBeenCalled();
  await act(async () => {
    fireEvent.click(confirm);
  });
  expect(cancelWorkItem).toHaveBeenCalledWith(
    "p-1",
    "W-7",
    { reason: "已被新送签项取代", replaced_by_work_item_id: "W-9" },
    expect.any(String),
  );
  expect(changed).toHaveBeenCalledOnce();
  await waitFor(() =>
    expect(screen.queryByRole("form", { name: "取消工作项 W-7" })).toBe(null),
  );
});

test("C-853: a refusal stays in the dialog and a retry reuses the key", async () => {
  const cancelWorkItem = vi
    .fn()
    .mockRejectedValueOnce(
      new ApiError(409, "illegal_transition", "W-8 还有在跑或排队的 Run R-3"),
    )
    .mockResolvedValueOnce(undefined);
  const changed = show(detail(), fakeClient({ cancelWorkItem }));
  let form = await openDialog("W-8");
  fireEvent.click(within(form).getByRole("button", { name: "返回" }));
  await waitFor(() =>
    expect(screen.queryByRole("form", { name: "取消工作项 W-8" })).toBe(null),
  );
  form = await openDialog("W-8");
  fireEvent.change(within(form).getByRole("textbox", { name: "取消原因" }), {
    target: { value: "已被平板冒烟取代" },
  });
  await act(async () => {
    fireEvent.click(within(form).getByRole("button", { name: "确认取消" }));
  });
  expect(within(form).getByRole("alert").textContent).toContain("在跑或排队");
  expect(changed).not.toHaveBeenCalled();
  await act(async () => {
    fireEvent.click(within(form).getByRole("button", { name: "确认取消" }));
  });
  expect(cancelWorkItem.mock.calls.map((call) => call[2])).toEqual([
    { reason: "已被平板冒烟取代" },
    { reason: "已被平板冒烟取代" },
  ]);
  const keys = cancelWorkItem.mock.calls.map((call) => call[3]);
  expect(keys[0]).toBe(keys[1]);
  expect(changed).toHaveBeenCalledOnce();
});
