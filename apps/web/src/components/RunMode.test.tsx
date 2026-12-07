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
  type CardiganClient,
  type RunModeInput,
  type RunModeView,
} from "../api.js";
import { formatRestoreTime, RunModeControl, runModeInput } from "./RunMode.js";

afterEach(cleanup);

const NORMAL: RunModeView = {
  mode: "normal",
  until: null,
  patrol_interval_minutes: 30,
  updated_at: null,
  updated_by: null,
};

function server(initial: RunModeView) {
  let current = initial;
  const runMode = vi.fn(async () => current);
  const setRunMode = vi.fn(async (input: RunModeInput) => {
    current = {
      mode: input.mode,
      until: input.until,
      patrol_interval_minutes:
        input.mode === "slow"
          ? (input.patrol_interval_minutes ?? 180)
          : input.mode === "rest"
            ? null
            : 30,
      updated_at: "2026-12-07T08:00:00.000Z",
      updated_by: "M-1",
    };
    return current;
  });
  return {
    client: { runMode, setRunMode } as unknown as CardiganClient,
    runMode,
    setRunMode,
    set: (view: RunModeView) => {
      current = view;
    },
  };
}

const trigger = () =>
  screen.getByRole("button", { name: /^运行模式：/, hidden: true });
const dialog = () => screen.getByRole("dialog", { name: "运行模式" });
const pick = (label: string) =>
  fireEvent.click(within(dialog()).getByRole("button", { name: label }));
const confirm = () =>
  fireEvent.click(within(dialog()).getByRole("button", { name: "确定" }));

test("C-897: the trigger shows the server's mode, with the restore time outside normal", async () => {
  const until = new Date(Date.now() + 3_600_000).toISOString();
  const s = server({
    ...NORMAL,
    mode: "rest",
    until,
    patrol_interval_minutes: null,
  });
  render(<RunModeControl client={s.client} revision={0} placement="sidebar" />);
  await screen.findByRole("button", { name: /^运行模式：休息，/ });
  expect(trigger().textContent).toBe(`休息 · 至 ${formatRestoreTime(until)}`);
  expect(trigger().getAttribute("aria-haspopup")).toBe("dialog");
});

test("C-897: a client without the run-mode API shows no switch", () => {
  const { container } = render(
    <RunModeControl
      client={{} as CardiganClient}
      revision={0}
      placement="header"
    />,
  );
  expect(container.textContent).toBe("");
});

test("C-897: 确定 sends only the chosen mode's fields and shows the server's answer", async () => {
  const s = server(NORMAL);
  render(<RunModeControl client={s.client} revision={0} placement="sidebar" />);
  await screen.findByRole("button", { name: "运行模式：正常" });
  fireEvent.click(trigger());
  expect(
    within(dialog())
      .getByRole("button", { name: "正常" })
      .getAttribute("aria-pressed"),
  ).toBe("true");
  // Normal has neither a restore time nor an interval.
  expect(within(dialog()).queryByLabelText("恢复时间（可选）")).toBeNull();
  pick("调慢");
  const interval = within(dialog()).getByLabelText(
    "巡检间隔（分钟）",
  ) as HTMLInputElement;
  expect(interval.value).toBe("180");
  fireEvent.change(interval, { target: { value: "90" } });
  const local = "2030-01-02T09:30";
  fireEvent.change(within(dialog()).getByLabelText("恢复时间（可选）"), {
    target: { value: local },
  });
  confirm();
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(s.setRunMode).toHaveBeenCalledWith({
    mode: "slow",
    until: new Date(local).toISOString(),
    patrol_interval_minutes: 90,
  });
  expect(trigger().textContent).toBe(
    `调慢 · 至 ${formatRestoreTime(new Date(local).toISOString())}`,
  );
  // The write is followed by a fresh read.
  await waitFor(() => expect(s.runMode).toHaveBeenCalledTimes(2));

  fireEvent.click(trigger());
  pick("休息");
  expect(within(dialog()).queryByLabelText("巡检间隔（分钟）")).toBeNull();
  fireEvent.change(within(dialog()).getByLabelText("恢复时间（可选）"), {
    target: { value: "" },
  });
  confirm();
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(s.setRunMode).toHaveBeenLastCalledWith({ mode: "rest", until: null });
  expect(trigger().textContent).toBe("休息");
});

