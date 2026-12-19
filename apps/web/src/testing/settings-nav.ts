import { fireEvent, screen, within } from "@testing-library/react";

/** C-1034: panels folded under “高级” in the administrator's settings nav. */
const ADVANCED = ["偏好", "角色", "卡片模板", "成员", "飞书绑定"];

/**
 * The settings nav entry of a panel. “员工” and “模型” share “员工与模型”;
 * an entry under “高级” unfolds it first (a member's nav has no “高级”).
 */
export function settingsTab(label: string): HTMLElement {
  const nav = screen.getByRole("navigation", { name: "设置分栏" });
  const name = label === "员工" || label === "模型" ? "员工与模型" : label;
  if (ADVANCED.includes(name)) {
    const toggle = within(nav).queryByRole("button", { name: "高级" });
    if (toggle?.getAttribute("aria-expanded") === "false")
      fireEvent.click(toggle);
  }
  return within(nav).getByRole("button", { name, exact: true });
}

export async function findSettingsTab(label: string): Promise<HTMLElement> {
  await screen.findByRole("navigation", { name: "设置分栏" });
  return settingsTab(label);
}

export function openSettingsTab(label: string): void {
  fireEvent.click(settingsTab(label));
}

/** C-1034: unfold the read-only “详情” part of a settings drawer. */
export function openDetails(scope: HTMLElement): void {
  const toggle = within(scope).getByRole("button", {
    name: "详情",
    exact: true,
  });
  if (toggle.getAttribute("aria-expanded") === "false") fireEvent.click(toggle);
}

/** C-1034: wait for a drawer's “详情” toggle (its facts loaded), then unfold. */
export async function unfoldDetails(scope: HTMLElement): Promise<void> {
  await within(scope).findByRole("button", { name: "详情", exact: true });
  openDetails(scope);
}
