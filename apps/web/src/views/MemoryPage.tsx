import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FilterSelect } from "../components/FilterSelect.js";
import { EmptyState, StatusTag, Time } from "../components/Foundation.js";
import { GroupedTableBody } from "../components/GroupedTableBody.js";
import {
  DataTableCell,
  DataTableId,
  DataTableLayout,
} from "../components/layout/DataTableLayout.js";
import { PageHeader } from "../components/layout/PageHeader.js";
import { PageStat, PageStats } from "../components/layout/PageStatsLayout.js";
import { useDrawerReturnFocus } from "../components/layout/SettingsLayout.js";
import {
  type MemoryView,
  MemoryViewSwitch,
} from "../components/MemoryViewSwitch.js";
import { PageToolbar } from "../components/PageToolbar.js";
import { RefreshGroup } from "../components/RefreshGroup.js";
import { RequestFeedback } from "../components/RequestFeedback.js";
import { Button } from "../components/ui/button.js";
import { SearchInput } from "../components/ui/input.js";
import { TableHead, TableHeader, TableRow } from "../components/ui/table.js";
import {
  entryStatus,
  httpMemory,
  keyGroup,
  localDate,
  MEMORY_KIND_LABELS,
  MEMORY_LAYER_OPTIONS,
  MEMORY_LOAD_LABELS,
  MEMORY_NEW_ENTRY,
  type MemoryClient,
  type MemoryListItem,
  type MemoryScope,
  memoryMatches,
  usageText,
} from "../memory-api.js";
import { routeHash, useRouteFilters } from "../route.js";
import { useRefreshInterval } from "../useRefreshInterval.js";
import { useResource } from "../useResource.js";
import { appliesText } from "./MemoryDiff.js";
import { MemoryEntryDrawer } from "./MemoryEntryDrawer.js";
import { MemoryPending, pendingCount } from "./MemoryPending.js";
import { MemoryPreview } from "./MemoryPreview.js";

const kindOptions = Object.entries(MEMORY_KIND_LABELS).map(
  ([value, label]) => ({ value, label }),
);
const statusOptions = [
  { value: "active", label: "生效" },
  { value: "pending", label: "待生效" },
  { value: "retired", label: "已作废" },
];

function filterRows(
  entries: readonly MemoryListItem[],
  filters: Readonly<Record<string, string>>,
): MemoryListItem[] {
  const q = filters.q?.trim() ?? "";
  return entries.filter((item) => {
    const shown = item.current;
    const applies = shown?.applies_to;
    return (
      (!filters.kind || item.entry.kind === filters.kind) &&
      (!filters.status || item.entry.status === filters.status) &&
      (!filters.role ||
        (applies !== undefined &&
          (applies.roles.length === 0 ||
            applies.roles.includes(filters.role)))) &&
      (!filters.capability ||
        (applies?.capabilities.includes(filters.capability) ?? false)) &&
      memoryMatches(item, q)
    );
  });
}

const LAYERS: readonly MemoryScope[] = [
  "project",
  "role",
  "global",
  "employee",
];

/**
 * C-885: the project memory page (`#/p/<project>/memory`). 总览 lists every
 * entry grouped by key prefix with filters and search; 待处理 gathers what
 * waits for the owner; an entry opens in a drawer to read, compare versions
 * and edit. The owner's changes take effect at once as new versions.
 *
 * C-883: 总览 switches between the layers (`layer`: project, a role's layer,
 * global, an employee's notes; `ref` picks the role or employee). The list,
 * drawer and edits all address the chosen layer. 预览 merges the four layers
 * for the chosen role (and optionally an employee) like the launch does.
 */
