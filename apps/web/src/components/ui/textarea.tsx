import {
  type ComponentProps,
  type DragEvent,
  forwardRef,
  useState,
} from "react";
import { cn } from "../../lib/utils.js";

type TextareaProps = ComponentProps<"textarea"> & {
  /**
   * C-941: the box takes files as the comment box does — pasted images and
   * dropped files go here, pasted text still goes into the box. A disabled or
   * read-only box swallows a dropped file instead of letting the browser
   * open it.
   */
  readonly onFiles?: ((files: File[]) => void) | undefined;
};

/** Multiline fields retain their rows and surrounding form layout. */
export const Textarea = forwardRef<HTMLTextAreaElement, TextareaProps>(
  (
    {
      className,
      onFiles,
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
