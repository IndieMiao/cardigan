// @vitest-environment jsdom
/** C-936: the shared multiline field's Ctrl/Cmd+Enter submit shortcut. */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { FormEvent } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { Button } from "./button.js";
import { Textarea } from "./textarea.js";

afterEach(cleanup);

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

test("Ctrl+Enter and Cmd+Enter press the form's submit button", () => {
  const { onSubmit, submitters, field } = form();
  expect(fireEvent.keyDown(field, { key: "Enter", ctrlKey: true })).toBe(false);
  fireEvent.keyDown(field, { key: "Enter", metaKey: true });
  expect(onSubmit).toHaveBeenCalledTimes(2);
  expect(submitters).toEqual(["提交", "提交"]);
});

test("Enter, Shift+Enter, Alt combinations and composition keep their default", () => {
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
  "an unavailable submit button %o is not pressed",
  (button) => {
    const { onSubmit, field } = form(button);
    expect(fireEvent.keyDown(field, { key: "Enter", ctrlKey: true })).toBe(
      true,
    );
    expect(onSubmit).not.toHaveBeenCalled();
  },
);

test("a callback runs instead; without one, or after onKeyDown handled the key, nothing happens", () => {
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
