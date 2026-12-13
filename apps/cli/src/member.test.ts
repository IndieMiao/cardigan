import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MemberId } from "@cardigan/domain";
import { acceptMemberInvitation, Store } from "@cardigan/store";
import { expect, test } from "vitest";
import { main } from "./index.js";
import type { CliIo } from "./io.js";

test("global member CLI manages the seeded owner and shares avatar rules without a project", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cardigan-member-cli-"));
  const output: string[] = [];
  const errors: string[] = [];
  const io: CliIo = {
    env: { CARDIGAN_DATA_DIR: dataDir },
    cwd: dataDir,
    platform: "linux",
    stdout: (line) => output.push(line),
    stderr: (line) => errors.push(line),
    signals: { on: () => undefined, off: () => undefined },
    spawnInherit: () => {
      throw new Error("must not launch");
    },
    captureCommand: async () => {
      throw new Error("must not launch");
    },
  };
  const run = (...args: string[]) => main(["member", ...args], io);
  try {
    for (const command of ["update", "activate", "deactivate"]) {
      expect(await run(command)).toBe(2);
      expect(errors.at(-1)).toContain(
        `缺少成员编号：cardigan member ${command} M-1${command === "update" ? " --name 邵杰" : ""}（用 cardigan member list 查看编号）`,
      );
    }
    expect(await run("update", "--name", "邵杰")).toBe(2);
    expect(errors.at(-1)).toContain("缺少成员编号");
    expect(await run("list")).toBe(0);
    expect(output.join("\n")).toContain("M-1  所有者  所有者");
    expect(
      await run(
        "update",
        "M-1",
        "--name",
        "邵杰",
        "--title",
        "所有者",
        "--avatar",
        "library:liu-bei",
      ),
    ).toBe(0);
    expect(output.join("\n")).toContain("已更新成员 M-1：邵杰");
    expect(await run("activate", "M-1")).toBe(0);
    expect(await run("deactivate", "M-1")).toBe(2);
    expect(errors.join("\n")).toContain("恰好有一个在职管理员");
    for (const role of ["owner", "approver"])
      expect(
        await run(
          "add",
          "--name",
          "Second",
          "--title",
          "所有者",
          "--role",
          role,
        ),
      ).toBe(2);
    expect(errors.join("\n")).toContain("owner、member 或 observer");
    expect(await run("update", "M-1", "--avatar", "library:unknown")).toBe(2);
    expect(await run("update", "M-1", "--role", "observer")).toBe(2);
    expect(await run("update", "E-1", "--name", "Wrong")).toBe(2);
    const file = join(dataDir, "face.png");
    writeFileSync(
      file,
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jB9sAAAAASUVORK5CYII=",
        "base64",
      ),
    );
    expect(await run("update", "M-1", "--avatar-file", file)).toBe(0);
    const store = Store.open({ dataDir });
    try {
      expect(store.uow.read((tx) => tx.members.list())).toMatchObject([
        {
          id: "M-1",
          name: "邵杰",
          role: "owner",
          login: "owner",
          status: "active",
          avatar: expect.stringMatching(/^upload:[a-f0-9]{64}$/),
        },
      ]);
      expect(
        store.uow
          .read((tx) => tx.global_events.listAfter(0))
          .map((event) => event.type),
      ).toEqual(["member_created", "member_updated", "member_updated"]);
    } finally {
      store.close();
    }
    expect(await run("update", "M-1", "--avatar", "")).toBe(0);
    expect(await run("list", "--all", "--role", "owner")).toBe(0);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("member invite, reset and deactivate: links print once, sessions end at once", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cardigan-member-invite-"));
  const output: string[] = [];
  const errors: string[] = [];
  const io = (env: Record<string, string>): CliIo => ({
    env: { CARDIGAN_DATA_DIR: dataDir, ...env },
    cwd: dataDir,
    platform: "linux",
    stdout: (line) => output.push(line),
    stderr: (line) => errors.push(line),
    signals: { on: () => undefined, off: () => undefined },
    spawnInherit: () => {
      throw new Error("must not launch");
    },
    captureCommand: async () => {
      throw new Error("must not launch");
    },
  });
  const local = io({});
  const allowed = io({
    CARDIGAN_WEB_PUBLIC_ORIGINS: "https://cardigan.example.ts.net",
  });
  // The server's registration decides; no environment variable opens it.
  const register = (mode: "local" | "agent-ssh") =>
    writeFileSync(
      join(dataDir, "runtime.json"),
      JSON.stringify(
        mode === "local"
          ? { mode }
          : {
              mode,
              machine: "cardigan-agent",
              agentRoot: "/srv/agents",
              gid: 1234,
              identityFile: "/etc/cardigan/id",
              knownHostsFile: "/etc/cardigan/known_hosts",
            },
      ),
    );
  const run = (target: CliIo, ...args: string[]) =>
    main(["member", ...args], target);
  try {
    // No isolated runtime registered: no links.
    expect(await run(local, "invite", "--role", "member")).toBe(2);
    expect(errors.at(-1)).toContain("agent-ssh");
    expect(
      await run(
        io({ CARDIGAN_ALLOW_LOCAL_MEMBERS: "1" }),
        "invite",
        "--role",
        "member",
      ),
    ).toBe(2);
    register("local");
    expect(await run(local, "invite", "--role", "member")).toBe(2);
    expect(errors.at(-1)).toContain("本机执行模式");
    register("agent-ssh");
    expect(await run(allowed, "invite", "--role", "owner")).toBe(2);
    expect(await run(allowed, "invite")).toBe(2);
    expect(
      await run(allowed, "invite", "--role", "member", "--hours", "0"),
    ).toBe(2);
    expect(
      await run(allowed, "invite", "--role", "observer", "--hours", "2"),
    ).toBe(0);
    const printed = output.join("\n");
    const link =
      /https:\/\/cardigan\.example\.ts\.net\/invite#([A-Za-z0-9_-]{43})/.exec(
        printed,
      );
    expect(link).not.toBeNull();
    expect(printed).toContain("已生成邀请 INV-1（角色：observer）");
    const store = Store.open({ dataDir });
    let member: string;
    try {
      // The database never holds the token.
      expect(
        JSON.stringify(
          store.database.prepare("SELECT * FROM member_invitations").all(),
        ),
      ).not.toContain(link?.[1]);
      member = store.memberAccounts((db, now) =>
        acceptMemberInvitation(
          db,
          link?.[1] as string,
          { name: "李四", login: "lisi", password: "correct horse battery" },
          now,
        ),
      );
      const session = store.createWebSession({ member_id: member as MemberId });
      expect(await run(allowed, "invitations", "--all")).toBe(0);
      expect(output.at(-1)).toContain(
        `INV-1  邀请（角色：observer；项目：无） → ${member}  已使用`,
      );
      expect(await run(allowed, "reset-password", member)).toBe(0);
      expect(output.join("\n")).toMatch(/\/reset-password#[A-Za-z0-9_-]{43}/);
      expect(
        await run(
          allowed,
          "update",
          member,
          "--role",
          "member",
          "--login",
          "Li.Si",
        ),
      ).toBe(0);
      expect(output.at(-1)).toContain("角色：member；登录名：li.si");
      expect(await run(allowed, "deactivate", member)).toBe(0);
      expect(output.at(-1)).toBe("已注销 1 个会话。");
      expect(store.webSession(session.token)).toBeUndefined();
      expect(await run(allowed, "invitations")).toBe(0);
      expect(output.at(-1)).toBe("没有有效的链接");
      expect(await run(allowed, "invite", "--role", "member")).toBe(0);
      expect(await run(allowed, "revoke-invite", "INV-3")).toBe(0);
      expect(output.at(-1)).toBe("已撤销链接 INV-3");
      expect(await run(allowed, "revoke-invite", "INV-404")).toBe(2);
      expect(await run(allowed, "activate", member)).toBe(0);
      expect(store.webSession(session.token)).toBeUndefined();
    } finally {
      store.close();
    }
    expect(
      await main(["web", "set-password", "--member", member], allowed),
    ).toBe(0);
    expect(output.join("\n")).toContain(`已为 ${member} 生成重设密码链接`);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});
