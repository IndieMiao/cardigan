import {
  MEMORY_LAYER_LABELS,
  type MemoryConflict,
  type MemoryMatchSelection,
  type MemoryPinnedSelection,
  type MemoryScope,
  memoryPinnedLine,
  memoryWorkContext,
  mergeMemoryLists,
  pinnedMemoryFor,
  selectMatchedMemory,
  selectPinnedMemory,
} from "@cardigan/domain";
import { EmptyState, StatusTag } from "../components/Foundation.js";
import { GroupedTableBody } from "../components/GroupedTableBody.js";
import {
  DataTableCell,
  DataTableId,
  DataTableLayout,
} from "../components/layout/DataTableLayout.js";
import {
  SettingsFact,
  SettingsFacts,
  SettingsWarning,
} from "../components/layout/SettingsLayout.js";
import { SummaryBlock } from "../components/layout/SummaryBlockLayout.js";
import { Button } from "../components/ui/button.js";
import { TableHead, TableHeader, TableRow } from "../components/ui/table.js";
import type { MemoryLayers, MemoryListItem } from "../memory-api.js";

export type MemoryPreviewGroup = "pinned" | "matched" | "index" | "overridden";
export interface MemoryPreviewRow {
  readonly group: MemoryPreviewGroup;
  /** C-883: the layer the row's entry comes from. */
  readonly layer: MemoryScope;
  readonly key: string;
  readonly title: string;
  readonly revision: number;
  /** The injected line or summary; empty for index-only entries. */
  readonly text: string;
  /** A pinned entry of the role the launch budget leaves out. */
  readonly cut: boolean;
}
export interface MemoryPreviewResult {
  readonly rows: readonly MemoryPreviewRow[];
  readonly pinned: MemoryPinnedSelection;
  readonly matched: MemoryMatchSelection;
  /** Pinned entries of the role, also those over budget. */
  readonly pinnedAll: number;
  /** Characters all the role's pinned lines would take. */
  readonly pinnedWanted: number;
  /** Active entries with a confirmed current revision. */
  readonly active: number;
  /** C-883: layer conflicts of this role (and employee), for PM. */
  readonly conflicts: readonly MemoryConflict[];
}

const GROUP_LABELS: Record<MemoryPreviewGroup, string> = {
  pinned: "启动常驻",
  matched: "派工命中",
  index: "仅索引",
  overridden: "被覆盖",
};

/**
 * C-885: what one role actually gets from project memory, computed with
 * C-881's own selection on the list the host reads (`listMemory`): pinned
 * summaries at launch within the budget (`selectPinnedMemory`, as
 * `launchProjectMemory`), on_match summaries a work item with the chosen
 * capability and tag hits (`selectMatchedMemory` on `memoryWorkContext`),
 * and the rest of the active entries, reachable only through the index.
 *
 * C-883: with every layer (`MemoryLayers`) the role's layer, the global
 * layer and, when one is chosen, an employee's notes are merged first
 * (`mergeMemoryLists`, as the launch does); entries a more specific layer
 * replaced are listed as 被覆盖 and conflicts are returned for display. A
 * plain list is the project layer alone, as before.
 */
export function memoryPreview(
  source: MemoryLayers | readonly MemoryListItem[],
  role: string,
  capability: string,
  tag: string,
  employee = "",
): MemoryPreviewResult {
  const merge = Array.isArray(source)
    ? mergeMemoryLists({ project: source as readonly MemoryListItem[] })
    : mergeMemoryLists(
        {
          project: (source as MemoryLayers).project,
          role: (source as MemoryLayers).role.filter(
            (item) => item.entry.scope_ref === role,
          ),
          global: (source as MemoryLayers).global,
          ...(employee
            ? {
                employee: (source as MemoryLayers).employee.filter(
                  (item) => item.entry.scope_ref === employee,
                ),
              }
            : {}),
        },
        employee || undefined,
      );
  const items = merge.items;
  const layerOf = (key: string) =>
    items.find((item) => item.key === key)?.layer ?? "project";
  const pinned = selectPinnedMemory(items, role);
  const all = pinnedMemoryFor(items, role);
  const work = memoryWorkContext(role, undefined, {
    requirements: {
      capabilities: capability ? [capability] : [],
      tags: tag ? [tag] : [],
    },
  });
  const matched = selectMatchedMemory(items, work);
  const shown = new Set([
    ...all.map((item) => item.key),
    ...matched.selected.map((s) => s.key),
  ]);
  const rows: MemoryPreviewRow[] = [
    ...all.map((item) => {
      const line = pinned.selected.find((s) => s.key === item.key);
      return {
        group: "pinned" as const,
        layer: item.layer ?? "project",
        key: item.key,
        title: item.title,
        revision: item.revision,
        text: line?.line ?? memoryPinnedLine(item),
        cut: !line,
      };
    }),
    ...matched.selected.map((s) => ({
      group: "matched" as const,
      layer: layerOf(s.key),
      key: s.key,
      title: s.title,
      revision: s.revision,
      text: s.summary,
      cut: false,
    })),
    ...items
      .filter((item) => !shown.has(item.key))
      .map((item) => ({
        group: "index" as const,
        layer: item.layer ?? "project",
        key: item.key,
        title: item.title,
        revision: item.revision,
        text: "",
        cut: false,
      })),
    ...merge.overridden.map((o) => ({
      group: "overridden" as const,
      layer: o.layer,
      key: o.key,
      title: `由${MEMORY_LAYER_LABELS[o.by_layer]}覆盖`,
      revision: o.revision,
      text: "",
      cut: false,
    })),
    // C-884: rules that may contradict both stay loaded: a warning only.
    ...merge.conflicts
      .filter((c) => c.kind !== "rule_contradiction")
      .map((c) => ({
        group: "overridden" as const,
        layer: c.layer,
        key: c.key,
        title: `${MEMORY_LAYER_LABELS[c.against_layer]}同键${c.against_kind === "rule" ? "规则" : "条目"}优先`,
        revision: c.revision,
        text: "",
        cut: false,
      })),
  ];
  return {
    rows,
    pinned,
    matched,
    pinnedAll: all.length,
    pinnedWanted: all.reduce(
      (sum, item) => sum + [...memoryPinnedLine(item)].length,
      0,
    ),
    active: items.length,
    conflicts: merge.conflicts,
  };
}