export function MemoryPage({
  projectId,
  client: given,
}: {
  projectId: string;
  client?: MemoryClient;
}) {
  const base = useMemo(
    () => given ?? httpMemory(projectId),
    [given, projectId],
  );
  const [filters, setFilters] = useRouteFilters({
    kind: "memory",
    projectId,
  });
  const view: MemoryView =
    filters.view === "preview" || filters.view === "pending"
      ? filters.view
      : "overview";
  const loadRoles = useCallback(() => base.roles(), [base]);
  const loadLayers = useCallback(() => base.layers(), [base]);
  const [writes, setWrites] = useState(0);
  const roles = useResource(loadRoles);
  const layers = useResource(loadLayers, writes);
  const roleOptions = (roles.data ?? []).map((r) => ({
    value: r.role_id,
    label: r.display_name,
  }));
  const employeeOptions = (layers.data?.employees ?? []).map((e) => ({
    value: e.id,
    label: e.name,
  }));
  const layer: MemoryScope = (LAYERS as readonly string[]).includes(
    filters.layer ?? "",
  )
    ? (filters.layer as MemoryScope)
    : "project";
  const ref =
    layer === "role"
      ? filters.ref || roleOptions[0]?.value || ""
      : layer === "employee"
        ? filters.ref || employeeOptions[0]?.value || ""
        : "";
  // A role or employee layer needs its owner before anything can be read.
  const waitingRef = (layer === "role" || layer === "employee") && !ref;
  const client = useMemo(
    () =>
      layer === "project" ? base : base.layer({ scope: layer, scope_ref: ref }),
    [base, layer, ref],
  );
  const loadList = useCallback(
    () =>
      waitingRef ? Promise.resolve({ entries: [], version: 0 }) : client.list(),
    [client, waitingRef],
  );
  const loadProposals = useCallback(() => base.proposals(), [base]);
  const list = useResource(loadList, writes);
  const proposals = useResource(loadProposals, writes);
  const reload = useCallback(() => {
    list.refresh();
    proposals.refresh();
    layers.refresh();
  }, [list.refresh, proposals.refresh, layers.refresh]);
  const [interval, setRefreshInterval] = useRefreshInterval(
    `cardigan.memory.refresh.${projectId}`,
    list.pending,
    reload,
  );

  // The open entry reloads when a memory event names it (another writer).
  const openKey = filters.entry;
  const entries = list.data?.entries ?? [];
  const openId = entries.find((item) => item.entry.key === openKey)?.entry.id;
  const [entryRefresh, setEntryRefresh] = useState(0);
  const seen = useRef<number | undefined>(undefined);
  const version = list.data?.version;
  useEffect(() => {
    if (version === undefined) return;
    const since = seen.current;
    seen.current = version;
    if (since === undefined || since === version || !openId) return;
    let live = true;
    client.events(since).then(
      ({ events }) => {
        if (live && events.some((e) => e.entry_id === openId))
          setEntryRefresh((n) => n + 1);
      },
      () => {
        if (live) setEntryRefresh((n) => n + 1);
      },
    );
    return () => {
      live = false;
    };
  }, [version, openId, client]);

  const { remember } = useDrawerReturnFocus(openKey !== undefined);
  const openEntry = (key: string) => {
    remember();
    setFilters({ ...filters, entry: key });
  };
  // C-883: a preview row opens its entry in the layer it comes from.
  const openLayerEntry = (key: string, from: MemoryScope) => {
    remember();
    const next: Record<string, string> = { ...filters, entry: key };
    if (from === "project") delete next.layer;
    else next.layer = from;
    if (from === "role") next.ref = previewRole;
    else if (from === "employee") next.ref = filters.employee ?? "";
    else delete next.ref;
    setFilters(next);
  };
  const closeEntry = () => {
    const next = { ...filters };
    delete next.entry;
    setFilters(next);
  };
  const changed = useCallback(() => setWrites((n) => n + 1), []);

  const rows = filterRows(entries, filters);
  const filtered = Boolean(
    filters.kind ||
      filters.status ||
      filters.role ||
      filters.capability ||
      filters.q,
  );
  // Options come from every layer, so the preview can pick role-layer ones.
  const everyEntry = layers.data
    ? [
        ...layers.data.project,
        ...layers.data.role,
        ...layers.data.global,
        ...layers.data.employee,
      ]
    : entries;
  const capabilityOptions = [
    ...new Set(
      everyEntry.flatMap((item) => item.current?.applies_to.capabilities ?? []),
    ),
  ]
    .sort()
    .map((value) => ({ value, label: value }));
  const today = localDate();
  // 待处理 is about the project layer, whichever layer the overview shows.
  const projectEntries =
    layer === "project" ? entries : (layers.data?.project ?? []);
  const waiting = pendingCount(
    proposals.data?.proposals ?? [],
    projectEntries,
    today,
  );
  const tagOptions = [
    ...new Set(
      everyEntry.flatMap((item) => item.current?.applies_to.tags ?? []),
    ),
  ]
    .sort()
    .map((value) => ({ value, label: value }));
  // The preview always shows one role: the chosen one, else the first.
  const previewRole = filters.role || roleOptions[0]?.value || "";
  const select = (
    key: string,
    label: string,
    options: readonly { value: string; label: string }[],
    required = false,
  ) => ({
    key,
    label,
    options,
    render: (value: string, setValue: (value: string) => void) => (
      <FilterSelect
        label={label}
        value={required ? value || previewRole : value}
        options={options}
        onChange={setValue}
        required={required}
      />
    ),
  });
  // C-883: the layer switch and, for a role or employee layer, whose layer.
  const layerField = {
    key: "layer",
    label: "层级",
    render: (value: string, setValue: (value: string) => void) => (
      <FilterSelect
        label="层级"
        value={value || "project"}
        options={MEMORY_LAYER_OPTIONS}
        onChange={(next) => setValue(next === "project" ? "" : next)}
        required
      />
    ),
  };
  const refField =
    layer === "role" || layer === "employee"
      ? [
          {
            key: "ref",
            label: layer === "role" ? "角色" : "员工",
            render: (value: string, setValue: (value: string) => void) => (
              <FilterSelect
                label={layer === "role" ? "角色" : "员工"}
                value={value || ref}
                options={layer === "role" ? roleOptions : employeeOptions}
                onChange={setValue}
                required
              />
            ),
          },
        ]
      : [];
  const search = {
    key: "q",
    label: "搜索",
    grow: true,
    render: (value: string, setValue: (value: string) => void) => (
      <SearchInput
        aria-label="搜索记忆"
        placeholder="搜索键、标题或正文"
        value={value}
        onChange={(event) => setValue(event.target.value)}
      />
    ),
  };
  return (
    <section className="ui-workspace" aria-label="记忆">
      <PageHeader
        title="记忆"
        count={list.data ? entries.length : undefined}
        actions={
          proposals.data && (
            <PageStats aria-label="记忆概览">
              <PageStat
                label="待处理"
                value={waiting}
                href={routeHash({
                  kind: "memory",
                  projectId,
                  filters: { view: "pending" },
                })}
              />
            </PageStats>
          )
        }
        status={
          <Button
            variant="primary"
            aria-haspopup="dialog"
            onClick={() => openEntry(MEMORY_NEW_ENTRY)}
          >
            新建记忆
          </Button>
        }
      />
      <PageToolbar
        fields={
          view === "overview"
            ? [
                layerField,
                ...refField,
                select("kind", "类型", kindOptions),
                select("status", "状态", statusOptions),
                select("role", "角色", roleOptions),
                select("capability", "能力", capabilityOptions),
                search,
              ]
            : view === "preview"
              ? [
                  select("role", "角色", roleOptions, true),
                  select("employee", "员工", employeeOptions),
                  select("capability", "能力", capabilityOptions),
                  select("tag", "标签", tagOptions),
                ]
              : []
        }
        values={filters}
        onChange={(next) => {
          const values: Record<string, string> = {
            ...next,
            view: filters.view ?? "",
          };
          // Another layer: its owner and open entry belong to the old one.
          if ((next.layer ?? "") !== (filters.layer ?? "")) {
            delete values.ref;
            delete values.entry;
          }
          setFilters(values);
        }}
      >
        <RefreshGroup
          interval={interval}
          onIntervalChange={setRefreshInterval}
          pending={list.pending}
          onRefresh={reload}
        />
        <MemoryViewSwitch
          value={view}
          onChange={(next) => {
            setFilters({
              ...filters,
              view: next === "overview" ? "" : next,
            });
          }}
        />
      </PageToolbar>
      <RequestFeedback
        {...list}
        retry={list.reload}
        pendingMessage="正在加载记忆…"
      />
      {view === "overview" && list.data && (
        <>
          {rows.length === 0 && (
            <EmptyState>
              {filtered && entries.length > 0 ? "没有匹配的记忆" : "没有记忆"}
            </EmptyState>
          )}
          {rows.length > 0 && <MemoryTable rows={rows} onOpen={openEntry} />}
        </>
      )}
      {view === "preview" && layers.data && roles.data && (
        <MemoryPreview
          layers={layers.data}
          role={previewRole}
          capability={filters.capability ?? ""}
          tag={filters.tag ?? ""}
          employee={filters.employee ?? ""}
          onOpen={openLayerEntry}
        />
      )}
      {view === "pending" && (
        <MemoryPending
          client={base}
          proposals={proposals}
          entries={projectEntries}
          today={today}
          onOpen={(key) => openLayerEntry(key, "project")}
          onChanged={changed}
        />
      )}
      {openKey !== undefined && (
        <MemoryEntryDrawer
          key={openKey}
          client={client}
          projectId={projectId}
          entryKey={openKey === MEMORY_NEW_ENTRY ? undefined : openKey}
          refresh={entryRefresh}
          onClose={closeEntry}
          onChanged={changed}
          onCreated={(key) => setFilters({ ...filters, entry: key })}
        />
      )}
    </section>
  );
}

