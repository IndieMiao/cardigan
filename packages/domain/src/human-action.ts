import type { HumanAction, HumanActionQuickResult } from "./entities.js";

/** Explicit legacy holds stay effective until a human or PM reclassifies them. */
export const isMergePrerequisite = (
  action: Pick<HumanAction, "blocks_merge" | "prerequisite">,
) =>
  action.blocks_merge === true &&
  (action.prerequisite === undefined ||
    ["credential", "external_account"].includes(action.prerequisite));

/** C-890: quick result limits. */
export const MAX_HUMAN_ACTION_QUICK_RESULTS = 4;
export const MAX_HUMAN_ACTION_QUICK_LABEL = 40;
export const MAX_HUMAN_ACTION_QUICK_TEXT = 500;
const QUICK_KEY = /^[a-z0-9][a-z0-9_-]{0,31}$/u;

/** Returns the first problem with a quick result list, or undefined. */
export function quickResultsProblem(
  list: readonly HumanActionQuickResult[],
): string | undefined {
  if (!Array.isArray(list)) return "快捷选项须为列表";
  if (list.length > MAX_HUMAN_ACTION_QUICK_RESULTS)
    return `快捷选项最多 ${MAX_HUMAN_ACTION_QUICK_RESULTS} 项`;
  const keys = new Set<string>();
  for (const item of list) {
    if (typeof item?.key !== "string" || !QUICK_KEY.test(item.key))
      return "快捷选项 key 须为 1–32 位小写字母、数字、- 或 _，以字母或数字开头";
    if (keys.has(item.key)) return `快捷选项 key 重复：${item.key}`;
    keys.add(item.key);
    if (typeof item.label !== "string" || !item.label.trim())
      return "快捷选项 label 不能为空";
    if (
      [...item.label.trim()].length > MAX_HUMAN_ACTION_QUICK_LABEL ||
      /[\r\n]/u.test(item.label)
    )
      return `快捷选项 label 须为一行，最多 ${MAX_HUMAN_ACTION_QUICK_LABEL} 字`;
    if (typeof item.text !== "string" || !item.text.trim())
      return "快捷选项 text 不能为空";
    if ([...item.text].length > MAX_HUMAN_ACTION_QUICK_TEXT)
      return `快捷选项 text 最多 ${MAX_HUMAN_ACTION_QUICK_TEXT} 字`;
  }
  return undefined;
}

/** Normalized copy: trimmed label, only the three fields. */
export const normalizeQuickResults = (
  list: readonly HumanActionQuickResult[],
): HumanActionQuickResult[] =>
  list.map((item) => ({
    key: item.key,
    label: item.label.trim(),
    text: item.text,
  }));
