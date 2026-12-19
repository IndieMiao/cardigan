import { useCallback, useEffect, useRef, useState } from "react";
import {
  type CardiganClient,
  describeWriteError,
  type ProjectNewStaffInput,
  type ProjectNewStaffOptions,
  type ProjectNewStepStatus,
  type ProjectNewView,
} from "../api.js";
import { Drawer } from "../components/Drawer.js";
import { EmptyState, StatusTag, Time } from "../components/Foundation.js";
import { CardDetailLayout } from "../components/layout/CardDetailLayout.js";
import { DataTableCell } from "../components/layout/DataTableLayout.js";
import {
  EvidenceEmpty,
  EvidenceList,
  EvidencePicker,
  EvidenceRow,
} from "../components/layout/EvidencePickerLayout.js";
import {
  SettingsDetails,
  SettingsDialogActions,
  SettingsDialogFields,
  SettingsFact,
  SettingsFacts,
  SettingsField,
  SettingsPanel,
  SettingsRow,
  SettingsRows,
  SettingsSection,
  SettingsTable,
  SettingsWarning,
  settingsDrawerClassName,
  useDrawerReturnFocus,
} from "../components/layout/SettingsLayout.js";
import { RequestFeedback } from "../components/RequestFeedback.js";
import { Button } from "../components/ui/button.js";
import { IdBadge } from "../components/ui/id-badge.js";
import { Input } from "../components/ui/input.js";
import { SelectControl } from "../components/ui/select-control.js";
import {
  TableBody,
  TableHead,
  TableHeader,
  TableRow,
} from "../components/ui/table.js";
import { useDraftLeaveGuard } from "../components/useDraftLeaveGuard.js";
import { isHttpLink } from "../link-safety.js";
import type { Route } from "../route.js";
import { useResource } from "../useResource.js";

/**
 * C-1043: 设置 → 高级 → 新建项目. A name (and optionally a repository, a
 * code and a project template) starts `cardigan project new` on the host;
 * the page shows the progress record that command keeps, so leaving the page
 * changes nothing and the terminal sees the same steps. A failed or waiting
 * step is continued with “重试”; when the project being watched is done, the
 * page opens its board. The administrator's only.
 */

/** How often the page rereads while a creation runs (author's default). */
export const PROJECT_NEW_POLL_MS = 2_000;
const DEFAULT_TEMPLATE = "general";

const STEP_STATUS: Record<
  ProjectNewStepStatus,
  { readonly status: string; readonly label: string }
> = {
  done: { status: "done", label: "已完成" },
  running: { status: "running", label: "进行中" },
  failed: { status: "failed", label: "失败" },
  waiting: { status: "snoozed", label: "等待安装" },
  pending: { status: "pending", label: "未开始" },
};

/** The state of a whole creation, as the table and the drawer show it. */
export function projectNewState(record: ProjectNewView): {
  readonly status: string;
  readonly label: string;
} {
  if (record.finished_at !== null) return { status: "done", label: "已建好" };
  const steps = record.steps.map((s) => s.status);
  if (steps.includes("waiting"))
    return { status: "snoozed", label: "等待安装 App" };
  if (record.running) return { status: "running", label: "进行中" };
  if (steps.includes("failed") || record.error !== null)
    return { status: "failed", label: "失败" };
  return { status: "interrupted", label: "已停止" };
}
const doneSteps = (record: ProjectNewView) =>
  record.steps.filter((s) => s.status === "done").length;
const installLink = (url: string | null) =>
  url !== null && isHttpLink(url) && url.startsWith("https://github.com/")
    ? url
    : undefined;

/** The page's choice; seeded with the command's defaults (C-1045). */
type StaffDraft = ProjectNewStaffInput;

function staffDraft(
  options: ProjectNewStaffOptions,
  asked?: ProjectNewView["staff"],
): StaffDraft {
  const seat = (key: ProjectNewStaffOptions["seats"][number]["key"]) => {
    const spec = options.seats.find((s) => s.key === key);
    const given = asked?.[key] ?? null;
    if (given !== null && spec?.candidates.some((c) => c.id === given))
      return given;
    return spec?.selected ?? null;
  };
  const offered = new Set(options.employees.map((e) => e.id));
  return {
    employees:
      asked?.employees != null
        ? asked.employees.filter((id) => offered.has(id))
        : options.employees.filter((e) => e.selected).map((e) => e.id),
    pm_office: seat("pm_office"),
    pm_ops: seat("pm_ops"),
    host_ops: seat("host_ops"),
  };
}

