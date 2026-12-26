// @vitest-environment jsdom
/**
 * C-986: the invitation / reset-password link page and the login name field.
 */
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { App } from "../App.js";
import { ApiError, type CardiganClient } from "../api.js";
import { changeControl } from "../testing/controls.js";
import { fakeClient } from "../testing/fixtures.js";
import { AccountLinkPage, accountLinkKind } from "./AccountLinkPage.js";
import { LoginPage } from "./LoginPage.js";

afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "/");
});

function client(overrides: Partial<CardiganClient> = {}): CardiganClient {
  return {
    ...fakeClient(),
    session: async () => ({ authenticated: false, password_configured: true }),
    ...overrides,
  };
}
const type = (label: string, value: string) =>
  changeControl(screen.getByLabelText(label), { target: { value } });

test("only the two link paths open the link page", () => {
  expect(accountLinkKind("/invite")).toBe("invite");
  expect(accountLinkKind("/reset-password")).toBe("reset");
  expect(accountLinkKind("/")).toBeUndefined();
  expect(accountLinkKind("/invite/x")).toBeUndefined();
});

test("an invitation link asks for a name, a login and the password twice", async () => {
  const acceptInvitation = vi.fn(async () => undefined);
  const onDone = vi.fn();
  render(
    <AccountLinkPage
      client={client({ acceptInvitation })}
      kind="invite"
      token="tok"
      onDone={onDone}
    />,
  );
  const join = screen.getByRole("button", { name: "加入" });
  type("名字", "李四");
  type("登录名", "lisi");
  type("密码", "correct horse battery");
  type("再输入一次", "correct horse batterY");
  expect((join as HTMLButtonElement).disabled).toBe(true);
  type("再输入一次", "correct horse battery");
  fireEvent.click(join);
  await waitFor(() => expect(onDone).toHaveBeenCalled());
  expect(acceptInvitation).toHaveBeenCalledWith({
    token: "tok",
    name: "李四",
    login: "lisi",
    password: "correct horse battery",
  });
});

test("a used or expired link shows the server's answer and stays on the page", async () => {
  const onDone = vi.fn();
  render(
    <AccountLinkPage
      client={client({
        acceptPasswordReset: async () => {
          throw new ApiError(401, "invalid_link", "链接无效或已失效");
        },
      })}
      kind="reset"
      token="tok"
      onDone={onDone}
    />,
  );
  expect(screen.queryByLabelText("名字")).toBeNull();
  type("密码", "correct horse battery");
  type("再输入一次", "correct horse battery");
  fireEvent.click(screen.getByRole("button", { name: "保存" }));
  expect((await screen.findByRole("alert")).textContent).toBeTruthy();
  expect(onDone).not.toHaveBeenCalled();
});

test("the app opens the link page before the session and clears the token from the address bar", async () => {
  window.history.replaceState(null, "", "/invite#secret-token");
  const session = vi.fn(async () => ({
    authenticated: false,
    password_configured: true,
  }));
  render(<App client={client({ session })} />);
  expect(await screen.findByRole("button", { name: "加入" })).toBeTruthy();
  await waitFor(() => expect(window.location.hash).toBe(""));
  expect(window.location.pathname).toBe("/invite");
});

test("the login page passes a login name when one is typed", async () => {
  const login = vi.fn(async () => undefined);
  render(<App client={client({ login })} />);
  changeControl(await screen.findByLabelText("登录名"), {
    target: { value: " alice " },
  });
  type("密码", "correct horse battery");
  fireEvent.click(screen.getByRole("button", { name: "登录" }));
  await waitFor(() =>
    expect(login).toHaveBeenCalledWith("correct horse battery", "alice"),
  );
});

test("C-1085: the login, invitation and reset pages carry no access-route note", () => {
  const pages = [
    <LoginPage
      key="login"
      client={client()}
      passwordConfigured
      onLoggedIn={() => {}}
    />,
    <AccountLinkPage
      key="invite"
      client={client()}
      kind="invite"
      token="tok"
      onDone={() => {}}
    />,
    <AccountLinkPage
      key="reset"
      client={client()}
      kind="reset"
      token="tok"
      onDone={() => {}}
    />,
  ];
  for (const page of pages) {
    const { container, unmount } = render(page);
    expect(container.querySelector("form")).toBeTruthy();
    expect(container.textContent).not.toMatch(/回环|ssh|隧道/iu);
    unmount();
  }
});
