import {
  createMember,
  INVITABLE_MEMBER_ROLES,
  type InvitableMemberRole,
  invitationOpen,
  type Member,
  type MemberCommandPorts,
  type MemberEffect,
  type MemberId,
  type MemberInvitation,
  type MemberProjectGrant,
  PROJECT_GRANT_ROLES,
  type ProjectGrantInput,
  type ProjectId,
  parseId,
  type Result,
  type UpdateMemberInput,
  updateMember,
} from "@cardigan/domain";
import { readRegisteredRuntime } from "@cardigan/runtime-herdr";
import {
  activateMemberAccount,
  deactivateMemberAccount,
  type IssuedMemberInvitation,
  issueMemberInvitation,
  issueMemberPasswordReset,
  listMemberInvitations,
  MemberAccountError,
  persistMemberEffect,
  revokeMemberInvitation,
  Store,
  setMemberProjectGrants,
} from "@cardigan/store";
import { uploadAvatarFile, validateLibraryAvatar } from "./avatar.js";
import { CliError, EXIT, formatCommandError } from "./errors.js";
import { announceDataDir, resolveGlobalActor, systemClock } from "./host.js";
import type { CliIo } from "./io.js";

const USAGE = [
  "用法：cardigan member <命令>（全局成员，无需选择项目）",
  "  add --name <名字> --title <职位> --role <member|observer> [--login <登录名>] [--avatar library:<人物 id> | --avatar-file <路径>]",
  "  list [--role <角色>] [--all]",
  "  update <M-n> [--name <名字>] [--title <职位>] [--login <登录名>] [--role <member|observer>] [--avatar library:<人物 id> | --avatar-file <路径>]",
  "  deactivate <M-n> / activate <M-n>",
  "  invite --role <member|observer> [--projects <项目>:<member|observer>,…] [--hours <1-168>] [--origin https://<Workbench 地址>]",
  "  grant <M-n> --projects <项目>:<member|observer>,…（整体替换该成员的项目授权；传空字符串清空）",
  "  invitations [--all]",
  "  revoke-invite <INV-n>",
  "  reset-password <M-n> [--hours <1-48>] [--origin https://<Workbench 地址>]",
  "可用 --data-dir <目录> 指定数据库；update 的头像传空字符串可清空。",
  "角色：owner 管理员（恰好一个）、member 成员、observer 观察者。",
  "停用会立即注销该成员的全部会话；邀请和重设链接只显示一次，默认 72 小时有效、只能用一次。",
  "成员和观察者只能看到被授权的项目；项目内角色不高于全局角色，管理员不需要授权。",
].join("\n");
const editableFlags = ["name", "title", "avatar", "avatar-file", "login"];
const COMMANDS = [
  "add",
  "list",
  "update",
  "deactivate",
  "activate",
  "invite",
  "invitations",
  "revoke-invite",
  "reset-password",
  "grant",
];
const LINK_FLAGS = ["hours", "origin"];

