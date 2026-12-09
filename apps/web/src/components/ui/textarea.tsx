import { type ComponentProps, forwardRef, type KeyboardEvent } from "react";
import { cn } from "../../lib/utils.js";

/** Ctrl+Enter, or Cmd+Enter on a Mac, outside an IME composition. */
export function isSubmitShortcut(event: KeyboardEvent<Element>): boolean {
  return (
    event.key === "Enter" &&
    (event.ctrlKey || event.metaKey) &&
    !event.shiftKey &&
    !event.altKey &&
    !event.nativeEvent.isComposing
  );
}

/**
 * Click the field's form submit button the way a person would: only an
 * enabled one, so the shortcut never does more than the button allows.
 * Buttons tied to the form by its `form` attribute count too.
 */
function submitThroughForm(field: HTMLTextAreaElement): boolean {
  const form = field.form;
  if (!form) return false;
  const button = Array.from(form.elements).find(
    (element): element is HTMLButtonElement | HTMLInputElement =>
      (element instanceof HTMLButtonElement ||
        element instanceof HTMLInputElement) &&
      element.type === "submit",
  );
  if (
    !button ||
    button.matches(":disabled") ||
    button.getAttribute("aria-disabled") === "true"
  )
    return false;
  form.requestSubmit(button);
  return true;
}

export interface TextareaProps extends ComponentProps<"textarea"> {
  /**
   * Ctrl/Cmd+Enter submits. `true` presses the enclosing form's submit
   * button when it is enabled; a function is called instead. Leave it unset
   * while the submit action is unavailable. Enter and Shift+Enter still
   * insert a line break.
   */
  submitShortcut?: true | (() => void) | undefined;
}

/** Multiline fields retain their rows and surrounding form layout. */
export const Textarea = forwardRef<HTMLTextAreaElement, TextareaProps>(
  ({ className, submitShortcut, onKeyDown, ...props }, ref) => (
    <textarea
      {...props}
      ref={ref}
      data-ui="textarea"
      className={cn("ui-textarea", className)}
      onKeyDown={(event) => {
        onKeyDown?.(event);
        if (
          !submitShortcut ||
          event.defaultPrevented ||
          !isSubmitShortcut(event)
        )
          return;
        if (submitShortcut === true) {
          if (submitThroughForm(event.currentTarget)) event.preventDefault();
          return;
        }
        event.preventDefault();
        submitShortcut();
      }}
    />
  ),
);
Textarea.displayName = "Textarea";
