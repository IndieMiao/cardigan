import { useCallback, useEffect, useId, useRef, useState } from "react";
import {
  type CardiganClient,
  describeWriteError,
  type IssuedMemberInvitationView,
  type MemberAdminRow,
  type MemberGrantView,
  type MembersView,
} from "../api.js";
import { Drawer } from "../components/Drawer.js";
import { EmptyState, StatusTag, Time } from "../components/Foundation.js";
import { CardDetailLayout } from "../components/layout/CardDetailLayout.js";
import { DataTableCell } from "../components/layout/DataTableLayout.js";
import {
  SettingsAvatar,
  SettingsConfirmDialog,
  SettingsDialogActions,
  SettingsDialogFields,
  SettingsFact,
  SettingsFacts,
  SettingsIdentity,
  SettingsPanel,
  SettingsRow,
  SettingsRows,
  SettingsSection,
  SettingsTable,
  SettingsValue,
  SettingsWarning,
  settingsDrawerClassName,
  useDrawerReturnFocus,
} from "../components/layout/SettingsLayout.js";
import { RequestFeedback } from "../components/RequestFeedback.js";
import { Button } from "../components/ui/button.js";
import { Input } from "../components/ui/input.js";
import { SelectControl } from "../components/ui/select-control.js";
import {
  TableBody,
  TableHead,
  TableHeader,
  TableRow,
} from "../components/ui/table.js";
import { ToggleGroup, ToggleGroupItem } from "../components/ui/toggle-group.js";
import { useResource } from "../useResource.js";

type GrantRole = MemberGrantView["role"];
type Project = MembersView["projects"][number];

const ROLE_LABELS: Readonly<Record<MemberAdminRow["role"], string>> = {
  owner: "管理员",
  member: "成员",
  observer: "观察者",
};
/** Link lifetimes offered (ADR 0013 §4.2: 72 hours by default, at most 168). */
const LIFETIMES = [
  [1, "1 小时"],
  [24, "1 天"],
  [72, "3 天"],
  [168, "7 天"],
] as const;
const DEFAULT_HOURS = 72;
const unsupported = () => Promise.reject(new Error("当前服务不支持成员管理"));

const byRole = (a: MemberAdminRow, b: MemberAdminRow) =>
  Number(b.role === "owner") - Number(a.role === "owner") ||
  Number(a.id.slice(2)) - Number(b.id.slice(2));

/** An observer holds observer grants only (ADR 0013 §3.2). */
const clamp = (global: GrantRole, role: GrantRole): GrantRole =>
  global === "observer" ? "observer" : role;

function grantsText(
  member: MemberAdminRow,
  projects: readonly Project[],
): string {
  if (member.grants === null) return "全部项目";
  if (member.grants.length === 0) return "—";
  return member.grants
    .map((grant) => {
      const name =
        projects.find((p) => p.id === grant.project_id)?.name ??
        grant.project_id;
      const role = member.role === "observer" ? "observer" : grant.role;
      return `${name}（${ROLE_LABELS[role]}）`;
    })
    .join("、");
}

/**
 * C-989: the administrator's members page — who can sign in, their global
 * role, the projects each may open, deactivation, and invitation links. Every
 * change saves at once on its own; the server's answer replaces that member's
 * row. The server decides every request (403 for anyone else).
 */