function parse(args: readonly string[]) {
  const [command, ...rest] = args;
  if (!COMMANDS.includes(command ?? "")) {
    throw new CliError("请指定有效的成员命令", EXIT.usage, [USAGE]);
  }
  const allowed = new Set([
    "data-dir",
    ...(command === "add"
      ? [...editableFlags, "role"]
      : command === "update"
        ? [...editableFlags, "role"]
        : command === "list"
          ? ["role", "all"]
          : command === "invite"
            ? ["role", "projects", ...LINK_FLAGS]
            : command === "grant"
              ? ["projects"]
              : command === "reset-password"
                ? LINK_FLAGS
                : command === "invitations"
                  ? ["all"]
                  : []),
  ]);
  const flags: Record<string, string> = {};
  const positionals: string[] = [];
  for (let index = 0; index < rest.length; index++) {
    const token = rest[index] as string;
    if (!token.startsWith("--")) {
      positionals.push(token);
      continue;
    }
    const equals = token.indexOf("=");
    const key = token.slice(2, equals < 0 ? undefined : equals);
    if (!allowed.has(key))
      throw new CliError(`不认识的选项：--${key}`, EXIT.usage, [USAGE]);
    if (Object.hasOwn(flags, key))
      throw new CliError(`选项 --${key} 不能重复`, EXIT.usage);
    if (key === "all") {
      if (equals >= 0) throw new CliError("--all 不接受值", EXIT.usage);
      flags.all = "true";
      continue;
    }
    const value = equals < 0 ? rest[++index] : token.slice(equals + 1);
    if (value === undefined || (equals < 0 && value.startsWith("--")))
      throw new CliError(`--${key} 需要一个值`, EXIT.usage);
    if (
      value.length === 0 &&
      !(command === "update" && key === "avatar") &&
      !(command === "grant" && key === "projects")
    )
      throw new CliError(`--${key} 不能为空`, EXIT.usage);
    flags[key] = value;
  }
  const needsId = [
    "update",
    "deactivate",
    "activate",
    "reset-password",
    "revoke-invite",
    "grant",
  ].includes(command as string);
  if (needsId && positionals.length === 0)
    throw new CliError(
      command === "revoke-invite"
        ? "缺少链接编号：cardigan member revoke-invite INV-1（用 cardigan member invitations 查看编号）"
        : `缺少成员编号：cardigan member ${command} M-1${command === "update" ? " --name 邵杰" : ""}（用 cardigan member list 查看编号）`,
      EXIT.usage,
    );
  if (positionals.length !== (needsId ? 1 : 0))
    throw new CliError("成员命令的位置参数不正确", EXIT.usage, [USAGE]);
  if (
    needsId &&
    command !== "revoke-invite" &&
    !parseId("member", positionals[0]).ok
  )
    throw new CliError("成员编号必须为 M-n（正整数）", EXIT.usage);
  if (
    command === "add" &&
    ["name", "title", "role"].some((key) => flags[key] === undefined)
  )
    throw new CliError("新增成员需要 --name、--title 和 --role", EXIT.usage);
  if (
    command === "update" &&
    ![...editableFlags, "role"].some((key) => flags[key] !== undefined)
  )
    throw new CliError("至少指定一个成员修改字段", EXIT.usage);
  if (command === "grant" && flags.projects === undefined)
    throw new CliError(
      "授权需要 --projects，例如 --projects cardigan:member,web:observer",
      EXIT.usage,
    );
  if (command === "invite" && flags.role === undefined)
    throw new CliError("邀请需要 --role member 或 --role observer", EXIT.usage);
  if (
    (command === "invite" || command === "reset-password") &&
    flags.hours !== undefined &&
    !/^[1-9][0-9]*$/.test(flags.hours)
  )
    throw new CliError("--hours 须为正整数", EXIT.usage);
  if (flags.origin !== undefined) flags.origin = origin(flags.origin);
  if (flags.avatar !== undefined && flags["avatar-file"] !== undefined)
    throw new CliError("--avatar 和 --avatar-file 不能同时使用", EXIT.usage);
  validateLibraryAvatar(flags.avatar);
  const grants =
    flags.projects === undefined ? undefined : parseGrants(flags.projects);
  return { command, flags, grants, id: positionals[0] as string };
}

/** C-988: `p1:member,p2:observer` → project grants (ADR 0013 §3.2). */
function parseGrants(value: string): ProjectGrantInput[] {
  if (value.trim() === "") return [];
  return value.split(",").map((part) => {
    const [project, role, extra] = part.trim().split(":");
    if (
      !project ||
      extra !== undefined ||
      !(PROJECT_GRANT_ROLES as readonly string[]).includes(role ?? "")
    )
      throw new CliError(
        `项目授权格式应为 <项目>:<member|observer>：${part}`,
        EXIT.usage,
      );
    return {
      project_id: project as ProjectId,
      role: role as ProjectGrantInput["role"],
    };
  });
}

/** An HTTPS origin without a path, like `CARDIGAN_WEB_PUBLIC_ORIGINS`. */
function origin(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new CliError("--origin 须为 https:// 开头的地址", EXIT.usage);
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.pathname !== "/" && url.pathname !== "")
  )
    throw new CliError(
      "--origin 须为 https:// 开头的地址，不带路径、查询或片段",
      EXIT.usage,
    );
  return url.origin;
}

/**
 * ADR 0013 §9.2: with the local execution mode Agents run as the host
 * account and could act as any member, so links are only issued when the
 * server registered an isolated runtime; no environment variable opens it.
 */
async function requireIsolatedRuntime(
  io: CliIo,
  dataDir: string,
): Promise<void> {
  let mode: string | undefined;
  try {
    mode = (await readRegisteredRuntime(dataDir))?.mode;
  } catch (error) {
    throw new CliError(
      `无法读取 server 登记的运行时：${error instanceof Error ? error.message : String(error)}`,
      EXIT.failure,
    );
  }
  if (mode !== "agent-ssh")
    throw new CliError(
      mode === undefined
        ? "server 还没有在这个数据目录登记运行时；多成员只在账号隔离（agent-ssh）模式下开放。"
        : "当前是本机执行模式（local）：Agent 与主机同一账号，不能开放多成员登录。",
      EXIT.usage,
    );
}

