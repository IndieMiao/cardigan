import { PROJECT_TEMPLATE_CHECK_STEPS } from "@cardigan/domain";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  type CardiganClient,
  describeWriteError,
  type ProjectTemplateContent,
  type ProjectTemplateDetail,
  type ProjectTemplateList,
  type ProjectTemplateSourceInput,
  type ProjectTemplateVersionView,
} from "../api.js";
import { Drawer } from "../components/Drawer.js";
import { EmptyState, StatusTag, Time } from "../components/Foundation.js";
import { CardDetailLayout } from "../components/layout/CardDetailLayout.js";
import { DataTableCell } from "../components/layout/DataTableLayout.js";
import {
  SettingsDetails,
  SettingsDialogActions,
  SettingsDialogFields,
  SettingsFact,
  SettingsFacts,
  SettingsField,
  SettingsPanel,
  SettingsSection,
  SettingsTable,
  settingsDrawerClassName,
  useDrawerReturnFocus,
} from "../components/layout/SettingsLayout.js";
import { Menu } from "../components/Menu.js";
import { RequestFeedback } from "../components/RequestFeedback.js";
import { Button } from "../components/ui/button.js";
import { ChevronDownIcon } from "../components/ui/icons.js";
import { Input } from "../components/ui/input.js";
import { SelectControl } from "../components/ui/select-control.js";
import {
  TableBody,
  TableHead,
  TableHeader,
  TableRow,
} from "../components/ui/table.js";
import { Textarea } from "../components/ui/textarea.js";
import { ToggleGroup, ToggleGroupItem } from "../components/ui/toggle-group.js";
import { useDraftLeaveGuard } from "../components/useDraftLeaveGuard.js";
import type { Route } from "../route.js";
import { useResource } from "../useResource.js";
import {
  type DraftField,
  FLOW_VERSIONS,
  fromDraft,
  NUMBER_KEYS,
  originText,
  PREFERENCE_LABELS,
  type ProjectTemplateDraft,
  preferenceText,
  roleLaunch,
  roleSource,
  SWITCH_KEYS,
  toDraft,
} from "./project-template-draft.js";

/**
 * C-1044: 设置 → 高级 → 项目模板. Templates are global and only the
 * administrator's; every write goes through the host functions the CLI
 * (`cardigan project-template`) uses. The look follows the card templates
 * panel: table, detail drawer, edit in the drawer, “更多” for rare actions.
 */

type View =
  | { readonly kind: "detail"; readonly id: string; readonly message?: string }
  | {
      readonly kind: "create";
      readonly source?: { readonly id: string; readonly version: number };
    };

