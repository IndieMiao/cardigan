import { PROJECT_GROUP_NAME_PATTERN } from "@cardigan/domain";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  type CardiganClient,
  describeWriteError,
  type ProjectGroupsView,
} from "../api.js";
import { Drawer } from "../components/Drawer.js";
import { EmptyState, Time } from "../components/Foundation.js";
import { CardDetailLayout } from "../components/layout/CardDetailLayout.js";
import { DataTableCell } from "../components/layout/DataTableLayout.js";
import {
  SettingsConfirmDialog,
  SettingsDialogActions,
  SettingsDialogFields,
  SettingsDrawerFeedback,
  SettingsField,
  SettingsPanel,
  SettingsTable,
  settingsDrawerClassName,
  useDrawerReturnFocus,
} from "../components/layout/SettingsLayout.js";
import { Menu } from "../components/Menu.js";
import { RequestFeedback } from "../components/RequestFeedback.js";
import { Button } from "../components/ui/button.js";
import { Checkbox } from "../components/ui/checkbox.js";
import { ChevronDownIcon } from "../components/ui/icons.js";
import { Input } from "../components/ui/input.js";
import {
  TableBody,
  TableHead,
  TableHeader,
  TableRow,
} from "../components/ui/table.js";
import { useDraftLeaveGuard } from "../components/useDraftLeaveGuard.js";
import type { Route } from "../route.js";
import { useResource } from "../useResource.js";

/**
 * C-1110 (C-1109 方案 B): 设置 → 高级 → 项目组. Groups are global and only
 * the administrator's (C-1106: `GET/PUT/DELETE /api/project-groups`). Each
 * group opens in a drawer; ticking projects and “保存” is one write, and
 * the list and the project switcher then show what the server returned.
 */

const projectName = (p: { name: string; code: string | null }) =>
  p.code ? `${p.name}（${p.code}）` : p.name;

type View = { readonly kind: "edit"; readonly name: string } | { kind: "new" };

/** Only this panel keeps a draft; any other page asks first. */
const keepsPanel = (projectId: string) => (route: Route) =>
  route.kind === "settings" &&
  route.projectId === projectId &&
  route.filters?.tab === "project-groups";