export function MembersSettings({ client }: { client: CardiganClient }) {
  // Reads are numbered so one that started before a write landed cannot put
  // the written member's row back to what it was.
  const reads = useRef(0);
  const load = useCallback(() => {
    const seq = ++reads.current;
    return (client.members?.() ?? unsupported()).then((view) => ({
      view,
      seq,
    }));
  }, [client]);
  const resource = useResource(load);
  const [written, setWritten] = useState<
    ReadonlyMap<string, { row: MemberAdminRow; after: number }>
  >(new Map());
  const data = resource.data;
  const members = data?.view.members
    .map((member) => {
      const write = written.get(member.id);
      return write && write.after >= data.seq ? write.row : member;
    })
    .sort(byRole);
  const projects = data?.view.projects ?? [];
  const [open, setOpen] = useState<string>();
  const [inviting, setInviting] = useState(false);
  const opened = members?.find((member) => member.id === open);
  const detail = useDrawerReturnFocus(opened !== undefined);
  const inviteButton = useRef<HTMLButtonElement>(null);
  const invite = useDrawerReturnFocus(inviting, () => inviteButton.current);
  const reload = resource.reload;
  const saved = useCallback(
    (row: MemberAdminRow) => {
      setWritten((old) =>
        new Map(old).set(row.id, { row, after: reads.current }),
      );
      reload();
    },
    [reload],
  );
  return (
    <SettingsPanel
      id="members"
      tabIndex={-1}
      title="成员"
      titleId="member-settings-title"
      help="成员和观察者只能看到被授权的项目，项目内角色不高于全局角色；管理员可访问全部项目。停用会立即注销该成员的全部会话。"
      actions={
        <Button
          ref={inviteButton}
          variant="primary"
          aria-haspopup="dialog"
          disabled={!data}
          onClick={() => {
            invite.remember();
            setInviting(true);
          }}
        >
          邀请成员
        </Button>
      }
    >
      <RequestFeedback
        {...resource}
        retry={resource.reload}
        pendingMessage="正在加载成员…"
      />
      {members && members.length === 0 && <EmptyState>没有成员</EmptyState>}
      {members && members.length > 0 && (
        <SettingsTable label="成员" aria-label="成员列表">
          <TableHeader>
            <TableRow>
              <TableHead>成员</TableHead>
              <TableHead>角色</TableHead>
              <TableHead>可访问项目</TableHead>
              <TableHead>状态</TableHead>
              <TableHead>最近登录</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {members.map((member) => (
              <TableRow key={member.id}>
                <DataTableCell nowrap data-record="lead">
                  <SettingsIdentity>
                    {member.avatar && (
                      <SettingsAvatar src={member.avatar} loading="lazy" />
                    )}
                    <Button
                      variant="link"
                      aria-haspopup="dialog"
                      onClick={() => {
                        detail.remember();
                        setOpen(member.id);
                      }}
                    >
                      {member.name}
                    </Button>
                  </SettingsIdentity>
                </DataTableCell>
                <DataTableCell nowrap data-label="角色">
                  {ROLE_LABELS[member.role]}
                </DataTableCell>
                <DataTableCell data-label="可访问项目">
                  {grantsText(member, projects)}
                </DataTableCell>
                <DataTableCell nowrap data-record="aside">
                  <StatusTag
                    status={member.status === "active" ? "active" : "inactive"}
                    label={member.status === "active" ? "在职" : "已停用"}
                  />
                </DataTableCell>
                <DataTableCell nowrap data-label="最近登录">
                  {member.last_login_at ? (
                    <Time value={member.last_login_at} action="登录" />
                  ) : (
                    "—"
                  )}
                </DataTableCell>
              </TableRow>
            ))}
          </TableBody>
        </SettingsTable>
      )}
      {opened && (
        <MemberDrawer
          key={opened.id}
          client={client}
          member={opened}
          projects={projects}
          onSaved={saved}
          onFailed={reload}
          onClose={() => setOpen(undefined)}
        />
      )}
      {inviting && data && (
        <InviteDrawer
          client={client}
          projects={projects}
          onClose={() => setInviting(false)}
        />
      )}
    </SettingsPanel>
  );
}