/** The first seat that has candidates but no holder yet. */
function missingSeat(options: ProjectNewStaffOptions, draft: StaffDraft) {
  return options.seats.find(
    (seat) => seat.candidates.length > 0 && draft[seat.key] === null,
  );
}

/** Seat holders, then the employees who join; a checklist like 标记完成's. */
function StaffFields({
  options,
  value,
  onChange,
  disabled = false,
}: {
  options: ProjectNewStaffOptions;
  value: StaffDraft;
  onChange: (next: StaffDraft) => void;
  disabled?: boolean;
}) {
  const all = options.employees.map((e) => e.id);
  const allPicked =
    all.length > 0 && all.every((id) => value.employees.includes(id));
  return (
    <>
      {options.seats.map((seat) => (
        <label key={seat.key}>
          {seat.label}
          <SelectControl
            required={seat.candidates.length > 0}
            disabled={disabled || seat.candidates.length === 0}
            value={value[seat.key] ?? ""}
            onValueChange={(next) =>
              onChange({ ...value, [seat.key]: next || null })
            }
          >
            {seat.candidates.length === 0 ? (
              <option value="">不指定员工</option>
            ) : (
              <>
                {value[seat.key] === null && (
                  <option value="" disabled>
                    请选择
                  </option>
                )}
                {seat.candidates.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.id} {c.name}
                  </option>
                ))}
              </>
            )}
          </SelectControl>
        </label>
      ))}
      <EvidencePicker
        label="员工"
        count={`已选 ${value.employees.length}/${all.length}`}
        actions={
          all.length > 0 && (
            <Button
              variant="ghost"
              disabled={disabled}
              onClick={() =>
                onChange({ ...value, employees: allPicked ? [] : all })
              }
            >
              {allPicked ? "全不选" : "全选"}
            </Button>
          )
        }
      >
        {all.length > 0 ? (
          <EvidenceList label="加进新项目的员工">
            {options.employees.map((e) => (
              <EvidenceRow
                key={e.id}
                checked={value.employees.includes(e.id)}
                disabled={disabled}
                onCheckedChange={(checked) =>
                  onChange({
                    ...value,
                    employees: checked
                      ? all.filter(
                          (id) => id === e.id || value.employees.includes(id),
                        )
                      : value.employees.filter((id) => id !== e.id),
                  })
                }
                name={e.name}
                trailing={<IdBadge id={e.id} />}
              />
            ))}
          </EvidenceList>
        ) : (
          <EvidenceEmpty>没有要加的员工</EvidenceEmpty>
        )}
      </EvidencePicker>
    </>
  );
}

/** Staffing choices for `target`; undefined target loads nothing. */
function useStaffOptions(
  client: CardiganClient,
  target:
    | { readonly template: string }
    | { readonly project: string }
    | undefined,
) {
  const key =
    target === undefined
      ? ""
      : "project" in target
        ? `project:${target.project}`
        : `template:${target.template}`;
  const load = useCallback(async () => {
    if (!key) return undefined;
    if (!client.projectNewStaff) throw new Error("当前服务不支持选员工");
    const [kind, id] = [
      key.slice(0, key.indexOf(":")),
      key.slice(key.indexOf(":") + 1),
    ];
    return client.projectNewStaff(
      kind === "project" ? { project: id } : { template: id },
    );
  }, [client, key]);
  return { target: key, ...useResource(load) };
}

type View =
  | { readonly kind: "create" }
  | { readonly kind: "progress"; readonly project: string };

