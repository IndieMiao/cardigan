// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { FormEvent } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { dropFiles, pasteFiles } from "../../testing/files.js";
import { Button } from "./button.js";
import { Textarea } from "./textarea.js";

afterEach(cleanup);

const image = new File(["png"], "shot.png", { type: "image/png" });
const log = new File(["log"], "run.log", { type: "text/plain" });

test("C-941: pasted images and dropped files go to onFiles", () => {
  const onFiles = vi.fn();
  const onPaste = vi.fn();
  render(<Textarea aria-label="说明" onFiles={onFiles} onPaste={onPaste} />);
  const box = screen.getByLabelText("说明");
  expect(box.classList.contains("ui-drop-target")).toBe(true);
  pasteFiles(box, image, log);
  // Only the images of a paste, as the comment box; the caller's handler runs.
  expect(onFiles).toHaveBeenLastCalledWith([image]);
  expect(onPaste).toHaveBeenCalledTimes(1);
  // Not prevented: the box's own drop does not open the file in the browser.
  expect(dropFiles(box, log, image)).toBe(false);
  expect(onFiles).toHaveBeenLastCalledWith([log, image]);
  expect(onFiles).toHaveBeenCalledTimes(2);
});

test("C-941: pasted text stays text and makes no file", () => {
  const onFiles = vi.fn();
  render(<Textarea aria-label="说明" onFiles={onFiles} />);
  const box = screen.getByLabelText("说明");
  // Default not prevented: the browser inserts the text.
  expect(
    fireEvent.paste(box, {
      clipboardData: { files: [], getData: () => "一段文字" },
    }),
  ).toBe(true);
  // A text drag is the browser's too.
  const dataTransfer = { types: ["text/plain"], files: [] };
  expect(fireEvent.dragOver(box, { dataTransfer })).toBe(true);
  expect(fireEvent.drop(box, { dataTransfer })).toBe(true);
  expect(onFiles).not.toHaveBeenCalled();
});

test("C-941: a file dragged over the box outlines it until it leaves", () => {
  render(<Textarea aria-label="说明" onFiles={() => {}} />);
  const box = screen.getByLabelText("说明");
  const dataTransfer = { types: ["Files"], files: [log], dropEffect: "none" };
  fireEvent.dragEnter(box, { dataTransfer });
  expect(box.hasAttribute("data-dragging")).toBe(true);
  fireEvent.dragLeave(box, { dataTransfer });
  expect(box.hasAttribute("data-dragging")).toBe(false);
  dropFiles(box, log);
  expect(box.hasAttribute("data-dragging")).toBe(false);
});

test("C-941: a disabled or read-only box swallows a dropped file", () => {
  const onFiles = vi.fn();
  render(
    <>
      <Textarea aria-label="停用" disabled onFiles={onFiles} />
      <Textarea aria-label="只读" readOnly onFiles={onFiles} />
      <fieldset disabled>
        <Textarea aria-label="表单停用" onFiles={onFiles} />
      </fieldset>
    </>,
  );
  for (const name of ["停用", "只读", "表单停用"]) {
    const box = screen.getByLabelText(name);
    // Prevented, so the browser does not open the file, but not taken.
    expect(dropFiles(box, log)).toBe(false);
    pasteFiles(box, image);
    expect(box.hasAttribute("data-dragging")).toBe(false);
  }
  expect(onFiles).not.toHaveBeenCalled();
});

test("C-941: without onFiles the box is a plain textarea", () => {
  render(<Textarea aria-label="说明" />);
  const box = screen.getByLabelText("说明");
  expect(box.classList.contains("ui-drop-target")).toBe(false);
  expect(dropFiles(box, log)).toBe(true);
  expect(box.hasAttribute("data-dragging")).toBe(false);
});

function form(button: { disabled?: boolean; ariaDisabled?: boolean } = {}) {
  const submitters: (string | null | undefined)[] = [];
  const onSubmit = vi.fn((event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    submitters.push((event.nativeEvent as SubmitEvent).submitter?.textContent);
  });
  render(
    <>
      <form id="f" onSubmit={onSubmit}>
        <Textarea aria-label="正文" submitShortcut />
        <Button>其它按钮</Button>
      </form>
      {/* Outside the form, tied to it by `form`, as the detail dock does. */}
      <Button
        type="submit"
        form="f"
        disabled={button.disabled}
        aria-disabled={button.ariaDisabled || undefined}
      >
        提交
      </Button>
    </>,
  );
  return { onSubmit, submitters, field: screen.getByLabelText("正文") };
}

test("C-936: Ctrl+Enter and Cmd+Enter press the form's submit button", () => {
  const { onSubmit, submitters, field } = form();
  expect(fireEvent.keyDown(field, { key: "Enter", ctrlKey: true })).toBe(false);
  fireEvent.keyDown(field, { key: "Enter", metaKey: true });
  expect(onSubmit).toHaveBeenCalledTimes(2);
  expect(submitters).toEqual(["提交", "提交"]);
});

test("C-936: Enter, Shift+Enter, Alt combinations and composition keep their default", () => {
  const { onSubmit, field } = form();
  expect(fireEvent.keyDown(field, { key: "Enter" })).toBe(true);
  expect(fireEvent.keyDown(field, { key: "Enter", shiftKey: true })).toBe(true);
  fireEvent.keyDown(field, { key: "Enter", ctrlKey: true, shiftKey: true });
  fireEvent.keyDown(field, { key: "Enter", ctrlKey: true, altKey: true });
  fireEvent.keyDown(field, { key: "Enter", ctrlKey: true, isComposing: true });
  fireEvent.keyDown(field, { key: "a", ctrlKey: true });
  expect(onSubmit).not.toHaveBeenCalled();
});

test.each([{ disabled: true }, { ariaDisabled: true }])(
  "C-936: an unavailable submit button %o is not pressed",
  (button) => {
    const { onSubmit, field } = form(button);
    expect(fireEvent.keyDown(field, { key: "Enter", ctrlKey: true })).toBe(
      true,
    );
    expect(onSubmit).not.toHaveBeenCalled();
  },
);

test("C-936: a callback runs instead; without one, or after onKeyDown handled the key, nothing happens", () => {
  const submit = vi.fn();
  const { rerender } = render(
    <Textarea aria-label="正文" submitShortcut={submit} />,
  );
  const field = screen.getByLabelText("正文");
  fireEvent.keyDown(field, { key: "Enter", ctrlKey: true });
  expect(submit).toHaveBeenCalledTimes(1);
  rerender(<Textarea aria-label="正文" />);
  fireEvent.keyDown(field, { key: "Enter", ctrlKey: true });
  rerender(
    <Textarea
      aria-label="正文"
      submitShortcut={submit}
      onKeyDown={(event) => event.preventDefault()}
    />,
  );
  fireEvent.keyDown(field, { key: "Enter", ctrlKey: true });
  expect(submit).toHaveBeenCalledTimes(1);
});