/** One project per row: no access, member or observer. */
function GrantRows({
  projects,
  global,
  grants,
  disabled,
  errors = {},
  onChange,
}: {
  projects: readonly Project[];
  global: GrantRole;
  grants: readonly MemberGrantView[];
  disabled: boolean;
  errors?: Readonly<Record<string, string>>;
  onChange: (project_id: string, role: GrantRole | "") => void;
}) {
  const id = useId();
  if (projects.length === 0) return <EmptyState>没有项目</EmptyState>;
  return (
    <SettingsRows>
      {projects.map((project, index) => {
        const grant = grants.find((g) => g.project_id === project.id);
        const labelId = `${id}-${index}`;
        return (
          <SettingsRow
            key={project.id}
            label={project.name}
            labelId={labelId}
            warning={errors[project.id]}
          >
            <SelectControl
              aria-labelledby={labelId}
              value={grant ? clamp(global, grant.role) : ""}
              disabled={disabled}
              onValueChange={(value) =>
                onChange(project.id, value as GrantRole | "")
              }
            >
              <option value="">无权限</option>
              {global === "member" && <option value="member">成员</option>}
              <option value="observer">观察者</option>
            </SelectControl>
          </SettingsRow>
        );
      })}
    </SettingsRows>
  );
}

type Pending =
  | { readonly kind: "role"; readonly role: GrantRole }
  | { readonly kind: "grants"; readonly grants: readonly MemberGrantView[] }
  | { readonly kind: "status" };

