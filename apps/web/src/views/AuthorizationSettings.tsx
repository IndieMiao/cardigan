import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { CardiganClient, PreferencesView } from "../api.js";
import { StatusTag } from "../components/Foundation.js";
import {
  SettingsCheckRow,
  SettingsGroup,
} from "../components/layout/SettingsLayout.js";
import {
  RequestFeedback,
  useFeedbackVisible,
} from "../components/RequestFeedback.js";
import { Button } from "../components/ui/button.js";
import { Checkbox } from "../components/ui/checkbox.js";
import { useDraftLeaveGuard } from "../components/useDraftLeaveGuard.js";
import { categoryLabels, defaultDelegation } from "../decision-labels.js";
import type { Route } from "../route.js";
import { useNotice, useSettingWrite } from "./useSettingWrite.js";

/**
 * One thing the human may hand to PM or the system. Checked means PM (or the
 * system) handles it. Each line keeps its own write and audit (C-1035): the
 * checklist only batches when they are sent.
 */
interface AuthorizationItem {
  id: string;
  label: string;
  enabled: boolean;
  /** Current state when checked / unchecked. */
  on: string;
  off: string;
  help?: string;
  failure: (next: boolean) => string;
  write: (next: boolean, key: string) => Promise<void>;
}

/** Default-delegated categories first, then the ones only the human opens. */
const standing = Object.keys(categoryLabels).filter(
  (category) => defaultDelegation[category],
);
const humanCategories = [
  ...Object.keys(categoryLabels).filter((c) => !defaultDelegation[c]),
  "sensitive",
];
const categoryLabel = (category: string) =>
  category === "sensitive"
    ? "人标记的敏感卡"
    : (categoryLabels[category] ?? "");

export function authorizationItems(
  data: PreferencesView,
  client: CardiganClient,
  projectId: string,
): AuthorizationItem[] {
  const delegation = (category: string): AuthorizationItem => {
    const label = categoryLabel(category);
    return {
      id: label,
      label,
      enabled:
        data.decision_delegation?.[category] ??
        defaultDelegation[category] ??
        false,
      on: "由 PM 代拍",
      off: "由人拍板",
      failure: (next) =>
        next ? `未能开启“${label}”授权` : `未能撤销“${label}”授权`,
      write: (next, key) =>
        client.setDelegation(projectId, category, next, key),
    };
  };
  return [
    ...standing.map(delegation),
    {
      id: "合并由 PM 代确认",
      label: "合并由 PM 代确认",
      enabled: data.pm_merge_confirmation !== false,
      on: "由 PM 代确认",
      off: "由人确认",
      help: "PM 只在合并检查、全部验证通过且没有待修问题时确认合并。默认勾选。五类默认交人事项按你的逐类授权处理。这一项只控制 PM 代确认；系统自动合并由“高级 → 偏好”中的“自动合并”单独控制。",
      failure: (next) =>
        next ? "未能开启“合并由 PM 代确认”" : "未能关闭“合并由 PM 代确认”",
      write: (next, key) => client.setPmMergeConfirmation(projectId, next, key),
    },
    ...humanCategories.map(delegation),
  ];
}

/** What a line reports to the checklist. */
interface LineState {
  dirty: boolean;
  busy: boolean;
  save: () => Promise<boolean>;
}

/**
 * C-1035: the authorization panel as one checklist of what PM or the system
 * handles, saved by one “保存”. Every changed line is sent through its own
 * existing write (same request, idempotency and audit as the old switch);
 * unchanged lines send nothing. A failed line keeps its tick and shows why;
 * leaving with unsaved ticks asks first.
 */