export function ProjectGroupsSettings({
  client,
  projectId,
  onSaved,
}: {
  client: CardiganClient;
  projectId: string;
  /** The server's answer to a save, for the project switcher. */
  onSaved?: ((view: ProjectGroupsView) => void) | undefined;
}) {
  const [view, setView] = useState<View>();
  const load = useCallback(async (): Promise<ProjectGroupsView> => {
    if (!client.projectGroups) throw new Error("当前服务不支持项目组");
    return client.projectGroups();
  }, [client]);
  const list = useResource(load);
  const { remember } = useDrawerReturnFocus(view !== undefined);
  const saved = (next: ProjectGroupsView) => {
    list.replace(next);
    // A read still running from before the save is followed by a newer one.
    list.refresh();
    onSaved?.(next);
    setView(undefined);
  };
  return (
    <SettingsPanel
      id="project-groups"
      tabIndex={-1}
      title="项目组"
      titleId="project-groups-title"
      help="同组项目的常驻 PM 可以只读对方的卡、登记跨项目关联并在对方卡上留话；项目切换器把同组项目排在一起。一个项目只能在一个组里，一个组至少两个项目。"
      actions={
        <Button
          variant="primary"
          disabled={!list.data}
          onClick={() => {
            remember();
            setView({ kind: "new" });
          }}
        >
          新建项目组
        </Button>
      }
    >
      <RequestFeedback
        {...list}
        retry={list.reload}
        pendingMessage="正在加载项目组…"
      />
      {list.data && list.data.groups.length === 0 && (
        <EmptyState>没有项目组</EmptyState>
      )}
      {list.data && list.data.groups.length > 0 && (
        <SettingsTable aria-label="项目组">
          <TableHeader>
            <TableRow>
              {["组名", "项目", "更新时间"].map((label) => (
                <TableHead key={label}>{label}</TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {list.data.groups.map((group) => (
              <TableRow key={group.name}>
                <DataTableCell data-record="lead">
                  <Button
                    variant="link"
                    aria-haspopup="dialog"
                    onClick={() => {
                      remember();
                      setView({ kind: "edit", name: group.name });
                    }}
                  >
                    {group.name}
                  </Button>
                </DataTableCell>
                <DataTableCell data-label="项目">
                  {group.projects.map(projectName).join("、")}
                </DataTableCell>
                <DataTableCell nowrap data-label="更新时间" data-record="aside">
                  <Time value={group.updated_at} />
                </DataTableCell>
              </TableRow>
            ))}
          </TableBody>
        </SettingsTable>
      )}
      {view && list.data && (
        <GroupDrawer
          key={view.kind === "edit" ? `edit:${view.name}` : "new"}
          client={client}
          projectId={projectId}
          groups={list.data}
          name={view.kind === "edit" ? view.name : undefined}
          onClose={() => setView(undefined)}
          onSaved={saved}
          // The table shows the server's groups again; the draft stays.
          onFailed={list.refresh}
        />
      )}
    </SettingsPanel>
  );
}

function GroupDrawer({
  client,
  projectId,
  groups,
  name: editing,
  onClose,
  onSaved,
  onFailed,
}: {
  client: CardiganClient;
  projectId: string;
  groups: ProjectGroupsView;
  /** The group being changed; undefined for a new one. */
  name: string | undefined;
  onClose: () => void;
  onSaved: (view: ProjectGroupsView) => void;
  onFailed: () => void;
}) {
  const current = groups.groups.find((g) => g.name === editing);
  const initial = useRef({
    name: editing ?? "",
    projects: (current?.projects ?? []).map((p) => p.id),
  });
  const [name, setName] = useState(initial.current.name);
  const [picked, setPicked] = useState<readonly string[]>(
    initial.current.projects,
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [confirmClear, setConfirmClear] = useState(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const dirty =
    name !== initial.current.name ||
    [...picked].sort().join() !== [...initial.current.projects].sort().join();
  const guard = useDraftLeaveGuard(
    dirty,
    projectId,
    `project-group:${editing ?? "new"}`,
    () => {},
    "放弃未保存的修改？",
    keepsPanel(projectId),
  );
  const trimmed = name.trim();
  const nameError =
    editing !== undefined || trimmed === ""
      ? undefined
      : !PROJECT_GROUP_NAME_PATTERN.test(trimmed)
        ? "组名只能含字母、数字和 . _ -，以字母或数字开头，最长 32 个字符"
        : groups.groups.some((g) => g.name === trimmed)
          ? "已有同名项目组"
          : undefined;
  const ready =
    dirty && trimmed !== "" && nameError === undefined && picked.length >= 2;
  const close = () => {
    if (!busy) guard.ask(onClose);
  };
  /** One write; the drawer stays open with the reason when it fails. */
  const send = async (write: () => Promise<ProjectGroupsView>) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const next = await write();
      if (alive.current) onSaved(next);
    } catch (cause) {
      if (alive.current) setError(describeWriteError(cause));
      onFailed();
    } finally {
      if (alive.current) setBusy(false);
    }
  };
  const save = () => {
    if (!ready || !client.setProjectGroup) return;
    const set = client.setProjectGroup.bind(client);
    // Keep the list's order (the switcher's), not the order of the ticks.
    const order = groups.projects.map((p) => p.id);
    const projects = [...picked].sort(
      (a, b) => order.indexOf(a) - order.indexOf(b),
    );
    void send(() => set(trimmed, projects));
  };
  const clear = () => {
    setConfirmClear(false);
    if (editing === undefined || !client.clearProjectGroup) return;
    const remove = client.clearProjectGroup.bind(client);
    void send(() => remove(editing));
  };
  return (
    <Drawer
      className={settingsDrawerClassName}
      open
      onOpenChange={(next) => {
        if (!next) close();
      }}
      title={editing === undefined ? "新建项目组" : `项目组 ${editing}`}
      description={editing === undefined ? "新建项目组" : `项目组 ${editing}`}
      initialFocus="close"
      actions={
        editing !== undefined && client.clearProjectGroup ? (
          <Menu
            label="更多项目组操作"
            trigger={
              <Button aria-label="更多项目组操作" disabled={busy}>
                更多
                <ChevronDownIcon aria-hidden="true" />
              </Button>
            }
            items={[
              {
                id: "clear",
                label: "解散项目组",
                disabled: busy,
                onSelect: () => setConfirmClear(true),
              },
            ]}
          />
        ) : undefined
      }
    >
      <CardDetailLayout className="card-page-drawer">
        <form
          aria-label={
            editing === undefined ? "新建项目组" : `项目组 ${editing}`
          }
          onSubmit={(event) => {
            event.preventDefault();
            save();
          }}
        >
          <SettingsDialogFields>
            <fieldset disabled={busy}>
              {editing === undefined && (
                <SettingsField label="组名" error={nameError}>
                  {({ invalid, describedBy }) => (
                    <Input
                      required
                      value={name}
                      aria-invalid={invalid}
                      aria-describedby={describedBy}
                      onChange={(e) => setName(e.target.value)}
                    />
                  )}
                </SettingsField>
              )}
              <fieldset>
                <legend>项目</legend>
                <div data-choices="">
                  {groups.projects.map((project) => {
                    // C-1106: a project in another group must leave it first.
                    const elsewhere =
                      project.group !== null && project.group !== editing
                        ? project.group
                        : undefined;
                    return (
                      <label key={project.id}>
                        <Checkbox
                          checked={picked.includes(project.id)}
                          disabled={elsewhere !== undefined}
                          onCheckedChange={(checked) =>
                            setPicked((now) =>
                              checked === true
                                ? [...now, project.id]
                                : now.filter((id) => id !== project.id),
                            )
                          }
                        />
                        {elsewhere === undefined
                          ? projectName(project)
                          : `${projectName(project)} · ${elsewhere} 组`}
                      </label>
                    );
                  })}
                </div>
              </fieldset>
              {/* The reason stays here, under the projects it concerns. */}
              <SettingsDrawerFeedback>
                <RequestFeedback
                  interactive
                  pending={busy}
                  pendingMessage="正在保存项目组…"
                  error={error}
                />
              </SettingsDrawerFeedback>
              <SettingsDialogActions>
                <Button onClick={close}>取消</Button>
                <Button
                  type="submit"
                  variant="emphasis"
                  aria-disabled={!ready || undefined}
                >
                  保存
                </Button>
              </SettingsDialogActions>
            </fieldset>
          </SettingsDialogFields>
        </form>
        {guard.dialog}
        <SettingsConfirmDialog
          open={confirmClear}
          title={`解散项目组 ${editing ?? ""}？`}
          description="解散后这些项目不再同组：常驻 PM 不能再只读对方的卡，已登记的跨项目关联保留但不再通知。"
          describe={false}
          cancelLabel="取消"
          confirmLabel="解散"
          destructive
          onCancel={() => setConfirmClear(false)}
          onConfirm={clear}
        />
      </CardDetailLayout>
    </Drawer>
  );
}
