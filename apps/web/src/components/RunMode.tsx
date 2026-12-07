import {
  type FormEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import {
  type CardiganClient,
  describeError,
  type RunMode,
  type RunModeInput,
  type RunModeView,
} from "../api.js";
import { useResource } from "../useResource.js";
import { fullTime } from "./Foundation.js";
import { DialogFeedback } from "./layout/DialogFeedbackLayout.js";
import { RunModeSlot } from "./layout/RunModeLayout.js";
import { RequestFeedback } from "./RequestFeedback.js";
import { Tooltip } from "./Tooltip.js";
import { Button, ButtonLabel } from "./ui/button.js";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogFields,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "./ui/dialog.js";
import {
  RunModeNormalIcon,
  RunModeRestIcon,
  RunModeSlowIcon,
} from "./ui/icons.js";
import { Input } from "./ui/input.js";
import { ToggleGroup, ToggleGroupItem } from "./ui/toggle-group.js";

export const RUN_MODE_LABELS: Readonly<Record<RunMode, string>> = {
  normal: "正常",
  slow: "调慢",
  rest: "休息",
};
const MODES: readonly RunMode[] = ["normal", "slow", "rest"];
const ICONS = {
  normal: RunModeNormalIcon,
  slow: RunModeSlowIcon,
  rest: RunModeRestIcon,
} as const;
/** The server's slow-mode default (C-896), prefilled when switching to slow. */
const DEFAULT_SLOW_MINUTES = 180;

const pad = (n: number) => String(n).padStart(2, "0");

/** Local "HH:mm" today, otherwise "MM-DD HH:mm" (with the year when it differs). */
export function formatRestoreTime(value: string, now = Date.now()): string {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "时间未知";
  const today = new Date(now);
  const clock = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  if (date.toDateString() === today.toDateString()) return clock;
  const year =
    date.getFullYear() === today.getFullYear() ? "" : `${date.getFullYear()}-`;
  return `${year}${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${clock}`;
}

/** An instant as the `datetime-local` value in the browser's zone. */
function toLocalInput(value: string | null): string {
  if (!value) return "";
  const d = new Date(value);
  if (!Number.isFinite(d.getTime())) return "";
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

interface Draft {
  readonly mode: RunMode;
  /** `datetime-local` text; empty keeps the mode until switched back. */
  readonly until: string;
  readonly interval: string;
}

function draftOf(view: RunModeView): Draft {
  return {
    mode: view.mode,
    until: toLocalInput(view.until),
    interval: String(
      view.mode === "slow"
        ? (view.patrol_interval_minutes ?? DEFAULT_SLOW_MINUTES)
        : DEFAULT_SLOW_MINUTES,
    ),
  };
}

/** Only the fields of the chosen mode; the server judges every value. */
export function runModeInput(draft: Draft): RunModeInput {
  const until =
    draft.mode === "normal" || draft.until === ""
      ? null
      : new Date(draft.until).toISOString();
  return draft.mode === "slow"
    ? {
        mode: draft.mode,
        until,
        patrol_interval_minutes: Number(draft.interval),
      }
    : { mode: draft.mode, until };
}

/**
 * C-897: the shell's global run-mode switch. The trigger shows the mode the
 * server reports (and its restore time); the dialog commits on 确定 only and
 * shows the server's answer, never an optimistic one.
 */
export function RunModeControl({
  client,
  revision,
  placement,
}: {
  readonly client: CardiganClient;
  /** Re-read when the project stream moves. */
  readonly revision: number;
  readonly placement: "sidebar" | "header";
}) {
  const enabled = !!client.runMode && !!client.setRunMode;
  const load = useCallback(
    () => (client.runMode ? client.runMode() : Promise.resolve(undefined)),
    [client],
  );
  const state = useResource(load, revision, enabled);
  const { refresh, replace } = state;
  const view = state.data;
  const until = view?.until ?? null;
  // A due restore happens on the server; read again once it should have.
  useEffect(() => {
    if (until === null) return;
    const wait = Date.parse(until) - Date.now();
    if (!Number.isFinite(wait)) return;
    const timer = window.setTimeout(
      refresh,
      Math.min(Math.max(wait, 0) + 2_000, 2 ** 31 - 1),
    );
    return () => window.clearTimeout(timer);
  }, [until, refresh]);

  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<Draft | undefined>(undefined);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const mounted = useRef(true);
  useEffect(
    () => () => {
      mounted.current = false;
    },
    [],
  );

  if (!enabled || !view) return null;
  const Icon = ICONS[view.mode];
  const label = RUN_MODE_LABELS[view.mode];
  const restore = view.until ? formatRestoreTime(view.until) : undefined;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!draft || saving || !client.setRunMode) return;
    setSaving(true);
    setError(undefined);
    try {
      const saved = await client.setRunMode(runModeInput(draft));
      if (!mounted.current) return;
      replace(saved);
      setOpen(false);
    } catch (failure) {
      if (mounted.current) setError(describeError(failure));
    } finally {
      if (mounted.current) {
        setSaving(false);
        // Success or failure, the shown mode is the server's next answer.
        refresh();
      }
    }
  };

  return (
    <RunModeSlot placement={placement}>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          // Closing unconfirmed discards the draft; a save in flight stays.
          if (!next && saving) return;
          if (next) {
            setDraft(draftOf(view));
            setError(undefined);
          }
          setOpen(next);
        }}
      >
        <Tooltip
          content={view.until ? `${fullTime(view.until)} 恢复正常` : undefined}
          side={placement === "header" ? "bottom" : "right"}
        >
          <DialogTrigger asChild>
            <Button
              aria-label={`运行模式：${label}${view.until ? `，${fullTime(view.until)} 恢复正常` : ""}`}
            >
              {placement === "sidebar" && <Icon aria-hidden="true" />}
              <ButtonLabel>
                {label}
                {restore && ` · 至 ${restore}`}
              </ButtonLabel>
            </Button>
          </DialogTrigger>
        </Tooltip>
        {open && draft && (
          <DialogContent
            aria-describedby={undefined}
            narrowSheet
            onEscapeKeyDown={(event) => {
              if (saving) event.preventDefault();
            }}
            onInteractOutside={(event) => {
              if (saving) event.preventDefault();
            }}
          >
            <form onSubmit={(event) => void submit(event)}>
              <DialogHeader>
                <DialogTitle>运行模式</DialogTitle>
              </DialogHeader>
              <DialogBody>
                <DialogFields>
                  <fieldset disabled={saving}>
                    <legend>模式</legend>
                    {/* The fieldset grid would stretch the group to full width. */}
                    <div>
                      <ToggleGroup
                        type="multiple"
                        aria-label="模式"
                        value={[draft.mode]}
                        onValueChange={(next) => {
                          const picked = next.at(-1);
                          if (MODES.includes(picked as RunMode))
                            setDraft({ ...draft, mode: picked as RunMode });
                        }}
                      >
                        {MODES.map((mode) => (
                          <ToggleGroupItem key={mode} value={mode}>
                            {RUN_MODE_LABELS[mode]}
                          </ToggleGroupItem>
                        ))}
                      </ToggleGroup>
                    </div>
                  </fieldset>
                  {draft.mode !== "normal" && (
                    <label>
                      恢复时间（可选）
                      <Input
                        type="datetime-local"
                        value={draft.until}
                        readOnly={saving}
                        onChange={(e) =>
                          setDraft({ ...draft, until: e.target.value })
                        }
                      />
                    </label>
                  )}
                  {draft.mode === "slow" && (
                    <label>
                      巡检间隔（分钟）
                      <Input
                        type="number"
                        inputMode="numeric"
                        step="1"
                        value={draft.interval}
                        readOnly={saving}
                        onChange={(e) =>
                          setDraft({ ...draft, interval: e.target.value })
                        }
                      />
                    </label>
                  )}
                </DialogFields>
                <DialogFeedback>
                  <RequestFeedback
                    interactive
                    pending={saving}
                    pendingMessage="正在切换运行模式…"
                    error={error}
                  />
                </DialogFeedback>
              </DialogBody>
              <DialogFooter>
                <Button
                  size="regular"
                  disabled={saving}
                  onClick={() => setOpen(false)}
                >
                  取消
                </Button>
                <Button
                  type="submit"
                  size="regular"
                  variant="emphasis"
                  disabled={saving}
                >
                  确定
                </Button>
              </DialogFooter>
            </form>
          </DialogContent>
        )}
      </Dialog>
    </RunModeSlot>
  );
}