function linkFor(
  io: CliIo,
  flags: Record<string, string>,
  path: "invite" | "reset-password",
  token: string,
): string {
  const configured = (io.env.CARDIGAN_WEB_PUBLIC_ORIGINS ?? "")
    .split(",")
    .map((value) => value.trim())
    .find((value) => value.startsWith("https://"));
  const base = flags.origin ?? configured?.replace(/\/+$/, "");
  return `${base ?? ""}/${path}#${token}`;
}

function printLink(
  io: CliIo,
  flags: Record<string, string>,
  issued: IssuedMemberInvitation,
): void {
  const { invitation, token } = issued;
  const link = linkFor(
    io,
    flags,
    invitation.kind === "invite" ? "invite" : "reset-password",
    token,
  );
  io.stdout(
    [
      invitation.kind === "invite"
        ? `已生成邀请 ${invitation.id}（角色：${invitation.role}），有效期至 ${invitation.expires_at}，只能用一次：`
        : `已为 ${invitation.member_id} 生成重设密码链接 ${invitation.id}，有效期至 ${invitation.expires_at}，只能用一次：`,
      link,
      ...(link.startsWith("/")
        ? [
            "（没有配置 CARDIGAN_WEB_PUBLIC_ORIGINS：请在前面加上 Workbench 的 https 地址，或用 --origin 指定）",
          ]
        : []),
      "链接只显示这一次；不要贴在公开的地方。",
    ].join("\n"),
  );
}

/** C-988: `cardigan（member）、web（observer）`, or 无. */
function grantsText(grants: readonly ProjectGrantInput[] | undefined): string {
  return grants?.length
    ? grants.map((g) => `${g.project_id}（${g.role}）`).join("、")
    : "无";
}

function invitationLine(invitation: MemberInvitation, now: string): string {
  const state =
    invitation.used_at !== null
      ? `已使用 ${invitation.used_at}`
      : invitation.revoked_at !== null
        ? `已撤销 ${invitation.revoked_at}`
        : invitationOpen(invitation, now)
          ? `有效至 ${invitation.expires_at}`
          : `已过期 ${invitation.expires_at}`;
  const what =
    invitation.kind === "invite"
      ? `邀请（角色：${invitation.role}；项目：${grantsText(invitation.grants)}）${invitation.member_id ? ` → ${invitation.member_id}` : ""}`
      : `重设密码 ${invitation.member_id}`;
  return `${invitation.id}  ${what}  ${state}`;
}

function accountError(operation: string, target: string, error: unknown) {
  if (error instanceof MemberAccountError)
    return new CliError(
      formatCommandError(operation, target, {
        code: error.code,
        message: error.message,
      }),
      EXIT.usage,
    );
  return error;
}

