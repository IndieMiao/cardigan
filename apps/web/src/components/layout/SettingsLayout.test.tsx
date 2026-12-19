// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, test } from "vitest";
import {
  SettingsDetails,
  SettingsFact,
  SettingsFacts,
  SettingsGroup,
  SettingsNavGroup,
  SettingsNavItem,
  SettingsRow,
} from "./SettingsLayout.js";

afterEach(cleanup);

test("a collapsible group starts folded and its title toggles the rows", () => {
  render(
    <SettingsGroup title="高级" collapsible>
      <SettingsRow label="重试次数" />
    </SettingsGroup>,
  );
  const toggle = screen.getByRole("button", { name: "高级" });
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  const rows = document.getElementById(
    toggle.getAttribute("aria-controls") ?? "",
  );
  expect(rows?.hidden).toBe(true);
  expect(screen.getByRole("region", { name: "高级" })).toBeTruthy();
  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(rows?.hidden).toBe(false);
  expect(screen.getByText("重试次数")).toBeTruthy();
  fireEvent.click(toggle);
  expect(rows?.hidden).toBe(true);
});

test("plain groups have no disclosure and may start open when collapsible", () => {
  render(
    <>
      <SettingsGroup title="状态">
        <SettingsRow label="绑定状态" />
      </SettingsGroup>
      <SettingsGroup title="高级" collapsible defaultOpen>
        <SettingsRow label="重试次数" />
      </SettingsGroup>
    </>,
  );
  expect(screen.queryByRole("button", { name: "状态" })).toBeNull();
  expect(
    screen.getByRole("button", { name: "高级" }).getAttribute("aria-expanded"),
  ).toBe("true");
  expect(screen.getByText("重试次数").closest("[hidden]")).toBeNull();
});

function Nav() {
  const [open, setOpen] = useState(false);
  return (
    <nav aria-label="设置分栏">
      <SettingsNavItem current>授权</SettingsNavItem>
      <SettingsNavGroup label="高级" open={open} onOpenChange={setOpen}>
        <SettingsNavItem current={false}>偏好</SettingsNavItem>
      </SettingsNavGroup>
    </nav>
  );
}

test("C-1034 a navigation group folds its items out of the list until opened", () => {
  render(<Nav />);
  const toggle = screen.getByRole("button", { name: "高级" });
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(screen.queryByRole("button", { name: "偏好" })).toBeNull();
  const items = document.getElementById(
    toggle.getAttribute("aria-controls") ?? "",
  );
  expect(items?.hidden).toBe(true);
  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(screen.getByRole("button", { name: "偏好" })).toBeTruthy();
  fireEvent.click(toggle);
  expect(screen.queryByRole("button", { name: "偏好" })).toBeNull();
});

test("C-1034 详情 folds the read-only rest of a drawer and opens when linked", () => {
  const { rerender } = render(
    <SettingsDetails>
      <SettingsFacts>
        <SettingsFact label="编号">local</SettingsFact>
      </SettingsFacts>
    </SettingsDetails>,
  );
  const toggle = screen.getByRole("button", { name: "详情" });
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(screen.getByRole("region", { name: "详情" })).toBeTruthy();
  const body = document.getElementById(
    toggle.getAttribute("aria-controls") ?? "",
  );
  expect(body?.hidden).toBe(true);
  fireEvent.click(toggle);
  expect(body?.hidden).toBe(false);
  fireEvent.click(toggle);
  expect(body?.hidden).toBe(true);
  // A link into the folded part (defaultOpen turning true) opens it.
  rerender(
    <SettingsDetails defaultOpen>
      <SettingsFacts>
        <SettingsFact label="编号">local</SettingsFact>
      </SettingsFacts>
    </SettingsDetails>,
  );
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
});