function MemoryTable({
  rows,
  onOpen,
}: {
  rows: readonly MemoryListItem[];
  onOpen: (key: string) => void;
}) {
  return (
    <DataTableLayout records label="记忆条目">
      <TableHeader>
        <TableRow>
          <TableHead>键</TableHead>
          <TableHead>标题</TableHead>
          <TableHead>类型</TableHead>
          <TableHead>加载方式</TableHead>
          <TableHead>适用</TableHead>
          <TableHead>版本</TableHead>
          <TableHead>使用</TableHead>
          <TableHead>状态</TableHead>
          <TableHead>更新时间</TableHead>
        </TableRow>
      </TableHeader>
      <GroupedTableBody
        rows={rows}
        groupBy={(item) => keyGroup(item.entry.key)}
        groupName={(group) => (group.id ? `${group.id}/` : "未分组")}
        columns={9}
        countLabel="条"
        renderRow={(item) => {
          const { entry, current } = item;
          const waiting = item.open_proposals;
          return (
            <TableRow key={entry.id}>
              <DataTableCell data-record="lead">
                <Button
                  variant="link"
                  aria-haspopup="dialog"
                  onClick={() => onOpen(entry.key)}
                >
                  <DataTableId>{entry.key}</DataTableId>
                </Button>
              </DataTableCell>
              <DataTableCell data-label="标题">
                {current?.title ?? "—"}
              </DataTableCell>
              <DataTableCell nowrap data-label="类型">
                {MEMORY_KIND_LABELS[entry.kind]}
              </DataTableCell>
              <DataTableCell nowrap data-label="加载方式">
                {current ? MEMORY_LOAD_LABELS[current.load] : "—"}
              </DataTableCell>
              <DataTableCell data-label="适用">
                {current ? appliesText(current.applies_to) : "—"}
              </DataTableCell>
              <DataTableCell nowrap data-label="版本">
                {current ? `r${current.number}` : "—"}
                {waiting > 0 ? `（${waiting} 个待处理）` : ""}
              </DataTableCell>
              <DataTableCell nowrap data-label="使用">
                {usageText(item)}
              </DataTableCell>
              <DataTableCell nowrap data-record="aside">
                <StatusTag {...entryStatus(entry)} />
              </DataTableCell>
              <DataTableCell nowrap data-label="更新时间">
                <Time value={entry.updated_at} />
              </DataTableCell>
            </TableRow>
          );
        }}
      />
    </DataTableLayout>
  );
}