export async function runMemberCommand(
  args: readonly string[],
  io: CliIo,
): Promise<number> {
  if (args.length === 0 || args.includes("--help") || args.includes("-h")) {
    io.stdout(USAGE);
    return EXIT.ok;
  }
  const actor = resolveGlobalActor(io);
  const { command, flags, grants, id } = parse(args);
  const dataDir = announceDataDir(io, flags["data-dir"]);
  if (command === "invite" || command === "reset-password")
    await requireIsolatedRuntime(io, dataDir);
  const avatar =
    flags["avatar-file"] === undefined
      ? flags.avatar
      : await uploadAvatarFile(flags["avatar-file"], dataDir, io);
  const store = Store.open({ dataDir });
  const now = () => systemClock.now();
  try {
    if (command === "list") {
      const members = store.uow
        .read((tx) => tx.members.list())
        .filter(
          (member) =>
            (flags.all !== undefined || member.status === "active") &&
            (flags.role === undefined || member.role === flags.role),
        );
      io.stdout(
        members.length === 0
          ? "没有符合条件的成员"
          : members
              .map(
                (member) =>
                  `${member.id}  ${member.name}  ${member.title}  角色：${member.role}  登录名：${member.login ?? "—"}  ${member.status === "active" ? "在职" : "已停用"}${member.role === "owner" ? "" : `  项目：${grantsText(store.sessionGrants(member.id))}`}`,
              )
              .join("\n"),
      );
      return EXIT.ok;
    }
    if (command === "invitations") {
      const at = now();
      const links = listMemberInvitations(store.database).filter(
        (invitation) =>
          flags.all !== undefined || invitationOpen(invitation, at),
      );
      io.stdout(
        links.length === 0
          ? "没有有效的链接"
          : links
              .map((invitation) => invitationLine(invitation, at))
              .join("\n"),
      );
      return EXIT.ok;
    }
    const hours =
      flags.hours === undefined ? {} : { hours: Number(flags.hours) };
    if (command === "invite") {
      if (
        !(INVITABLE_MEMBER_ROLES as readonly string[]).includes(
          flags.role as string,
        )
      )
        throw new CliError("邀请的角色只能是 member 或 observer", EXIT.usage);
      let issued: IssuedMemberInvitation;
      try {
        issued = store.memberAccounts((db, at) =>
          issueMemberInvitation(
            db,
            actor,
            {
              role: flags.role as InvitableMemberRole,
              ...hours,
              ...(grants === undefined ? {} : { grants }),
            },
            at,
          ),
        );
      } catch (error) {
        throw accountError("生成邀请", flags.role as string, error);
      }
      printLink(io, flags, issued);
      return EXIT.ok;
    }
    if (command === "reset-password") {
      let issued: IssuedMemberInvitation;
      try {
        issued = store.memberAccounts((db, at) =>
          issueMemberPasswordReset(db, actor, id as MemberId, hours, at),
        );
      } catch (error) {
        throw accountError("生成重设密码链接", id, error);
      }
      printLink(io, flags, issued);
      return EXIT.ok;
    }
    if (command === "grant") {
      let after: readonly MemberProjectGrant[];
      try {
        after = store.memberAccounts((db, at) =>
          setMemberProjectGrants(db, actor, id as MemberId, grants ?? [], at),
        );
      } catch (error) {
        throw accountError("设置项目授权", id, error);
      }
      io.stdout(
        after.length === 0
          ? `成员 ${id} 现在没有任何项目授权`
          : `成员 ${id} 的项目授权：${grantsText(after)}`,
      );
      return EXIT.ok;
    }
    if (command === "revoke-invite") {
      let revoked: MemberInvitation;
      try {
        revoked = store.memberAccounts((db, at) =>
          revokeMemberInvitation(db, actor, id, at),
        );
      } catch (error) {
        throw accountError("撤销链接", id, error);
      }
      io.stdout(`已撤销链接 ${revoked.id}`);
      return EXIT.ok;
    }
    if (command === "activate" || command === "deactivate") {
      let effect: MemberEffect;
      try {
        effect = store.memberAccounts((db, at) =>
          command === "activate"
            ? activateMemberAccount(db, actor, id as MemberId, at)
            : deactivateMemberAccount(db, actor, id as MemberId, at),
        );
      } catch (error) {
        throw accountError(
          command === "activate" ? "恢复成员" : "停用成员",
          id,
          error,
        );
      }
      printMember(
        io,
        effect.data,
        command === "activate" ? "已恢复" : "已停用",
      );
      const payload = effect.events[0]?.payload as
        | { readonly revoked_sessions?: unknown }
        | undefined;
      const revoked = payload?.revoked_sessions;
      if (command === "deactivate" && typeof revoked === "number")
        io.stdout(`已注销 ${revoked} 个会话。`);
      return EXIT.ok;
    }
    const member = store.uow.run((tx) => {
      const members = tx.members.list();
      const ports: MemberCommandPorts = {
        clock: systemClock,
        ids: tx.global_ids,
      };
      const patch: UpdateMemberInput = {
        ...(flags.name === undefined ? {} : { name: flags.name }),
        ...(flags.title === undefined ? {} : { title: flags.title }),
        ...(flags.login === undefined ? {} : { login: flags.login }),
        ...(avatar === undefined ? {} : { avatar: avatar || null }),
      };
      let result: Result<MemberEffect>;
      if (command === "add")
        result = createMember(
          members,
          actor,
          {
            ...patch,
            name: flags.name as string,
            title: flags.title as string,
            role: flags.role as Member["role"],
          },
          ports,
        );
      else
        result = updateMember(
          members,
          actor,
          id as MemberId,
          {
            ...patch,
            ...(flags.role === undefined
              ? {}
              : { role: flags.role as Member["role"] }),
          },
          ports,
        );
      if (!result.ok)
        throw new CliError(
          formatCommandError(
            command === "add" ? "创建成员" : "更新成员",
            command === "add" ? (flags.name as string) : id,
            result.error,
          ),
          EXIT.usage,
        );
      persistMemberEffect(tx, result.value);
      return result.value.data;
    });
    printMember(io, member, command === "add" ? "已创建" : "已更新");
    return EXIT.ok;
  } finally {
    store.close();
  }
}

function printMember(io: CliIo, member: Member, action: string): void {
  io.stdout(
    `${action}成员 ${member.id}：${member.name}（${member.title}）；角色：${member.role}${member.login ? `；登录名：${member.login}` : ""}`,
  );
}
