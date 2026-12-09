import {
  type ComponentProps,
  type DragEvent,
  forwardRef,
  type KeyboardEvent,
  useState,
} from "react";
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
   * C-941: the box takes files as the comment box does — pasted images and
   * dropped files go here, pasted text still goes into the box. A disabled or
   * read-only box swallows a dropped file instead of letting the browser
   * open it.
   */
  readonly onFiles?: ((files: File[]) => void) | undefined;
  /**
   * C-936: Ctrl/Cmd+Enter submits. `true` presses the enclosing form's
   * submit button when it is enabled; a function is called instead. Leave it
   * unset while the submit action is unavailable. Enter and Shift+Enter
   * still insert a line break.
   */
  submitShortcut?: true | (() => void) | undefined;
}

/** Multiline fields retain their rows and surrounding form layout. */
export const Textarea = forwardRef<HTMLTextAreaElement, TextareaProps>(
  (
    {
      className,
      onFiles,
      submitShortcut,
      onKeyDown,
      onPaste,
      onDragEnter,
      onDragOver,
      onDragLeave,
      onDrop,
      ...props
    },
    ref,
  ) => {
    const [dragging, setDragging] = useState(false);
    // A file drag over the box: true when the box takes it.
    const drag = (event: DragEvent<HTMLTextAreaElement>) => {
      if (!onFiles || !hasFiles(event.dataTransfer)) return undefined;
      event.preventDefault();
      return taking(event.currentTarget);
    };
    return (
      <textarea
        {...props}
        ref={ref}
        data-ui="textarea"
        data-dragging={dragging ? "" : undefined}
        className={cn("ui-textarea", onFiles && "ui-drop-target", className)}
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
        onPaste={(event) => {
          onPaste?.(event);
          if (!onFiles || !taking(event.currentTarget)) return;
          const pasted = Array.from(event.clipboardData.files).filter((file) =>
            file.type.startsWith("image/"),
          );
          if (pasted.length) onFiles(pasted);
        }}
        onDragEnter={(event) => {
          onDragEnter?.(event);
          const take = drag(event);
          if (take !== undefined) setDragging(take);
        }}
        onDragOver={(event) => {
          onDragOver?.(event);
          const take = drag(event);
          if (take === undefined) return;
          event.dataTransfer.dropEffect = take ? "copy" : "none";
          setDragging(take);
        }}
        onDragLeave={(event) => {
          onDragLeave?.(event);
          setDragging(false);
        }}
        onDrop={(event) => {
          onDrop?.(event);
          setDragging(false);
          if (drag(event)) onFiles?.(Array.from(event.dataTransfer.files));
        }}
      />
    );
  },
);
Textarea.displayName = "Textarea";

/** A drag carries files (not text or a link). */
function hasFiles(transfer: DataTransfer | null): boolean {
  return Array.from(transfer?.types ?? []).includes("Files");
}

/** Not disabled (itself or by its fieldset) and not read-only. */
function taking(box: HTMLTextAreaElement): boolean {
  return !box.readOnly && !box.matches(":disabled");
}