function MemberDrawer({
  client,
  member,
  projects,
  onSaved,
  onFailed,
  onClose,
}: {
  client: CardiganClient;
  member: MemberAdminRow;
  projects: readonly Project[];
  onSaved: (row: MemberAdminRow) => void;
  onFailed: () => void;
  onClose: () => void;
}) {
  const [pending, setPending] = useState<Pending>();
  // Where the last failure belongs: "role", "status" or a project id.
  const [error, setError] = useState<{ at: string; message: string }>();
  const [note, setNote] = useState("");
  const [confirming, setConfirming] = useState(false);
  const sending = useRef(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const roleLabel = useId();
  const owner = member.role === "owner";
  const global: GrantRole = member.role === "observer" ? "observer" : "member";
  const run = async (
    next: Pending,
    at: string,
    write: () => Promise<MemberAdminRow>,
    done: (row: MemberAdminRow) => string,
  ) => {
    // One write per member at a time: grants replace the whole set.
    if (sending.current) return;
    sending.current = true;
    setPending(next);
    setError(undefined);
    setNote("");
    try {
      const row = await write();
      onSaved(row);
      if (alive.current) setNote(done(row));
    } catch (cause) {
      if (alive.current) setError({ at, message: describeWriteError(cause) });
      onFailed();
    } finally {
      sending.current = false;
      if (alive.current) setPending(undefined);
    }
  };
  const shownRole =
    pending?.kind === "role" ? pending.role : (member.role as GrantRole);
  const shownGrants =
    pending?.kind === "grants" ? pending.grants : (member.grants ?? []);
  const changeRole = (role: string) => {
    if (owner || role === member.role) return;
    const next = role as GrantRole;
    void run(
      { kind: "role", role: next },
      "role",
      () => client.setMemberRole?.(member.id, next) ?? unsupported(),
      () => `已将 ${member.name} 的角色改为${ROLE_LABELS[next]}`,
    );
  };
  const changeGrant = (project_id: string, role: GrantRole | "") => {
    if (owner) return;
    const current = member.grants ?? [];
    const others = current
      .filter((g) => g.project_id !== project_id)
      .map((g) => ({ project_id: g.project_id, role: clamp(global, g.role) }));
    const grants =
      role === ""
        ? others
        : [...others, { project_id, role: clamp(global, role) }];
    const name = projects.find((p) => p.id === project_id)?.name ?? project_id;
    void run(
      { kind: "grants", grants },
      project_id,
      () => client.setMemberGrants?.(member.id, grants) ?? unsupported(),
      () =>
        role === ""
          ? `已取消 ${member.name} 对 ${name} 的授权`
          : `已授权 ${member.name} 以${ROLE_LABELS[clamp(global, role)]}访问 ${name}`,
    );
  };
  const setActive = (active: boolean) => {
    if (owner) return;
    void run(
      { kind: "status" },
      "status",
      () => client.setMemberActive?.(member.id, active) ?? unsupported(),
      () => (active ? `已恢复 ${member.name}` : `已停用 ${member.name}`),
    );
  };
  const busy = pending !== undefined;
  return (
    <Drawer
      className={settingsDrawerClassName}
      open
      onOpenChange={(next) => {
        // Every way out waits for the write in flight.
        if (!next && !busy) onClose();
      }}
      title={member.name}
      description={`成员 ${member.id}`}
      initialFocus="close"
      actions={
        owner ? undefined : member.status === "active" ? (
          <Button
            aria-haspopup="dialog"
            disabled={busy}
            onClick={() => setConfirming(true)}
          >
            停用
          </Button>
        ) : (
          <Button disabled={busy} onClick={() => setActive(true)}>
            恢复
          </Button>
        )
      }
    >
      <CardDetailLayout className="card-page-drawer">
        <RequestFeedback message={note} />
        <RequestFeedback
          interactive
          pending={busy}
          pendingMessage="正在保存…"
        />
        {error?.at === "status" && (
          <SettingsWarning role="alert">{error.message}</SettingsWarning>
        )}
        <SettingsSection title="概况">
          <SettingsFacts>
            <SettingsFact label="编号">{member.id}</SettingsFact>
            <SettingsFact label="登录名">{member.login ?? "—"}</SettingsFact>
            <SettingsFact label="职位">{member.title || "—"}</SettingsFact>
            <SettingsFact label="状态">
              {member.status === "active" ? "在职" : "已停用"}
            </SettingsFact>
            <SettingsFact label="最近登录">
              {member.last_login_at ? (
                <Time value={member.last_login_at} action="登录" />
              ) : (
                "—"
              )}
            </SettingsFact>
          </SettingsFacts>
        </SettingsSection>
        <SettingsSection title="角色">
          <SettingsRows>
            <SettingsRow
              label="全局角色"
              labelId={roleLabel}
              warning={error?.at === "role" ? error.message : undefined}
            >
              {owner ? (
                <SettingsValue>{ROLE_LABELS.owner}</SettingsValue>
              ) : (
                <SelectControl
                  aria-labelledby={roleLabel}
                  value={shownRole}
                  disabled={busy}
                  onValueChange={changeRole}
                >
                  <option value="member">成员</option>
                  <option value="observer">观察者</option>
                </SelectControl>
              )}
            </SettingsRow>
          </SettingsRows>
        </SettingsSection>
        <SettingsSection title="可访问项目">
          {owner ? (
            <SettingsValue>全部项目</SettingsValue>
          ) : (
            <GrantRows
              projects={projects}
              global={global}
              grants={shownGrants}
              disabled={busy}
              errors={
                error && error.at !== "role" && error.at !== "status"
                  ? { [error.at]: error.message }
                  : {}
              }
              onChange={changeGrant}
            />
          )}
        </SettingsSection>
        <SettingsConfirmDialog
          open={confirming}
          title={`停用 ${member.name}？`}
          description="停用后立即注销该成员的全部会话，未使用的链接作废；之后可以恢复。"
          cancelLabel="取消"
          confirmLabel="停用"
          destructive
          onCancel={() => setConfirming(false)}
          onConfirm={() => {
            setConfirming(false);
            setActive(false);
          }}
        />
      </CardDetailLayout>
    </Drawer>
  );
}

/**
 * Issue one invitation link: the global role, the projects with their roles
 * and how long the link lives. The link is shown once, with a copy button.
 */
function InviteDrawer({
  client,
  projects,
  onClose,
}: {
  client: CardiganClient;
  projects: readonly Project[];
  onClose: () => void;
}) {
  const [role, setRole] = useState<GrantRole>("member");
  const [grants, setGrants] = useState<readonly MemberGrantView[]>([]);
  const [hours, setHours] = useState(DEFAULT_HOURS);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [issued, setIssued] = useState<IssuedMemberInvitationView>();
  const [copied, setCopied] = useState<{ message?: string; error?: string }>(
    {},
  );
  const sending = useRef(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const link = issued ? `${window.location.origin}/invite#${issued.token}` : "";
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(link);
      if (alive.current) setCopied({ message: "已复制邀请链接" });
    } catch {
      if (alive.current)
        setCopied({ error: "无法写入剪贴板，请选中链接后手动复制。" });
    }
  };
  return (
    <Drawer
      className={settingsDrawerClassName}
      open
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
      }}
      title="邀请成员"
      description="邀请成员"
      initialFocus="close"
    >
      <CardDetailLayout className="card-page-drawer">
        {issued ? (
          <>
            <RequestFeedback message={copied.message} error={copied.error} />
            <SettingsSection title="邀请链接">
              <SettingsFacts>
                <SettingsFact label="编号">{issued.id}</SettingsFact>
                <SettingsFact label="角色">
                  {ROLE_LABELS[issued.role]}
                </SettingsFact>
                <SettingsFact label="可访问项目">
                  {issued.grants.length === 0
                    ? "—"
                    : issued.grants
                        .map(
                          (g) =>
                            `${projects.find((p) => p.id === g.project_id)?.name ?? g.project_id}（${ROLE_LABELS[g.role]}）`,
                        )
                        .join("、")}
                </SettingsFact>
                <SettingsFact label="有效期至">
                  <Time value={issued.expires_at} />
                </SettingsFact>
              </SettingsFacts>
              <Input
                readOnly
                aria-label="链接"
                value={link}
                onFocus={(event) => event.currentTarget.select()}
              />
            </SettingsSection>
            <SettingsDialogActions>
              <Button onClick={onClose}>完成</Button>
              <Button variant="primary" onClick={() => void copy()}>
                复制链接
              </Button>
            </SettingsDialogActions>
          </>
        ) : (
          <form
            aria-label="邀请成员"
            onSubmit={async (event) => {
              event.preventDefault();
              if (sending.current) return;
              sending.current = true;
              setBusy(true);
              setError("");
              try {
                const input = {
                  role,
                  grants: grants.map((g) => ({
                    project_id: g.project_id,
                    role: clamp(role, g.role),
                  })),
                  hours,
                };
                const result = await (client.inviteMember?.(input) ??
                  unsupported());
                if (alive.current) setIssued(result);
              } catch (cause) {
                if (alive.current) setError(describeWriteError(cause));
              } finally {
                sending.current = false;
                if (alive.current) setBusy(false);
              }
            }}
          >
            <SettingsDialogFields>
              <fieldset disabled={busy}>
                <legend>角色</legend>
                <ToggleGroup
                  type="multiple"
                  aria-label="角色"
                  value={[role]}
                  onValueChange={(next) => {
                    const value = next.at(-1);
                    if (value === "member" || value === "observer")
                      setRole(value);
                  }}
                >
                  <ToggleGroupItem value="member">成员</ToggleGroupItem>
                  <ToggleGroupItem value="observer">观察者</ToggleGroupItem>
                </ToggleGroup>
              </fieldset>
              <fieldset disabled={busy}>
                <legend>可访问项目</legend>
                <GrantRows
                  projects={projects}
                  global={role}
                  grants={grants}
                  disabled={busy}
                  onChange={(project_id, value) =>
                    setGrants((old) => [
                      ...old.filter((g) => g.project_id !== project_id),
                      ...(value === "" ? [] : [{ project_id, role: value }]),
                    ])
                  }
                />
              </fieldset>
              <label>
                有效期
                <SelectControl
                  value={String(hours)}
                  disabled={busy}
                  onValueChange={(value) => setHours(Number(value))}
                >
                  {LIFETIMES.map(([value, label]) => (
                    <option key={value} value={String(value)}>
                      {label}
                    </option>
                  ))}
                </SelectControl>
              </label>
              {error && <SettingsWarning role="alert">{error}</SettingsWarning>}
            </SettingsDialogFields>
            <RequestFeedback
              interactive
              pending={busy}
              pendingMessage="正在生成邀请链接…"
            />
            <SettingsDialogActions>
              <Button onClick={onClose} disabled={busy}>
                取消
              </Button>
              <Button type="submit" variant="primary" disabled={busy}>
                生成邀请链接
              </Button>
            </SettingsDialogActions>
          </form>
        )}
      </CardDetailLayout>
    </Drawer>
  );
}