/** A write in flight; a form that is gone never acts on its reply. */
function useWrite() {
  const sending = useRef(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submit = useCallback(
    async <T,>(action: () => Promise<T>): Promise<T | undefined> => {
      if (sending.current) return undefined;
      sending.current = true;
      setBusy(true);
      setError("");
      try {
        const result = await action();
        return alive.current ? result : undefined;
      } catch (cause) {
        if (alive.current) setError(describeWriteError(cause));
        return undefined;
      } finally {
        sending.current = false;
        if (alive.current) setBusy(false);
      }
    },
    [],
  );
  return { busy, error, submit, clear: () => setError("") };
}

const statusLabel = (status: "active" | "inactive") =>
  status === "active" ? "启用" : "停用";

export function ProjectTemplateSettings({
  client,
  projectId,
  revision,
}: {
  client: CardiganClient;
  projectId: string;
  revision: number;
}) {
  const [view, setView] = useState<View>();
  const [refresh, setRefresh] = useState(0);
  const load = useCallback(async (): Promise<ProjectTemplateList> => {
    if (!client.projectTemplates) throw new Error("当前服务不支持项目模板");
    return client.projectTemplates();
  }, [client]);
  const list = useResource(load, revision + refresh);
  const { remember } = useDrawerReturnFocus(view !== undefined);
  const changed = () => setRefresh((n) => n + 1);
  return (
    <SettingsPanel
      id="project-templates"
      tabIndex={-1}
      title="项目模板"
      titleId="project-templates-title"
      help="新建项目时套用的角色、流程偏好、高危路径、卡片模板、检查命令和默认机器。每次保存生成新版本，已建项目不受影响；停用的模板不再用于新建项目。内置模板只能复制。"
      actions={
        <Button
          variant="primary"
          onClick={() => {
            remember();
            setView({ kind: "create" });
          }}
        >
          新建模板
        </Button>
      }
    >
      <RequestFeedback
        {...list}
        retry={list.reload}
        pendingMessage="正在加载项目模板…"
      />
      {list.data && list.data.templates.length === 0 && (
        <EmptyState>没有模板</EmptyState>
      )}
      {list.data && list.data.templates.length > 0 && (
        <SettingsTable aria-label="项目模板">
          <TableHeader>
            <TableRow>
              {["名称", "编号", "来源", "版本", "在用项目", "状态"].map(
                (label) => (
                  <TableHead key={label}>{label}</TableHead>
                ),
              )}
            </TableRow>
          </TableHeader>
          <TableBody>
            {list.data.templates.map((t) => (
              <TableRow key={t.id}>
                <DataTableCell data-record="lead">
                  <Button
                    variant="link"
                    aria-haspopup="dialog"
                    onClick={() => {
                      remember();
                      setView({ kind: "detail", id: t.id });
                    }}
                  >
                    {t.name}
                  </Button>
                </DataTableCell>
                <DataTableCell nowrap data-label="编号">
                  <code>{t.id}</code>
                </DataTableCell>
                <DataTableCell nowrap data-label="来源">
                  {t.builtin ? "内置" : "自建"}
                </DataTableCell>
                <DataTableCell nowrap data-label="版本">
                  v{t.version}
                </DataTableCell>
                <DataTableCell nowrap data-label="在用项目">
                  {t.projects.length} 个
                </DataTableCell>
                <DataTableCell nowrap data-record="aside">
                  <StatusTag status={t.status} label={statusLabel(t.status)} />
                </DataTableCell>
              </TableRow>
            ))}
          </TableBody>
        </SettingsTable>
      )}
      {view?.kind === "create" && (
        <CreateDrawer
          client={client}
          projectId={projectId}
          list={list.data}
          preset={view.source}
          onClose={() => setView(undefined)}
          onCreated={(created, notes) => {
            changed();
            setView({
              kind: "detail",
              id: created.id,
              message: [`已建项目模板 ${created.name}，v1`, ...notes].join(
                "；",
              ),
            });
          }}
        />
      )}
      {view?.kind === "detail" && (
        <DetailDrawer
          key={view.id}
          client={client}
          projectId={projectId}
          list={list.data}
          id={view.id}
          revision={revision + refresh}
          initialMessage={view.message}
          onClose={() => setView(undefined)}
          onChanged={changed}
          onCopy={(source) => setView({ kind: "create", source })}
        />
      )}
    </SettingsPanel>
  );
}

/** Only this panel keeps a draft; any other page asks first. */
const keepsPanel = (projectId: string) => (route: Route) =>
  route.kind === "settings" &&
  route.projectId === projectId &&
  route.filters?.tab === "project-templates";

function CreateDrawer({
  client,
  projectId,
  list,
  preset,
  onClose,
  onCreated,
}: {
  client: CardiganClient;
  projectId: string;
  list: ProjectTemplateList | undefined;
  preset: { readonly id: string; readonly version: number } | undefined;
  onClose: () => void;
  onCreated: (created: ProjectTemplateDetail, notes: readonly string[]) => void;
}) {
  const [kind, setKind] = useState<ProjectTemplateSourceInput["kind"]>(
    preset ? "template" : "blank",
  );
  const templates = list?.templates ?? [];
  const [from, setFrom] = useState(preset?.id ?? templates[0]?.id ?? "");
  const fromSummary = templates.find((t) => t.id === from);
  const [version, setVersion] = useState(
    String(preset?.version ?? fromSummary?.version ?? 1),
  );
  const loadProjects = useCallback(() => client.projects(), [client]);
  const projects = useResource(loadProjects);
  const [project, setProject] = useState(projectId);
  const [id, setId] = useState("");
  const [name, setName] = useState("");
  const write = useWrite();
  const draft = { kind, from, version, project, id, name };
  const initial = useRef(JSON.stringify(draft));
  const dirty = JSON.stringify(draft) !== initial.current;
  const guard = useDraftLeaveGuard(
    dirty,
    projectId,
    "project-template:new",
    () => {},
    "放弃未保存的修改？",
    keepsPanel(projectId),
  );
  const idError =
    id && !/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(id)
      ? "只能含小写字母、数字和短横线"
      : undefined;
  const ready =
    id !== "" &&
    !idError &&
    (kind !== "template" || from !== "") &&
    (kind !== "project" || project !== "");
  const close = () => {
    if (!write.busy) guard.ask(onClose);
  };
  return (
    <Drawer
      className={settingsDrawerClassName}
      open
      onOpenChange={(next) => {
        if (!next) close();
      }}
      title="新建项目模板"
      description="新建项目模板"
      initialFocus="close"
    >
      <CardDetailLayout className="card-page-drawer">
        <form
          aria-label="新建项目模板"
          onSubmit={async (event) => {
            event.preventDefault();
            if (!ready || !client.createProjectTemplate) return;
            const source: ProjectTemplateSourceInput =
              kind === "template"
                ? { kind, id: from, version: Number(version) }
                : kind === "project"
                  ? { kind, project_id: project }
                  : { kind };
            const create = client.createProjectTemplate.bind(client);
            const created = await write.submit(() =>
              create({ id, ...(name.trim() ? { name } : {}), source }),
            );
            if (created) onCreated(created.template, created.notes);
          }}
        >
          <SettingsDialogFields>
            <fieldset disabled={write.busy}>
              <fieldset>
                <legend>来源</legend>
                <ToggleGroup
                  type="multiple"
                  aria-label="来源"
                  value={[kind]}
                  onValueChange={(next) => {
                    const value = next.at(-1);
                    if (
                      value === "blank" ||
                      value === "template" ||
                      value === "project"
                    )
                      setKind(value);
                  }}
                >
                  <ToggleGroupItem value="blank">空白</ToggleGroupItem>
                  <ToggleGroupItem value="template">复制模板</ToggleGroupItem>
                  <ToggleGroupItem value="project">从项目另存</ToggleGroupItem>
                </ToggleGroup>
              </fieldset>
              {kind === "template" && (
                <>
                  <label>
                    复制的模板
                    <SelectControl
                      value={from}
                      onValueChange={(next) => {
                        setFrom(next);
                        const chosen = templates.find((t) => t.id === next);
                        setVersion(String(chosen?.version ?? 1));
                      }}
                    >
                      {templates.map((t) => (
                        <option key={t.id} value={t.id}>
                          {t.name}（{t.id}）
                        </option>
                      ))}
                    </SelectControl>
                  </label>
                  <label>
                    版本
                    <SelectControl value={version} onValueChange={setVersion}>
                      {Array.from(
                        { length: fromSummary?.version ?? 1 },
                        (_, i) => String(i + 1),
                      )
                        .reverse()
                        .map((v) => (
                          <option key={v} value={v}>
                            v{v}
                          </option>
                        ))}
                    </SelectControl>
                  </label>
                </>
              )}
              {kind === "project" && (
                <label>
                  项目
                  <SelectControl value={project} onValueChange={setProject}>
                    {(
                      projects.data ?? [{ id: projectId, name: projectId }]
                    ).map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name || p.id}
                      </option>
                    ))}
                  </SelectControl>
                </label>
              )}
              <SettingsField label="模板编号" error={idError}>
                {({ invalid, describedBy }) => (
                  <Input
                    required
                    value={id}
                    aria-invalid={invalid}
                    aria-describedby={describedBy}
                    onChange={(e) => setId(e.target.value)}
                  />
                )}
              </SettingsField>
              <label>
                模板名称
                <Input value={name} onChange={(e) => setName(e.target.value)} />
              </label>
              <RequestFeedback
                interactive
                pending={write.busy}
                pendingMessage="正在创建模板…"
                error={write.error}
              />
              <SettingsDialogActions>
                <Button onClick={close}>取消</Button>
                <Button type="submit" variant="primary" disabled={!ready}>
                  创建模板
                </Button>
              </SettingsDialogActions>
            </fieldset>
          </SettingsDialogFields>
        </form>
        {guard.dialog}
      </CardDetailLayout>
    </Drawer>
  );
}