export function AuthorizationSettings({
  data,
  client,
  projectId,
  saved,
  source,
}: {
  data: PreferencesView;
  client: CardiganClient;
  projectId: string;
  saved: () => void;
  source: PreferencesView | undefined;
}) {
  const items = authorizationItems(data, client, projectId);
  const [drafts, setDrafts] = useState<Readonly<Record<string, boolean>>>({});
  const lines = useRef(new Map<string, LineState>());
  const [states, setStates] = useState<
    Readonly<Record<string, { dirty: boolean; busy: boolean }>>
  >({});
  const report = useCallback((id: string, state: LineState | undefined) => {
    if (state) lines.current.set(id, state);
    else lines.current.delete(id);
    setStates((old) => {
      const known = old[id];
      if (!state) {
        if (!known) return old;
        const { [id]: _gone, ...rest } = old;
        return rest;
      }
      if (known?.dirty === state.dirty && known.busy === state.busy) return old;
      return { ...old, [id]: { dirty: state.dirty, busy: state.busy } };
    });
  }, []);
  const setDraft = useCallback((id: string, next: boolean | undefined) => {
    setDrafts((old) => {
      if (old[id] === next) return old;
      if (next === undefined) {
        const { [id]: _gone, ...rest } = old;
        return rest;
      }
      return { ...old, [id]: next };
    });
  }, []);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useNotice();
  const visible = useFeedbackVisible();
  const shown = useRef(visible);
  shown.current = visible;
  const changed = Object.values(states).filter((s) => s.dirty).length;
  const busy = saving || Object.values(states).some((s) => s.busy);
  const forget = useCallback(() => setDrafts({}), []);
  const guard = useDraftLeaveGuard(
    changed > 0 && !saving,
    projectId,
    "",
    forget,
    "放弃未保存的授权修改？",
    (route: Route) =>
      route.kind === "settings" &&
      route.projectId === projectId &&
      (route.filters?.tab ?? "authorization") === "authorization",
  );
  const save = async () => {
    if (busy || changed === 0) return;
    const pending = [...lines.current.values()].filter((line) => line.dirty);
    setSaving(true);
    setMessage("");
    // Every changed line leaves now, in list order; leaving does not wait.
    const results = await Promise.all(pending.map((line) => line.save()));
    setSaving(false);
    if (results.every(Boolean)) setMessage("授权已保存");
    // Failures seen away from the panel are listed by the shared notice and
    // the panel then shows the server's value, not the unsaved ticks.
    if (!shown.current) setDrafts({});
  };
  return (
    <SettingsGroup
      title="交给 PM 或系统处理的事"
      tone="caution"
      actions={
        <>
          <Button
            variant="emphasis"
            aria-disabled={busy || changed === 0 || undefined}
            onClick={() => void save()}
          >
            保存
          </Button>
          <RequestFeedback
            interactive
            pending={saving}
            pendingMessage="保存授权中…"
            message={message}
          />
          {guard.dialog}
        </>
      }
    >
      {items.map((item) => (
        <AuthorizationLine
          key={`${item.id}:${projectId}`}
          item={item}
          draft={drafts[item.id]}
          locked={saving}
          setDraft={setDraft}
          report={report}
          saved={saved}
          source={source}
        />
      ))}
    </SettingsGroup>
  );
}

function AuthorizationLine({
  item,
  draft,
  locked,
  setDraft,
  report,
  saved,
  source,
}: {
  item: AuthorizationItem;
  draft: boolean | undefined;
  /** The checklist is being saved: no line changes meanwhile. */
  locked: boolean;
  setDraft: (id: string, next: boolean | undefined) => void;
  report: (id: string, state: LineState | undefined) => void;
  saved: () => void;
  source: PreferencesView | undefined;
}) {
  const id = useId();
  const setting = useSettingWrite({
    name: item.label,
    id: item.id,
    failure: item.failure,
    server: item.enabled,
    source,
    write: item.write,
    saved,
    // One notice for the whole checklist (AuthorizationSettings).
    success: () => "",
  });
  const dirty = draft !== undefined && draft !== setting.value;
  const checked = draft ?? setting.value;
  // A confirmed value that already matches the tick retires it (a save, or
  // a read showing the same choice made elsewhere).
  useEffect(() => {
    if (draft !== undefined && draft === setting.value)
      setDraft(item.id, undefined);
  }, [draft, setting.value, item.id, setDraft]);
  const send = useRef(() => Promise.resolve(false));
  send.current = () =>
    draft === undefined ? Promise.resolve(true) : setting.save(draft);
  useEffect(() => {
    report(item.id, {
      dirty,
      busy: setting.busy,
      save: () => send.current(),
    });
  }, [report, item.id, dirty, setting.busy]);
  useEffect(() => () => report(item.id, undefined), [report, item.id]);
  const state = checked ? item.on : item.off;
  const disabled = setting.busy || locked;
  return (
    <SettingsCheckRow
      label={item.label}
      labelId={`${id}-label`}
      htmlFor={`${id}-check`}
      help={item.help}
      status={
        <span id={`${id}-status`}>
          <StatusTag
            status={checked ? "active" : "waiting_decision"}
            label={dirty ? `改为${state}` : state}
          />
        </span>
      }
    >
      <Checkbox
        id={`${id}-check`}
        checked={checked}
        aria-disabled={disabled}
        aria-labelledby={`${id}-label ${id}-status`}
        onCheckedChange={(next) => {
          if (disabled) return;
          setDraft(item.id, next === true);
        }}
      />
      <RequestFeedback interactive error={setting.error} />
    </SettingsCheckRow>
  );
}
