import { fireEvent } from "@testing-library/react";

/** C-900: choose files in the picker named `上传附件 <id>` inside `scope`. */
export function chooseFiles(scope: HTMLElement, id: string, ...files: File[]) {
  const input = scope.querySelector<HTMLInputElement>(
    `input[type="file"][aria-label="上传附件 ${id}"]`,
  );
  if (!input) throw new Error(`no file picker for ${id}`);
  fireEvent.change(input, { target: { files } });
}