export function ProjectNewSettings({
  client,
  projectId,
  revision,
  onOpenProject,
}: {
  client: CardiganClient;
  projectId: string;
  revision: number;
  /** Opens a project's board (after the project list knows it). */
  onOpenProject?: ((project: string) => void) | undefined;
}) {
  const [view, setView] = useState<View>();
  const [tick, setTick] = useState(0);
  const load = useCallback(async () => {
    if (!client.projectNewList) throw new Error("当前服务不支持新建项目");
    return client.projectNewList();
  }, [client]);
  const list = useResource(load, revision + tick);
  const records = [...(list.data?.projects ?? [])].reverse();
  const running = records.some((r) => r.running);
  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(
      () => setTick((n) => n + 1),
      PROJECT_NEW_POLL_MS,
    );
    return () => window.clearInterval(timer);
  }, [running]);
  const { remember } = useDrawerReturnFocus(view !== undefined);
  const shown =
    view?.kind === "progress"
      ? records.find((r) => r.project === view.project)
      : undefined;
  return (
    <SettingsPanel
      id="project-new"
      tabIndex={-1}
      title="新建项目"
      titleId="project-new-title"
      help="填项目名就能建：不填仓库地址时在主机 gh 登录的账号下新建同名私有仓库，不填代号时自动生成，项目模板默认“通用”。员工和 PM Office、PM Ops、主机运维按与命令行相同的规则预选，可以改。依次建项目、套用模板、建或接仓库、等 GitHub App 覆盖仓库、克隆并登记、写合并闸门、给选中的员工加上本项目、建并启动常驻 PM 和主机运维、建开工需求卡、跑 project doctor。某一步失败时写明原因，点“重试”从这一步接着做；离开页面不影响进行中的步骤。与终端的 cardigan project new 共用同一流程和进度记录。"
      actions={
        <Button
          variant="primary"
          aria-haspopup="dialog"
          onClick={() => {
            remember();
            setView({ kind: "create" });
          }}
        >
          新建项目
        </Button>
      }
    >
      <RequestFeedback
        {...list}
        retry={list.reload}
        pendingMessage="正在加载新建记录…"
      />
      {list.data && records.length === 0 && (
        <EmptyState>没有新建记录</EmptyState>
      )}
      {records.length > 0 && (
        <SettingsTable aria-label="新建记录">
          <TableHeader>
            <TableRow>
              {["项目名", "编号", "代号", "进度", "状态"].map((label) => (
                <TableHead key={label}>{label}</TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {records.map((record) => {
              const state = projectNewState(record);
              return (
                <TableRow key={record.project}>
                  <DataTableCell data-record="lead">
                    <Button
                      variant="link"
                      aria-haspopup="dialog"
                      onClick={() => {
                        remember();
                        setView({ kind: "progress", project: record.project });
                      }}
                    >
                      {record.name}
                    </Button>
                  </DataTableCell>
                  <DataTableCell nowrap data-label="编号">
                    <code>{record.project}</code>
                  </DataTableCell>
                  <DataTableCell nowrap data-label="代号">
                    {record.code}
                  </DataTableCell>
                  <DataTableCell nowrap data-label="进度">
                    {doneSteps(record)}/{record.steps.length}
                  </DataTableCell>
                  <DataTableCell nowrap data-record="aside">
                    <StatusTag status={state.status} label={state.label} />
                  </DataTableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </SettingsTable>
      )}
      {view?.kind === "create" && (
        <CreateDrawer
          client={client}
          projectId={projectId}
          onClose={() => setView(undefined)}
          onCreated={(record) => {
            setTick((n) => n + 1);
            setView({ kind: "progress", project: record.project });
          }}
        />
      )}
      {view?.kind === "progress" && (
        <ProgressDrawer
          key={view.project}
          client={client}
          project={view.project}
          record={shown}
          onClose={() => setView(undefined)}
          onChanged={() => setTick((n) => n + 1)}
          onOpenProject={onOpenProject}
        />
      )}
    </SettingsPanel>
  );
}

/** Only this panel keeps the form; any other page asks first. */
const keepsPanel = (projectId: string) => (route: Route) =>
  route.kind === "settings" &&
  route.projectId === projectId &&
  route.filters?.tab === "project-new";

function CreateDrawer({
  client,
  projectId,
  onClose,
  onCreated,
}: {
  client: CardiganClient;
  projectId: string;
  onClose: () => void;
  onCreated: (record: ProjectNewView) => void;
}) {
  const loadChoices = useCallback(async () => {
    if (!client.projectTemplateChoices)
      throw new Error("当前服务不支持项目模板");
    return client.projectTemplateChoices();
  }, [client]);
  const choices = useResource(loadChoices);
  const templates = choices.data?.templates ?? [];
  const [name, setName] = useState("");
  const [repo, setRepo] = useState("");
  const [code, setCode] = useState("");
  const [template, setTemplate] = useState("");
  const chosen =
    template ||
    (templates.some((t) => t.id === DEFAULT_TEMPLATE)
      ? DEFAULT_TEMPLATE
      : (templates[0]?.id ?? ""));
  const staffOptions = useStaffOptions(
    client,
    chosen ? { template: chosen } : undefined,
  );
  // A new template offers other people: start again from its defaults.
  const [staff, setStaff] = useState<{
    readonly key: string;
    readonly draft: StaffDraft;
    readonly touched: boolean;
  }>();
  const options = staffOptions.data;
  useEffect(() => {
    if (!options) return;
    setStaff((old) =>
      old?.key === staffOptions.target
        ? old
        : {
            key: staffOptions.target,
            draft: staffDraft(options),
            touched: false,
          },
    );
  }, [options, staffOptions.target]);
  const draft = staff?.key === staffOptions.target ? staff.draft : undefined;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const sending = useRef(false);
  const alive = useRef(true);
  useEffect(
    () => () => {
      alive.current = false;
    },
    [],
  );
  const dirty = Boolean(name || repo || code || template || staff?.touched);
  const guard = useDraftLeaveGuard(
    dirty && !busy,
    projectId,
    "project-new:create",
    () => {},
    "放弃填写的内容？",
    keepsPanel(projectId),
  );
  const codeError =
    code && !/^[A-Z][A-Z0-9]{2,3}$/u.test(code.trim())
      ? "3～4 位大写字母或数字，以字母开头"
      : undefined;
  const ready =
    name.trim() !== "" &&
    !codeError &&
    chosen !== "" &&
    options !== undefined &&
    draft !== undefined &&
    !busy;
  const close = () => {
    if (!busy) guard.ask(onClose);
  };
  return (
    <Drawer
      className={settingsDrawerClassName}
      open
      onOpenChange={(next) => {
        if (!next) close();
      }}
      title="新建项目"
      description="新建项目"
      initialFocus="close"
    >
      <CardDetailLayout className="card-page-drawer">
        <form
          aria-label="新建项目"
          onSubmit={async (event) => {
            event.preventDefault();
            if (!ready || sending.current || !client.createProjectNew) return;
            const missing = missingSeat(options, draft);
            if (missing) {
              setError(`请选择${missing.label}`);
              return;
            }
            sending.current = true;
            setBusy(true);
            setError("");
            const create = client.createProjectNew.bind(client);
            try {
              const created = await create({
                name: name.trim(),
                ...(repo.trim() ? { repo_url: repo.trim() } : {}),
                ...(code.trim() ? { code: code.trim() } : {}),
                template: chosen,
                staff: draft,
              });
              if (alive.current) onCreated(created.project);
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
              <label>
                项目名
                <Input
                  required
                  maxLength={80}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
              </label>
              <label>
                仓库地址（可选）
                <Input
                  value={repo}
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(e) => setRepo(e.target.value)}
                />
              </label>
              <SettingsField label="代号（可选）" error={codeError}>
                {({ invalid, describedBy }) => (
                  <Input
                    value={code}
                    autoComplete="off"
                    spellCheck={false}
                    maxLength={4}
                    aria-invalid={invalid}
                    aria-describedby={describedBy}
                    onChange={(e) => setCode(e.target.value.toUpperCase())}
                  />
                )}
              </SettingsField>
              <label>
                项目模板
                <SelectControl value={chosen} onValueChange={setTemplate}>
                  {templates.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name}
                    </option>
                  ))}
                </SelectControl>
              </label>
              <RequestFeedback
                {...choices}
                retry={choices.reload}
                pendingMessage="正在加载项目模板…"
              />
            </fieldset>
            {/* Outside the fieldset: the checklist keeps its own frame. */}
            {options && draft && (
              <StaffFields
                options={options}
                value={draft}
                disabled={busy}
                onChange={(next) =>
                  setStaff({
                    key: staffOptions.target,
                    draft: next,
                    touched: true,
                  })
                }
              />
            )}
            <RequestFeedback
              {...staffOptions}
              retry={staffOptions.reload}
              pendingMessage="正在加载员工…"
            />
            <RequestFeedback
              interactive
              pending={busy}
              pendingMessage="正在开始新建…"
              error={error}
            />
            <SettingsDialogActions>
              <Button disabled={busy} onClick={close}>
                取消
              </Button>
              <Button type="submit" variant="emphasis" disabled={!ready}>
                创建
              </Button>
            </SettingsDialogActions>
          </SettingsDialogFields>
        </form>
        {guard.dialog}
      </CardDetailLayout>
    </Drawer>
  );
}

function ProgressDrawer({
  client,
  project,
  record,
  onClose,
  onChanged,
  onOpenProject,
}: {
  client: CardiganClient;
  project: string;
  record: ProjectNewView | undefined;
  onClose: () => void;
  onChanged: () => void;
  onOpenProject: ((project: string) => void) | undefined;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const sending = useRef(false);
  const alive = useRef(true);
  useEffect(
    () => () => {
      alive.current = false;
    },
    [],
  );
  // A project seen unfinished here and then done opens its board.
  const watched = useRef(false);
  const finished = record?.finished_at != null;
  useEffect(() => {
    if (!record) return;
    if (!finished) watched.current = true;
    else if (watched.current) {
      watched.current = false;
      onOpenProject?.(record.project);
    }
  }, [record, finished, onOpenProject]);
  // Until step 8 chose for good, a retry may still change the staffing.
  const choosing =
    record !== undefined &&
    record.finished_at === null &&
    !record.running &&
    !record.staff.recorded;
  const staffOptions = useStaffOptions(
    client,
    choosing ? { project } : undefined,
  );
  const options = choosing ? staffOptions.data : undefined;
  const [draft, setDraft] = useState<StaffDraft>();
  useEffect(() => {
    if (options && record)
      setDraft((old) => old ?? staffDraft(options, record.staff));
  }, [options, record]);
  const retry = async () => {
    if (sending.current || !client.retryProjectNew) return;
    const missing = options && draft ? missingSeat(options, draft) : undefined;
    if (missing) {
      setError(`请选择${missing.label}`);
      return;
    }
    sending.current = true;
    setBusy(true);
    setError("");
    const run = client.retryProjectNew.bind(client);
    try {
      await run(project, options && draft ? draft : undefined);
      if (alive.current) onChanged();
    } catch (cause) {
      if (alive.current) setError(describeWriteError(cause));
      onChanged();
    } finally {
      sending.current = false;
      if (alive.current) setBusy(false);
    }
  };
  const state = record ? projectNewState(record) : undefined;
  const link = installLink(record?.install_url ?? null);
  return (
    <Drawer
      className={settingsDrawerClassName}
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title={record ? `${record.name} · ${record.project}` : `新建 ${project}`}
      description={`新建项目 ${project} 的进度`}
      initialFocus="close"
      actions={
        record && finished ? (
          onOpenProject && (
            <Button
              variant="primary"
              onClick={() => onOpenProject(record.project)}
            >
              打开看板
            </Button>
          )
        ) : record && !record.running ? (
          <Button
            variant="primary"
            aria-disabled={busy || undefined}
            onClick={() => void retry()}
          >
            重试
          </Button>
        ) : undefined
      }
    >
      <CardDetailLayout className="card-page-drawer">
        {!record && <EmptyState>没有这条新建记录</EmptyState>}
        {record && state && (
          <>
            <SettingsSection title="概况">
              <SettingsFacts>
                <SettingsFact label="状态">
                  <StatusTag status={state.status} label={state.label} />
                </SettingsFact>
                <SettingsFact label="进度">
                  {doneSteps(record)}/{record.steps.length}
                </SettingsFact>
              </SettingsFacts>
              {record.error && !record.running && (
                <SettingsWarning>{record.error}</SettingsWarning>
              )}
            </SettingsSection>
            <RequestFeedback
              interactive
              pending={busy}
              pendingMessage="正在重试…"
              error={error}
            />
            {options && draft && (
              <SettingsSection title="员工与常驻">
                <SettingsDialogFields>
                  <StaffFields
                    options={options}
                    value={draft}
                    disabled={busy}
                    onChange={setDraft}
                  />
                </SettingsDialogFields>
              </SettingsSection>
            )}
            {choosing && (
              <RequestFeedback
                {...staffOptions}
                retry={staffOptions.reload}
                pendingMessage="正在加载员工…"
              />
            )}
            <SettingsSection title="步骤">
              <SettingsRows>
                {record.steps.map((step) => {
                  const shown = STEP_STATUS[step.status];
                  return (
                    <SettingsRow
                      key={step.key}
                      label={step.label}
                      description={
                        step.status === "pending"
                          ? undefined
                          : (step.message ?? undefined)
                      }
                      status={
                        <StatusTag status={shown.status} label={shown.label} />
                      }
                    >
                      {step.status === "waiting" && link && (
                        <Button
                          onClick={() =>
                            window.open(link, "_blank", "noopener,noreferrer")
                          }
                        >
                          安装 GitHub App
                        </Button>
                      )}
                    </SettingsRow>
                  );
                })}
              </SettingsRows>
            </SettingsSection>
            <SettingsDetails>
              <SettingsFacts>
                <SettingsFact label="编号">
                  <code>{record.project}</code>
                </SettingsFact>
                <SettingsFact label="代号">{record.code}</SettingsFact>
                <SettingsFact label="仓库地址">
                  {record.repo_url ?? "新建私有仓库"}
                </SettingsFact>
                <SettingsFact label="项目模板">
                  {record.template ?? record.from ?? "—"}
                </SettingsFact>
                <SettingsFact label="开始">
                  <Time value={record.created_at} />
                </SettingsFact>
                <SettingsFact label="最近更新">
                  <Time value={record.updated_at} />
                </SettingsFact>
              </SettingsFacts>
            </SettingsDetails>
          </>
        )}
      </CardDetailLayout>
    </Drawer>
  );
}
