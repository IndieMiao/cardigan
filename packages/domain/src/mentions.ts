import { markdownLiteralRanges } from "./attachment-refs.js";
import { type Employee, employeeNameKey } from "./employee.js";
import type { Assignment, WorkItem } from "./entities.js";
import type { CardId } from "./ids.js";
import { isOfficeOnDuty } from "./office-changes.js";

/**
 * C-751: the prose of a Markdown body that may name someone. Code (fenced,
 * indented, inline), link destinations and quote lines (`>`) become spaces of
 * the same length, so an at sign there is never a mention.
 */
function mentionProse(body: string): string {
  // Ranges are UTF-16 offsets, so work on code units; lengths never change.
  const units = body.split("");
  const blank = (from: number, to: number) => {
    for (let i = from; i < to; i++) if (units[i] !== "\n") units[i] = " ";
  };
  for (const [from, to] of markdownLiteralRanges(body)) blank(from, to);
  let at = 0;
  for (const line of body.split("\n")) {
    if (/^[ \t]*>/u.test(line)) blank(at, at + line.length);
    at += line.length + 1;
  }
  return units.join("");
}

/**
 * Server-side parsing shared by human and Agent comments (including old UIs).
 * Several bodies (a comment and its story answers) are read part by part, so
 * an open code block in one never hides a name in the next.
 */
export function commentMentions(
  bodies: string | readonly string[],
  explicit: readonly string[],
  employees: readonly Employee[],
  roles: readonly string[],
): readonly string[] {
  const body = (typeof bodies === "string" ? [bodies] : bodies)
    .map(mentionProse)
    .join("\n");
  const active = employees.filter((employee) => employee.status === "active");
  // Longest name wins: @Mary Jane must not also mention @Mary.
  const names = active
    .map((employee) => ({
      key: employeeNameKey(employee.name),
      name: employee.name,
    }))
    .sort((a, b) => b.key.length - a.key.length);
  const source = body.replace(/\u3000/gu, " ").toLowerCase();
  const found: string[] = [];
  const partials = new Set<string>();
  const word = /[\p{L}\p{N}\p{M}_-]/u;
  for (let index = 0; index < source.length; index++) {
    if (
      source[index] !== "@" ||
      (index > 0 &&
        /[\p{L}\p{N}\p{M}_@]$/u.test(
          source.slice(Math.max(0, index - 2), index),
        ))
    )
      continue;
    const rest = source.slice(index + 1).trimStart();
    // Explicit targets take precedence over employee names and role names.
    const target = /^[aw]-\d+(?![\p{L}\p{N}\p{M}_-])/u.exec(rest)?.[0];
    if (target !== undefined) {
      found.push(`@${target.toUpperCase()}`);
      index += source.slice(index + 1).length - rest.length + target.length;
      continue;
    }
    const name = names.find(
      ({ key }) =>
        rest.startsWith(key) &&
        !word.test(Array.from(rest.slice(key.length))[0] ?? ""),
    );
    if (name === undefined) {
      const token = /^[a-z0-9][a-z0-9._-]*/u.exec(rest)?.[0];
      if (token !== undefined && roles.includes(token)) found.push(`@${token}`);
      continue;
    }
    found.push(`@${name.name}`);
    // Older clients only send the first ASCII token of a spaced employee name.
    const partial = /^[a-z0-9][a-z0-9_-]*/u.exec(rest)?.[0];
    if (partial !== undefined && partial !== name.key) partials.add(partial);
    index += source.slice(index + 1).length - rest.length + name.key.length;
  }
  const known = (mention: string): boolean => {
    const value = mention.replace(/^@/u, "");
    if (/^[AW]-\d+$/u.test(value)) return true;
    const key = employeeNameKey(value);
    if (
      partials.has(key) &&
      !found.some((name) => employeeNameKey(name.slice(1)) === key)
    )
      return false;
    if (names.some((name) => name.key === key)) return true;
    return roles.includes(value);
  };
  // Explicit IDs/roles keep their original spelling and representation. Unknown
  // names are ordinary text, never an invented role sent to PM Ops.
  const result = new Map<string, string>();
  for (const mention of [...explicit.filter(known), ...found]) {
    const value = mention.replace(/^@/u, "");
    const key = names.some((name) => name.key === employeeNameKey(value))
      ? employeeNameKey(value)
      : value;
    if (!result.has(key)) result.set(key, mention);
  }
  return [...result.values()];
}

/**
 * C-977: the standing PM Office a name mention reaches. `@萧何·森` names the
 * employee; when that employee holds no active work-item Assignment on this
 * card but is the project's on-duty Office, the mention means the Office, the
 * same as writing its `@A-n`. Assignment/work item IDs are never names here.
 */
export function officeForEmployeeMention(
  mention: string,
  card_id: CardId | undefined,
  snapshot: {
    readonly employees?: readonly Employee[] | undefined;
    readonly assignments: readonly Assignment[];
    readonly work_items: readonly WorkItem[];
  },
): Assignment | undefined {
  const text = mention.replace(/^@/u, "");
  if (/^[AW]-\d+$/u.test(text)) return undefined;
  const key = employeeNameKey(text);
  const employee = snapshot.employees?.find(
    (candidate) =>
      candidate.status === "active" && employeeNameKey(candidate.name) === key,
  );
  if (employee === undefined) return undefined;
  const mine = snapshot.assignments.filter(
    (a) => a.employee_id === employee.id && a.status === "active",
  );
  if (
    mine.some(
      (a) =>
        a.scope === "work_item" &&
        snapshot.work_items.some(
          (item) => item.id === a.work_item_id && item.card_id === card_id,
        ),
    )
  )
    return undefined;
  return mine.find(isOfficeOnDuty);
}
