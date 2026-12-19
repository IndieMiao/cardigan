import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { changeControl } from "./controls.js";

/**
 * C-1038: the old Needs You tabs as views of the two new ones. 待拍板、合并确认
 * and 待你执行 are the 要你处理 tab; 稍后 is its “范围” filter; 知会 is its own.
 */
export async function openNeedsView(
  label: "待拍板" | "合并确认" | "待你执行" | "要你处理" | "稍后" | "知会",
) {
  const name = label === "知会" ? "知会" : "要你处理";
  const tab = await screen.findByRole("tab", { name: new RegExp(`^${name}`) });
  await waitFor(() => {
    if (tab.hasAttribute("disabled")) throw new Error("tab still disabled");
  });
  fireEvent.click(tab);
  const panel = await screen.findByRole("tabpanel", {
    name: new RegExp(`^${name}`),
  });
  if (name === "要你处理") {
    const later = label === "稍后";
    const scope = within(panel).getByRole("combobox", { name: /^范围：/ });
    if (scope.getAttribute("aria-label")?.startsWith("范围：稍后") !== later)
      changeControl(scope, { target: { value: later ? "later" : "now" } });
  }
  return within(panel);
}