test("C-897: no optimistic update — the trigger keeps the old mode while the switch is in flight", async () => {
  const s = server(NORMAL);
  let release: (view: RunModeView) => void = () => {};
  s.setRunMode.mockImplementationOnce(
    () =>
      new Promise<RunModeView>((resolve) => {
        release = resolve;
      }),
  );
  render(<RunModeControl client={s.client} revision={0} placement="header" />);
  await screen.findByRole("button", { name: "运行模式：正常" });
  fireEvent.click(trigger());
  pick("休息");
  confirm();
  await screen.findByText("正在切换运行模式…");
  expect(within(dialog()).getByRole("button", { name: "取消" })).toHaveProperty(
    "disabled",
    true,
  );
  // Escape does not close the dialog during the save.
  fireEvent.keyDown(dialog(), { key: "Escape" });
  expect(screen.getByRole("dialog")).toBeTruthy();
  expect(trigger().textContent).toBe("正常");
  const answered = { ...NORMAL, mode: "rest" as const };
  s.set(answered);
  await act(async () => release(answered));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(trigger().textContent).toBe("休息");
});

test("C-897: a refused switch shows the server's error in the dialog and keeps the mode", async () => {
  const s = server(NORMAL);
  s.setRunMode.mockRejectedValueOnce(
    new ApiError(
      400,
      "validation_failed",
      "巡检间隔必须是 30 到 1440 分钟之间的整数",
    ),
  );
  render(<RunModeControl client={s.client} revision={0} placement="sidebar" />);
  await screen.findByRole("button", { name: "运行模式：正常" });
  fireEvent.click(trigger());
  pick("调慢");
  fireEvent.change(within(dialog()).getByLabelText("巡检间隔（分钟）"), {
    target: { value: "10" },
  });
  confirm();
  expect(
    await within(dialog()).findByText(
      /巡检间隔必须是 30 到 1440 分钟之间的整数/,
    ),
  ).toBeTruthy();
  expect(s.setRunMode).toHaveBeenCalledWith({
    mode: "slow",
    until: null,
    patrol_interval_minutes: 10,
  });
  // The draft stays for another try; the shown mode is still the server's.
  expect(
    (within(dialog()).getByLabelText("巡检间隔（分钟）") as HTMLInputElement)
      .value,
  ).toBe("10");
  expect(trigger().textContent).toBe("正常");
  await waitFor(() => expect(s.runMode).toHaveBeenCalledTimes(2));
});

test("C-897: closing without 确定 discards the draft and writes nothing", async () => {
  const s = server(NORMAL);
  render(<RunModeControl client={s.client} revision={0} placement="sidebar" />);
  await screen.findByRole("button", { name: "运行模式：正常" });
  fireEvent.click(trigger());
  pick("休息");
  fireEvent.click(within(dialog()).getByRole("button", { name: "取消" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(trigger());
  pick("调慢");
  fireEvent.keyDown(dialog(), { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  // Focus goes back to the entry button.
  await waitFor(() => expect(document.activeElement).toBe(trigger()));
  expect(trigger().getAttribute("aria-haspopup")).toBe("dialog");
  fireEvent.click(trigger());
  expect(
    within(dialog())
      .getByRole("button", { name: "正常" })
      .getAttribute("aria-pressed"),
  ).toBe("true");
  expect(s.setRunMode).not.toHaveBeenCalled();
  expect(trigger().textContent).toBe("正常");
});

test("C-897: runModeInput sends until only outside normal and the interval only in slow", () => {
  expect(
    runModeInput({ mode: "normal", until: "2030-01-01T09:00", interval: "90" }),
  ).toEqual({ mode: "normal", until: null });
  expect(runModeInput({ mode: "rest", until: "", interval: "90" })).toEqual({
    mode: "rest",
    until: null,
  });
  expect(formatRestoreTime("not a time")).toBe("时间未知");
  const now = new Date(2026, 11, 7, 8, 0).getTime();
  expect(
    formatRestoreTime(new Date(2026, 11, 7, 21, 5).toISOString(), now),
  ).toBe("21:05");
  expect(
    formatRestoreTime(new Date(2026, 11, 8, 9, 0).toISOString(), now),
  ).toBe("12-08 09:00");
  expect(formatRestoreTime(new Date(2027, 0, 2, 9, 0).toISOString(), now)).toBe(
    "2027-01-02 09:00",
  );
});