function DetailDrawer({
  client,
  projectId,
  list,
  id,
  revision,
  initialMessage,
  onClose,
  onChanged,
  onCopy,
}: {
  client: CardiganClient;
  projectId: string;
  list: ProjectTemplateList | undefined;
  id: string;
  revision: number;
  initialMessage: string | undefined;
  onClose: () => void;
  onChanged: () => void;
  onCopy: (source: { id: string; version: number }) => void;
}) {
  const [saves, setSaves] = useState(0);
  const load = useCallback(async () => {
    if (!client.projectTemplate) throw new Error("当前服务不支持项目模板");
    return client.projectTemplate(id);
  }, [client, id]);
  const detail = useResource(load, revision + saves);
  const data = detail.data;
  const [shownVersion, setShownVersion] = useState<number>();
  const [editing, setEditing] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [message, setMessage] = useState(initialMessage ?? "");
  const write = useWrite();
  const guard = useDraftLeaveGuard(
    editing && dirty,
    projectId,
    `project-template:${id}`,
    () => setDirty(false),
    "放弃未保存的修改？",
    keepsPanel(projectId),
  );
  const close = () => {
    if (!write.busy) guard.ask(onClose);
  };
  const current = data?.versions.at(-1);
  const shown =
    data?.versions.find((v) => v.version === shownVersion) ?? current;
  const saved = (next: ProjectTemplateDetail | undefined, text: string) => {
    if (!next) return;
    setSaves((n) => n + 1);
    setShownVersion(undefined);
    setMessage(text);
    onChanged();
  };
  const toggle = async () => {
    if (!data || !client.setProjectTemplateActive) return;
    const set = client.setProjectTemplateActive.bind(client);
    const active = data.status !== "active";
    setMessage("");
    saved(
      await write.submit(() => set(id, active)),
      active ? "已启用" : "已停用，新建项目时不再出现",
    );
  };
  return (
    <Drawer
      className={settingsDrawerClassName}
      open
      onOpenChange={(next) => {
        if (!next) close();
      }}
      title={data ? `${data.name} · ${data.id}` : `项目模板 ${id}`}
      description={`项目模板 ${id} 详情`}
      initialFocus="close"
      actions={
        data && shown && !editing ? (
          data.builtin ? (
            <Button
              variant="primary"
              aria-haspopup="dialog"
              onClick={() => onCopy({ id, version: shown.version })}
            >
              复制为新模板
            </Button>
          ) : (
            <>
              <Menu
                label="更多项目模板操作"
                trigger={
                  <Button aria-label="更多项目模板操作">
                    更多
                    <ChevronDownIcon aria-hidden="true" />
                  </Button>
                }
                items={[
                  {
                    id: "copy",
                    label: "复制为新模板",
                    onSelect: () => onCopy({ id, version: shown.version }),
                  },
                  {
                    id: "active",
                    label: data.status === "active" ? "停用" : "启用",
                    disabled: write.busy,
                    onSelect: () => void toggle(),
                  },
                ]}
              />
              <Button
                variant="primary"
                disabled={write.busy}
                onClick={() => {
                  setMessage("");
                  write.clear();
                  setEditing(true);
                }}
              >
                编辑
              </Button>
            </>
          )
        ) : undefined
      }
    >
      <CardDetailLayout
        className="card-page-drawer"
        aria-label={`项目模板 ${id}`}
      >
        <RequestFeedback message={message} />
        <RequestFeedback
          {...detail}
          retry={detail.reload}
          pendingMessage="正在加载项目模板…"
        />
        {data && shown && current && editing && (
          <SettingsSection title={`编辑 v${current.version}`}>
            <EditForm
              key={current.version}
              content={current.content}
              list={list}
              busy={write.busy}
              error={write.error}
              onDirtyChange={setDirty}
              onCancel={() =>
                guard.ask(() => {
                  setDirty(false);
                  setEditing(false);
                  write.clear();
                })
              }
              onSubmit={async (content) => {
                if (!client.updateProjectTemplate) return;
                const update = client.updateProjectTemplate.bind(client);
                const next = await write.submit(() =>
                  update(id, content, current.version),
                );
                if (!next) return;
                setDirty(false);
                setEditing(false);
                saved(next, `已保存为 v${next.version}`);
              }}
            />
          </SettingsSection>
        )}
        {data && shown && !editing && (
          <>
            <SettingsSection title="概况">
              <SettingsFacts>
                <SettingsFact label="状态">
                  <StatusTag
                    status={data.status}
                    label={statusLabel(data.status)}
                  />
                </SettingsFact>
                <SettingsFact label="来源">
                  {data.builtin ? "内置，只能复制" : "自建"}
                </SettingsFact>
                <SettingsFact label="版本">v{data.version}</SettingsFact>
                <SettingsFact label="在用项目">
                  {data.projects.length
                    ? `${data.projects.length} 个：${data.projects.join("、")}`
                    : "0 个"}
                </SettingsFact>
              </SettingsFacts>
              {data.versions.length > 1 && (
                <SettingsDialogFields>
                  <label>
                    查看版本
                    <SelectControl
                      value={String(shown.version)}
                      onValueChange={(next) => setShownVersion(Number(next))}
                    >
                      {[...data.versions].reverse().map((v) => (
                        <option key={v.version} value={String(v.version)}>
                          v{v.version} · {originText(v.origin)}
                        </option>
                      ))}
                    </SelectControl>
                  </label>
                </SettingsDialogFields>
              )}
              <RequestFeedback
                interactive
                pending={write.busy}
                pendingMessage="正在保存…"
                error={write.error}
              />
            </SettingsSection>
            <SettingsDetails defaultOpen={shown.version !== data.version}>
              <TemplateContent version={shown} />
              <SettingsSection title="版本历史">
                <SettingsTable aria-label="版本历史">
                  <TableHeader>
                    <TableRow>
                      <TableHead>版本</TableHead>
                      <TableHead>来源</TableHead>
                      <TableHead>时间</TableHead>
                      <TableHead>保存人</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {[...data.versions].reverse().map((v) => (
                      <TableRow
                        key={v.version}
                        current={v.version === shown.version}
                      >
                        <DataTableCell nowrap data-record="lead">
                          v{v.version}
                        </DataTableCell>
                        <DataTableCell data-label="来源">
                          {originText(v.origin)}
                        </DataTableCell>
                        <DataTableCell nowrap data-label="时间">
                          {v.created_at ? <Time value={v.created_at} /> : "—"}
                        </DataTableCell>
                        <DataTableCell nowrap data-record="aside">
                          {v.created_by}
                        </DataTableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </SettingsTable>
              </SettingsSection>
            </SettingsDetails>
          </>
        )}
        {guard.dialog}
      </CardDetailLayout>
    </Drawer>
  );
}

const list = (values: readonly string[]) =>
  values.length ? values.join("、") : "—";

/** One version's content, block by block. */
function TemplateContent({ version }: { version: ProjectTemplateVersionView }) {
  const c = version.content;
  const {
    high_risk_paths: highRisk,
    auto_security_paths: security,
    ...rest
  } = c.preferences;
  const preferences = Object.entries(rest) as [
    keyof typeof PREFERENCE_LABELS,
    unknown,
  ][];
  return (
    <>
      {c.description && (
        <SettingsSection title="说明">
          <p>{c.description}</p>
        </SettingsSection>
      )}
      <SettingsSection title="角色">
        {!c.roles.length ? (
          <p>没有角色</p>
        ) : (
          <SettingsTable aria-label="角色">
            <TableHeader>
              <TableRow>
                <TableHead>角色</TableHead>
                <TableHead>来源</TableHead>
                <TableHead>Harness / 启动配置</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {c.roles.map((role) => (
                <TableRow key={role.role_id}>
                  <DataTableCell nowrap data-record="lead">
                    <code>{role.role_id}</code>
                  </DataTableCell>
                  <DataTableCell nowrap data-label="来源">
                    {roleSource(role)}
                  </DataTableCell>
                  <DataTableCell data-label="Harness / 启动配置">
                    {roleLaunch(role)}
                  </DataTableCell>
                </TableRow>
              ))}
            </TableBody>
          </SettingsTable>
        )}
      </SettingsSection>
      <SettingsSection title="流程偏好">
        {!preferences.length ? (
          <p>没有设置</p>
        ) : (
          <SettingsFacts>
            {preferences.map(([key, value]) => (
              <SettingsFact key={key} label={PREFERENCE_LABELS[key] ?? key}>
                {preferenceText(value)}
              </SettingsFact>
            ))}
          </SettingsFacts>
        )}
      </SettingsSection>
      <SettingsSection title="高危路径">
        <SettingsFacts>
          <SettingsFact label="高危路径">
            {highRisk ? list(highRisk) : "未设"}
          </SettingsFact>
          <SettingsFact label="安全路径">
            {security ? list(security) : "未设"}
          </SettingsFact>
        </SettingsFacts>
      </SettingsSection>
      <SettingsSection title="卡片模板">
        <SettingsFacts>
          <SettingsFact label="人可开">
            {list(c.card_templates.human)}
          </SettingsFact>
          <SettingsFact label="自定义">
            {list(c.card_templates.custom.map((t) => t.id))}
          </SettingsFact>
        </SettingsFacts>
      </SettingsSection>
      <SettingsSection title="检查命令">
        <SettingsFacts>
          {PROJECT_TEMPLATE_CHECK_STEPS.map((step) => (
            <SettingsFact key={step} label={step}>
              <code>{c.check_commands[step]}</code>
            </SettingsFact>
          ))}
        </SettingsFacts>
      </SettingsSection>
      <SettingsSection title="默认机器">
        <p>{list(c.machines)}</p>
      </SettingsSection>
    </>
  );
}

function EditForm({
  content,
  list: templates,
  busy,
  error,
  onDirtyChange,
  onCancel,
  onSubmit,
}: {
  content: ProjectTemplateContent;
  list: ProjectTemplateList | undefined;
  busy: boolean;
  error: string;
  onDirtyChange: (dirty: boolean) => void;
  onCancel: () => void;
  onSubmit: (content: ProjectTemplateContent) => Promise<void>;
}) {
  const [draft, setDraft] = useState<ProjectTemplateDraft>(() =>
    toDraft(content),
  );
  const initial = useRef(JSON.stringify(draft));
  const dirty = JSON.stringify(draft) !== initial.current;
  useEffect(() => onDirtyChange(dirty), [dirty, onDirtyChange]);
  const [shownErrors, setShownErrors] = useState<
    Partial<Record<DraftField, string>>
  >({});
  const patch = (value: Partial<ProjectTemplateDraft>) =>
    setDraft((old) => ({ ...old, ...value }));
  const missing = (templates?.default_roles ?? []).filter(
    (role) => !draft.roles.some((r) => r.role_id === role.role_id),
  );
  const [adding, setAdding] = useState("");
  const toAdd = missing.find((r) => r.role_id === adding) ?? missing[0];
  const harnesses = templates?.harnesses ?? [];
  return (
    <form
      aria-label="编辑项目模板"
      onSubmit={(event) => {
        event.preventDefault();
        if (busy) return;
        const result = fromDraft(draft);
        if (!result.ok) {
          setShownErrors(result.errors);
          return;
        }
        setShownErrors({});
        void onSubmit(result.content);
      }}
    >
      <SettingsDialogFields>
        <fieldset disabled={busy}>
          <fieldset>
            <legend>基本信息</legend>
            <SettingsField label="模板名称" error={shownErrors.name}>
              {({ invalid, describedBy }) => (
                <Input
                  required
                  value={draft.name}
                  aria-invalid={invalid}
                  aria-describedby={describedBy}
                  onChange={(e) => patch({ name: e.target.value })}
                />
              )}
            </SettingsField>
            <label>
              说明
              <Textarea
                rows={2}
                value={draft.description}
                onChange={(e) => patch({ description: e.target.value })}
              />
            </label>
          </fieldset>
          <fieldset>
            <legend>角色</legend>
            {draft.roles.length > 0 && (
              <SettingsTable aria-label="模板角色">
                <TableHeader>
                  <TableRow>
                    <TableHead>角色</TableHead>
                    <TableHead>来源</TableHead>
                    <TableHead>Harness</TableHead>
                    <TableHead>启动配置</TableHead>
                    <TableHead>操作</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {draft.roles.map((role, index) => (
                    <TableRow key={role.role_id}>
                      <DataTableCell data-record="lead">
                        <code>{role.role_id}</code>
                      </DataTableCell>
                      <DataTableCell data-label="来源">
                        {roleSource(role)}
                      </DataTableCell>
                      {role.source === "default_pack" ? (
                        <>
                          <DataTableCell data-label="Harness">
                            <SelectControl
                              aria-label={`${role.role_id} 的 Harness`}
                              value={role.harness}
                              onValueChange={(next) =>
                                patch({
                                  roles: draft.roles.map((r, i) =>
                                    i === index
                                      ? ({
                                          ...role,
                                          harness: next,
                                        } as typeof role)
                                      : r,
                                  ),
                                })
                              }
                            >
                              {harnesses.map((h) => (
                                <option key={h} value={h}>
                                  {h}
                                </option>
                              ))}
                            </SelectControl>
                          </DataTableCell>
                          <DataTableCell data-label="启动配置">
                            <Input
                              aria-label={`${role.role_id} 的启动配置`}
                              value={role.launch_profile_ref}
                              onChange={(e) =>
                                patch({
                                  roles: draft.roles.map((r, i) =>
                                    i === index
                                      ? {
                                          ...role,
                                          launch_profile_ref: e.target.value,
                                        }
                                      : r,
                                  ),
                                })
                              }
                            />
                          </DataTableCell>
                        </>
                      ) : (
                        <>
                          <DataTableCell data-label="Harness">
                            {role.definition.harness}
                          </DataTableCell>
                          <DataTableCell data-label="启动配置">
                            {role.definition.launch_profile_ref}
                          </DataTableCell>
                        </>
                      )}
                      <DataTableCell data-record="aside">
                        <Button
                          variant="ghost"
                          aria-label={`移除角色 ${role.role_id}`}
                          onClick={() =>
                            patch({
                              roles: draft.roles.filter((_, i) => i !== index),
                            })
                          }
                        >
                          移除
                        </Button>
                      </DataTableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </SettingsTable>
            )}
            {toAdd && (
              <>
                <label>
                  添加默认角色
                  <SelectControl
                    value={toAdd.role_id}
                    onValueChange={setAdding}
                  >
                    {missing.map((r) => (
                      <option key={r.role_id} value={r.role_id}>
                        {r.role_id}
                      </option>
                    ))}
                  </SelectControl>
                </label>
                <SettingsDialogActions>
                  <Button
                    onClick={() => {
                      patch({ roles: [...draft.roles, toAdd] });
                      setAdding("");
                    }}
                  >
                    添加角色
                  </Button>
                </SettingsDialogActions>
              </>
            )}
          </fieldset>
          <fieldset>
            <legend>流程偏好</legend>
            <label>
              {PREFERENCE_LABELS.flow_version}
              <SelectControl
                value={draft.flow_version}
                onValueChange={(next) => patch({ flow_version: next })}
              >
                <option value="">不设</option>
                {FLOW_VERSIONS.map((v) => (
                  <option key={v} value={String(v)}>
                    {v}
                  </option>
                ))}
              </SelectControl>
            </label>
            {NUMBER_KEYS.map((key) => (
              <SettingsField
                key={key}
                label={PREFERENCE_LABELS[key]}
                error={shownErrors[key]}
              >
                {({ invalid, describedBy }) => (
                  <Input
                    inputMode="numeric"
                    value={draft.numbers[key]}
                    aria-invalid={invalid}
                    aria-describedby={describedBy}
                    onChange={(e) =>
                      patch({
                        numbers: { ...draft.numbers, [key]: e.target.value },
                      })
                    }
                  />
                )}
              </SettingsField>
            ))}
            {SWITCH_KEYS.map((key) => (
              <label key={key}>
                {PREFERENCE_LABELS[key]}
                <SelectControl
                  value={draft.switches[key]}
                  onValueChange={(next) =>
                    patch({
                      switches: {
                        ...draft.switches,
                        [key]: next as "" | "on" | "off",
                      },
                    })
                  }
                >
                  <option value="">不设</option>
                  <option value="on">开</option>
                  <option value="off">关</option>
                </SelectControl>
              </label>
            ))}
            <SettingsField label="其它偏好（JSON）" error={shownErrors.other}>
              {({ invalid, describedBy }) => (
                <Textarea
                  rows={4}
                  value={draft.other}
                  aria-invalid={invalid}
                  aria-describedby={describedBy}
                  onChange={(e) => patch({ other: e.target.value })}
                />
              )}
            </SettingsField>
          </fieldset>
          <fieldset>
            <legend>高危路径</legend>
            <label>
              高危路径
              <Textarea
                rows={4}
                value={draft.paths.high_risk_paths}
                onChange={(e) =>
                  patch({
                    paths: { ...draft.paths, high_risk_paths: e.target.value },
                  })
                }
              />
            </label>
            <label>
              安全路径
              <Textarea
                rows={3}
                value={draft.paths.auto_security_paths}
                onChange={(e) =>
                  patch({
                    paths: {
                      ...draft.paths,
                      auto_security_paths: e.target.value,
                    },
                  })
                }
              />
            </label>
          </fieldset>
          <fieldset>
            <legend>卡片模板</legend>
            <label>
              人可开的卡片模板
              <Textarea
                rows={2}
                value={draft.human}
                onChange={(e) => patch({ human: e.target.value })}
              />
            </label>
            <SettingsField
              label="自定义卡片模板（JSON）"
              error={shownErrors.custom}
            >
              {({ invalid, describedBy }) => (
                <Textarea
                  rows={3}
                  value={draft.custom}
                  aria-invalid={invalid}
                  aria-describedby={describedBy}
                  onChange={(e) => patch({ custom: e.target.value })}
                />
              )}
            </SettingsField>
          </fieldset>
          <fieldset>
            <legend>检查命令</legend>
            {PROJECT_TEMPLATE_CHECK_STEPS.map((step) => (
              <SettingsField key={step} label={step} error={shownErrors[step]}>
                {({ invalid, describedBy }) => (
                  <Input
                    value={draft.check_commands[step]}
                    aria-invalid={invalid}
                    aria-describedby={describedBy}
                    onChange={(e) =>
                      patch({
                        check_commands: {
                          ...draft.check_commands,
                          [step]: e.target.value,
                        },
                      })
                    }
                  />
                )}
              </SettingsField>
            ))}
          </fieldset>
          <fieldset>
            <legend>默认机器</legend>
            <SettingsField label="机器编号" error={shownErrors.machines}>
              {({ invalid, describedBy }) => (
                <Textarea
                  rows={2}
                  value={draft.machines}
                  aria-invalid={invalid}
                  aria-describedby={describedBy}
                  onChange={(e) => patch({ machines: e.target.value })}
                />
              )}
            </SettingsField>
          </fieldset>
          <RequestFeedback
            interactive
            pending={busy}
            pendingMessage="正在保存…"
            error={error}
          />
          <SettingsDialogActions>
            <Button onClick={onCancel}>取消</Button>
            <Button type="submit" variant="primary" disabled={!dirty}>
              保存为新版本
            </Button>
          </SettingsDialogActions>
        </fieldset>
      </SettingsDialogFields>
    </form>
  );
}
