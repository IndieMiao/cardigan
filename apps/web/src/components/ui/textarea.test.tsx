// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { dropFiles, pasteFiles } from "../../testing/files.js";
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
