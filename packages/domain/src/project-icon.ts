import type { Result } from "./errors.js";

/**
 * C-1104: a project's icon is one emoji (C-1103#6: "emoji 即可"): a single
 * RGI emoji, combined sequences included (skin tones, ZWJ families, flags,
 * keycaps). A project without one shows a default from this list, taken in
 * creation order, so the first projects all differ. Defaults are derived
 * when read and never stored.
 */
export const PROJECT_DEFAULT_ICONS = [
  "🦊",
  "🐳",
  "🌵",
  "🍄",
  "🚀",
  "🎯",
  "🧩",
  "🔥",
  "🌊",
  "🍀",
  "⚡",
  "🎲",
  "🐙",
  "🦉",
  "🌻",
  "🍉",
  "🎈",
  "🔮",
  "🧭",
  "🐝",
  "🍒",
  "⛵",
  "🎸",
  "💎",
] as const;

const RGI_EMOJI = /^\p{RGI_Emoji}$/v;
const BARE_PICTOGRAPH = /^\p{Extended_Pictographic}$/u;
const VARIATION_SELECTOR_16 = "\uFE0F";

export function isProjectIcon(value: unknown): value is string {
  return typeof value === "string" && RGI_EMOJI.test(value);
}

/**
 * Trim, then accept exactly one emoji. A lone pictograph typed without its
 * emoji variation selector (`❤`) is stored in its emoji form (`❤️`).
 */
export function normalizeProjectIcon(value: unknown): Result<string> {
  const text = typeof value === "string" ? value.trim() : value;
  if (isProjectIcon(text)) return { ok: true, value: text };
  if (
    typeof text === "string" &&
    BARE_PICTOGRAPH.test(text) &&
    isProjectIcon(text + VARIATION_SELECTOR_16)
  )
    return { ok: true, value: text + VARIATION_SELECTOR_16 };
  return {
    ok: false,
    error: {
      code: "validation_failed",
      message: "项目图标须为单个 emoji",
      details: { icon: value },
    },
  };
}

/** The default icon of the project at `position` (0-based) in creation order. */
export function defaultProjectIcon(position: number): string {
  const size = PROJECT_DEFAULT_ICONS.length;
  return PROJECT_DEFAULT_ICONS[((position % size) + size) % size] as string;
}

export interface ProjectIconView {
  readonly icon: string;
  /** True when no icon is set and `icon` is the derived default. */
  readonly icon_is_default: boolean;
}

/**
 * Icons of every project, given in creation order (archived projects
 * included, so archiving one does not move the others' defaults).
 */
export function projectIconViews<Id extends string>(
  projects: readonly { readonly id: Id; readonly icon?: string | null }[],
): Map<Id, ProjectIconView> {
  return new Map(
    projects.map((project, position) => [
      project.id,
      project.icon
        ? { icon: project.icon, icon_is_default: false }
        : { icon: defaultProjectIcon(position), icon_is_default: true },
    ]),
  );
}
