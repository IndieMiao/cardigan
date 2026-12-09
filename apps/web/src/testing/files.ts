import { fireEvent } from "@testing-library/react";

/** C-900: choose files in the picker named `上传附件 <id>` inside `scope`. */
export function chooseFiles(scope: HTMLElement, id: string, ...files: File[]) {
  const input = scope.querySelector<HTMLInputElement>(
    `input[type="file"][aria-label="上传附件 ${id}"]`,
  );
  if (!input) throw new Error(`no file picker for ${id}`);
  fireEvent.change(input, { target: { files } });
}

/** C-941: paste files (as a screenshot from the clipboard) into `field`. */
export function pasteFiles(field: HTMLElement, ...files: File[]) {
  return fireEvent.paste(field, { clipboardData: { files } });
}

/** C-941: drag files over `field` and drop them; false when it took them. */
export function dropFiles(field: HTMLElement, ...files: File[]) {
  const dataTransfer = { types: ["Files"], files, dropEffect: "none" };
  fireEvent.dragEnter(field, { dataTransfer });
  fireEvent.dragOver(field, { dataTransfer });
  return fireEvent.drop(field, { dataTransfer });
}
