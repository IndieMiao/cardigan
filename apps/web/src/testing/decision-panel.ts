import { fireEvent, screen, within } from "@testing-library/react";

/**
 * C-1069: the words box of a decision's panel (Needs You row or the card's
 * “下一步”), opened with “补充意见” when it is still closed.
 */
export async function decisionWords(
  id: string,
  label = `${id} 原话或补充说明`,
  scope?: HTMLElement,
) {
  const form = await (scope ? within(scope) : screen).findByRole("form", {
    name: `拍板 ${id}`,
  });
  const inside = within(form);
  // 补充意见 is in the panel's footer, beside the form.
  if (!inside.queryByLabelText(label))
    fireEvent.click(
      within(decisionPanel(form)).getByRole("button", { name: "补充意见" }),
    );
  return inside.getByLabelText(label);
}

/** C-1069: the whole panel (reading part, options and footer) of a form. */
export function decisionPanel(form: HTMLElement) {
  const panel = form.closest("section");
  if (!panel) throw new Error("No decision panel around the form");
  return panel;
}