export function MemoryPreview({
  layers,
  role,
  capability,
  tag,
  employee,
  onOpen,
}: {
  layers: MemoryLayers;
  role: string;
  capability: string;
  tag: string;
  employee: string;
  onOpen: (key: string, layer: MemoryScope) => void;
}) {
  const { rows, pinned, matched, pinnedAll, pinnedWanted, active, conflicts } =
    memoryPreview(layers, role, capability, tag, employee);
  return (
    <>
      <SummaryBlock label="注入预算">
        <SettingsFacts>
          <SettingsFact label="启动注入">
            {pinned.chars} / {pinned.budget.chars} 字，{pinned.selected.length}{" "}
            / {pinned.budget.entries} 条
          </SettingsFact>
          <SettingsFact label="派工命中">
            {matched.selected.length} / {matched.budget.entries} 条
          </SettingsFact>
          <SettingsFact label="生效条目">{active} 条</SettingsFact>
        </SettingsFacts>
        {pinned.omitted > 0 && (
          <SettingsWarning role="alert">
            超出启动预算：常驻摘要共 {pinnedWanted} 字、{pinnedAll} 条，截掉{" "}
            {pinned.omitted} 条
          </SettingsWarning>
        )}
        {matched.omitted > 0 && (
          <SettingsWarning>
            派工命中超出 {matched.budget.entries} 条，截掉 {matched.omitted} 条
          </SettingsWarning>
        )}
        {conflicts.map((c) => (
          <SettingsWarning key={c.line}>{c.line}</SettingsWarning>
        ))}
      </SummaryBlock>
      {rows.length === 0 ? (
        <EmptyState>没有记忆</EmptyState>
      ) : (
        <DataTableLayout records label="角色预览">
          <TableHeader>
            <TableRow>
              <TableHead>键</TableHead>
              <TableHead>层级</TableHead>
              <TableHead>标题</TableHead>
              <TableHead>版本</TableHead>
              <TableHead>注入内容</TableHead>
              <TableHead>状态</TableHead>
            </TableRow>
          </TableHeader>
          <GroupedTableBody
            rows={rows}
            groupBy={(row) => row.group}
            groupName={(group) => GROUP_LABELS[group.id as MemoryPreviewGroup]}
            columns={6}
            countLabel="条"
            renderRow={(row) => (
              <TableRow key={`${row.group}/${row.layer}/${row.key}`}>
                <DataTableCell data-record="lead">
                  <Button
                    variant="link"
                    aria-haspopup="dialog"
                    onClick={() => onOpen(row.key, row.layer)}
                  >
                    <DataTableId>{row.key}</DataTableId>
                  </Button>
                </DataTableCell>
                <DataTableCell nowrap data-label="层级">
                  {MEMORY_LAYER_LABELS[row.layer]}
                </DataTableCell>
                <DataTableCell nowrap data-label="标题">
                  {row.title}
                </DataTableCell>
                <DataTableCell nowrap data-label="版本">
                  r{row.revision}
                </DataTableCell>
                <DataTableCell data-label="注入内容">
                  {row.text || "—"}
                </DataTableCell>
                <DataTableCell nowrap data-record="aside">
                  {row.cut ? (
                    <StatusTag status="failed" label="超出预算" />
                  ) : row.group === "index" || row.group === "overridden" ? (
                    <StatusTag status="superseded" label="不注入" />
                  ) : (
                    <StatusTag status="passed" label="注入" />
                  )}
                </DataTableCell>
              </TableRow>
            )}
          />
        </DataTableLayout>
      )}
    </>
  );
}
