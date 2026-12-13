import { type FormEvent, useState } from "react";
import { type CardiganClient, describeError } from "../api.js";
import { RequestFeedback } from "../components/RequestFeedback.js";
import { Button } from "../components/ui/button.js";
import { Input } from "../components/ui/input.js";

/**
 * C-986 (ADR 0013 §4.2): the page behind an invitation link
 * (`/invite#<token>`) or a password-reset link (`/reset-password#<token>`).
 *
 * The token sits after `#`, so it never reaches the server's access log or a
 * Referer; it is read once and removed from the address bar. On success the
 * server has set the session cookie and the page reloads into the Workbench.
 */

export type AccountLinkKind = "invite" | "reset";

/** The link page for the current path, if it is one. */
export function accountLinkKind(pathname: string): AccountLinkKind | undefined {
  if (pathname === "/invite") return "invite";
  if (pathname === "/reset-password") return "reset";
  return undefined;
}

export interface AccountLinkPageProps {
  readonly client: CardiganClient;
  readonly kind: AccountLinkKind;
  /** The token from the URL fragment, read once by the caller. */
  readonly token: string;
  readonly onDone: () => void;
}

export function AccountLinkPage({
  client,
  kind,
  token,
  onDone,
}: AccountLinkPageProps) {
  const [name, setName] = useState("");
  const [login, setLogin] = useState("");
  const [password, setPassword] = useState("");
  const [again, setAgain] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string>();
  const invite = kind === "invite";
  const ready =
    token !== "" &&
    password.length > 0 &&
    password === again &&
    (!invite || (name.trim() !== "" && login.trim() !== ""));

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (submitting || !ready) return;
    setSubmitting(true);
    setError(undefined);
    try {
      if (invite) {
        if (!client.acceptInvitation) throw new Error("不支持接受邀请");
        await client.acceptInvitation({
          token,
          name: name.trim(),
          login: login.trim(),
          password,
        });
      } else {
        if (!client.acceptPasswordReset) throw new Error("不支持重设密码");
        await client.acceptPasswordReset({ token, password });
      }
      setPassword("");
      setAgain("");
      onDone();
    } catch (failed) {
      setError(describeError(failed));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <main className="login">
      <h1 className="brand">Cardigan</h1>
      <p className="login-subtitle">{invite ? "接受邀请" : "重设密码"}</p>
      {token === "" ? (
        <p className="notice">链接无效或已失效</p>
      ) : (
        <form onSubmit={submit} className="login-form">
          {invite && (
            <>
              <label htmlFor="member-name">名字</label>
              <Input
                id="member-name"
                name="name"
                type="text"
                autoComplete="name"
                maxLength={40}
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
              <label htmlFor="member-login">登录名</label>
              <Input
                id="member-login"
                name="username"
                type="text"
                autoComplete="username"
                autoCapitalize="none"
                spellCheck={false}
                maxLength={32}
                title="3～32 位小写字母、数字、点、下划线或连字符"
                value={login}
                onChange={(event) => setLogin(event.target.value)}
              />
            </>
          )}
          <label htmlFor="new-password">密码</label>
          <Input
            id="new-password"
            name="new-password"
            type="password"
            autoComplete="new-password"
            title="至少 12 位"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
          />
          <label htmlFor="new-password-again">再输入一次</label>
          <Input
            id="new-password-again"
            name="new-password-again"
            type="password"
            autoComplete="new-password"
            value={again}
            onChange={(event) => setAgain(event.target.value)}
          />
          <Button type="submit" disabled={submitting || !ready}>
            {invite ? "加入" : "保存"}
          </Button>
        </form>
      )}
      <RequestFeedback
        interactive
        pending={submitting}
        pendingMessage="提交中…"
        error={error}
      />
    </main>
  );
}
