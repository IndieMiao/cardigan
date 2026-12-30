import { normalizeProjectIcon, PROJECT_DEFAULT_ICONS } from "@cardigan/domain";
import { useEffect, useRef, useState } from "react";
import {
  type CardiganClient,
  describeError,
  type ProjectSummary,
} from "../api.js";
import { DialogFeedback } from "./layout/DialogFeedbackLayout.js";
import {
  ProjectIconChoice,
  ProjectIconChoices,
  ProjectIconField,
  ProjectIconPanel,
  ProjectIconRestore,
} from "./layout/ProjectIconLayout.js";
import { RequestFeedback } from "./RequestFeedback.js";
import { Tooltip } from "./Tooltip.js";
import { IconButton } from "./ui/button.js";
import { ProjectIconEditIcon } from "./ui/icons.js";
import * as Popover from "./ui/popover.js";

/** C-1105: a project as the switcher lists it, its emoji first when known. */
export function projectOptionLabel(project: ProjectSummary): string {
  const name = project.code
    ? `${project.name}（${project.code}）`
    : project.name;
  return project.icon ? `${project.icon} ${name}` : name;
}

/**
 * C-1110: the switcher's sections: each project group (by name) first, then
 * the projects in none, every section in the list's own order.
 */
export function projectSwitcherGroups(
  projects: readonly ProjectSummary[],
): { group: string | undefined; projects: ProjectSummary[] }[] {
  const groups = new Map<string, ProjectSummary[]>();
  const loose: ProjectSummary[] = [];
  for (const project of projects)
    if (project.group === undefined) loose.push(project);
    else
      groups.set(project.group, [
        ...(groups.get(project.group) ?? []),
        project,
      ]);
  return [
    ...[...groups.keys()]
      .sort((a, b) => a.localeCompare(b))
      .map((group) => ({ group, projects: groups.get(group) ?? [] })),
    ...(loose.length ? [{ group: undefined, projects: loose }] : []),
  ];
}

/** C-1105: the tab reads “🎮 kestrel · Cardigan” while a project is open. */
export function useProjectDocumentTitle(project: ProjectSummary | undefined) {
  const title =
    project === undefined
      ? "Cardigan"
      : `${project.icon ? `${project.icon} ` : ""}${project.name} · Cardigan`;
  useEffect(() => {
    document.title = title;
  }, [title]);
  useEffect(
    () => () => {
      document.title = "Cardigan";
    },
    [],
  );
}

const PICKER_LABEL = "更改项目图标";

/**
 * C-1105: the owner's icon picker beside the project switcher — an emoji
 * field (Enter chooses), the common emoji and 恢复默认. A choice is saved at
 * once; while it saves the picker is disabled, and a failure keeps the old
 * icon and shows the reason here (or in the page's feedback stack when the
 * picker was closed meanwhile). Closing never cancels a save already sent.
 */
export function ProjectIconPicker({
  client,
  project,
  onSettled,
}: {
  client: CardiganClient;
  project: ProjectSummary;
  /** After every save: the project as the server now reads it, if it saved. */
  onSettled: (updated: ProjectSummary | undefined) => void;
}) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<
    | {
        project: string;
        name: string;
        message: string;
        /** The field's text is not one emoji (nothing was sent). */
        invalid?: boolean;
      }
    | undefined
  >(undefined);
  const input = useRef<HTMLInputElement>(null);
  const openRef = useRef(open);
  openRef.current = open;
  const current = project.icon_is_default ? undefined : project.icon;

  // Switching projects closes the picker; a save in flight keeps going.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the project id is the reset signal.
  useEffect(() => {
    setOpen(false);
  }, [project.id]);

  const save = (icon: string | null) => {
    const write = client.setProjectIcon?.bind(client);
    if (saving || write === undefined) return;
    if (icon === (current ?? null)) {
      setOpen(false);
      return;
    }
    const target = project;
    setSaving(true);
    setError(undefined);
    write(target.id, icon).then(
      (updated) => {
        setSaving(false);
        onSettled(updated);
        setOpen(false);
      },
      (reason: unknown) => {
        setSaving(false);
        onSettled(undefined);
        setError({
          project: target.id,
          name: target.name,
          message: describeError(reason),
        });
        if (openRef.current)
          requestAnimationFrame(() => input.current?.focus());
      },
    );
  };

  const choose = () => {
    const result = normalizeProjectIcon(draft);
    if (!result.ok) {
      setError({
        project: project.id,
        name: project.name,
        message: result.error.message,
        invalid: true,
      });
      return;
    }
    save(result.value);
  };

  const shown = error?.project === project.id ? error : undefined;
  return (
    <>
      <Popover.Root
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (next) setDraft(project.icon ?? "");
          // A failure seen in the picker is not repeated after it closes.
          else if (shown && !saving) setError(undefined);
        }}
      >
        <Tooltip content={PICKER_LABEL}>
          <Popover.Trigger asChild>
            <IconButton variant="ghost" aria-label={PICKER_LABEL}>
              <ProjectIconEditIcon aria-hidden="true" />
            </IconButton>
          </Popover.Trigger>
        </Tooltip>
        <ProjectIconPanel
          align="start"
          sideOffset={4}
          aria-label={PICKER_LABEL}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            input.current?.focus();
            input.current?.select();
          }}
        >
          <ProjectIconField
            ref={input}
            aria-label="项目图标"
            aria-invalid={shown?.invalid}
            value={draft}
            pending={saving}
            onChange={(event) => {
              setDraft(event.target.value);
              if (shown) setError(undefined);
            }}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || event.nativeEvent.isComposing)
                return;
              event.preventDefault();
              choose();
            }}
          />
          <ProjectIconChoices label="常用图标">
            {PROJECT_DEFAULT_ICONS.map((emoji) => (
              <ProjectIconChoice
                key={emoji}
                emoji={emoji}
                pressed={emoji === project.icon}
                disabled={saving}
                onPress={() => save(emoji)}
              />
            ))}
          </ProjectIconChoices>
          <ProjectIconRestore
            unavailable={project.icon_is_default !== false}
            pending={saving}
            onPress={() => save(null)}
          />
          <DialogFeedback>
            <RequestFeedback
              interactive
              pending={saving}
              pendingMessage="正在保存图标…"
              error={
                shown &&
                (shown.invalid
                  ? shown.message
                  : `未能更改项目图标：${shown.message}`)
              }
            />
          </DialogFeedback>
        </ProjectIconPanel>
      </Popover.Root>
      {error !== undefined && (!open || shown === undefined) && (
        <RequestFeedback
          error={`未能更改“${error.name}”的项目图标：${error.message}`}
          retry={() => setError(undefined)}
          retryLabel="关闭"
        />
      )}
    </>
  );
}
