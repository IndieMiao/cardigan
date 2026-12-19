import { fireEvent, screen, waitFor, within } from "@testing-library/react";

export async function selectMenu(trigger: RegExp, option: string) {
  fireEvent.keyDown(
    screen.queryByRole("combobox", { name: trigger }) ??
      screen.getByRole("button", { name: trigger }),
    {
      key: "ArrowDown",
    },
  );
  fireEvent.click(
    await screen.findByRole(
      screen.queryByRole("listbox") ? "option" : "menuitem",
      { name: option },
    ),
  );
}

/** Opens a menu, reads its items (“label” or “label（不可用）”), closes it. */
export async function menuItems(trigger: RegExp, scope?: HTMLElement) {
  fireEvent.keyDown(
    (scope ? within(scope) : screen).getByRole("button", { name: trigger }),
    { key: "ArrowDown" },
  );
  const menu = await screen.findByRole("menu");
  const items = within(menu)
    .getAllByRole("menuitem")
    .map(
      (item) =>
        `${item.textContent ?? ""}${item.hasAttribute("data-disabled") ? "（不可用）" : ""}`,
    );
  fireEvent.keyDown(menu, { key: "Escape" });
  await waitFor(() => {
    if (screen.queryByRole("menu")) throw new Error("Menu still open");
  });
  return items;
}
