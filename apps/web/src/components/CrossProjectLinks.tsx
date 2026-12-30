import type {
  CardListItem,
  CrossProjectLinks,
  CrossProjectLinkView,
} from "../api.js";
import { cardStatusLabel } from "../status.js";
import { DetailsTip } from "./DetailsTip.js";
import { StatusTag } from "./Foundation.js";
import { CrossProjectCellTrigger } from "./layout/CrossProjectLayout.js";

/**
 * C-1110 (C-1109 方案 B): cards of other projects linked to a card, and
 * linking it, on the board and the list (the detail's sections are in
 * `CrossProjectSections`, which stays out of the entry bundle). Every other card shows its full number; a project the viewer
 * has no grant for shows the number and “无权查看” only, never a link, title
 * or status. Such ends still count, so everyone sees the same number.
 */

export const CROSS_PROJECT_FORBIDDEN = "无权查看";
export const CROSS_PROJECT_MISSING = "已不存在";

/** One other card once, with whether it links this card (关联本卡). */
export interface CrossProjectEnd {
  readonly end: CrossProjectLinkView;
  readonly inbound: boolean;
}

/** Each other card once: this card's links first, then the cards linking it. */
export function crossProjectEnds(
  links: CrossProjectLinks | undefined,
): CrossProjectEnd[] {
  if (!links) return [];
  const inbound = new Set(links.linked_by.map((end) => end.id));
  const ends = new Map<string, CrossProjectEnd>();
  for (const end of links.links)
    ends.set(end.id, { end, inbound: inbound.has(end.id) });
  for (const end of links.linked_by)
    if (!ends.has(end.id)) ends.set(end.id, { end, inbound: true });
  return [...ends.values()];
}

/** The other end is blocked or cancelled; only a granted end tells. */
export function crossProjectTrouble(
  end: CrossProjectLinkView,
): "blocked" | "cancelled" | undefined {
  if (end.access !== "granted") return undefined;
  if (end.blocked) return "blocked";
  return end.status === "cancelled" ? "cancelled" : undefined;
}

/** The worst other end: any blocked one, else any cancelled one. */
export function crossProjectWorst(
  ends: readonly CrossProjectEnd[],
): "blocked" | "cancelled" | undefined {
  const troubles = ends.map(({ end }) => crossProjectTrouble(end));
  return troubles.includes("blocked")
    ? "blocked"
    : troubles.includes("cancelled")
      ? "cancelled"
      : undefined;
}

/** The cards page's 关联 filter (the server applies the same rule). */
export const CROSS_PROJECT_FILTERS = [
  { value: "any", label: "有跨项目关联" },
  { value: "trouble", label: "对方阻塞或取消" },
] as const;

export function inCrossProjectFilter(
  card: Pick<CardListItem, "cross_project">,
  filter: string,
): boolean {
  if (!filter) return true;
  const ends = crossProjectEnds(card.cross_project);
  return filter === "trouble"
    ? crossProjectWorst(ends) !== undefined
    : ends.length > 0;
}

export const CROSS_PROJECT_TROUBLE_LABELS = {
  blocked: "对方阻塞",
  cancelled: "对方已取消",
} as const;

const statusWord = (end: CrossProjectLinkView & { access: "granted" }) =>
  end.merged ? "已合并" : end.blocked ? "阻塞" : cardStatusLabel(end.status);

/** One hover line per other card; blocked, then cancelled ends first. */
export function crossProjectTipLines(
  ends: readonly CrossProjectEnd[],
): string[] {
  const rank = ({ end }: CrossProjectEnd) => {
    const trouble = crossProjectTrouble(end);
    return trouble === "blocked" ? 0 : trouble === "cancelled" ? 1 : 2;
  };
  return [...ends]
    .sort((a, b) => rank(a) - rank(b))
    .map(({ end, inbound }) => {
      const text =
        end.access === "granted"
          ? `${end.id} ${end.title} · ${statusWord(end)}`
          : `${end.id} · ${end.access === "forbidden" ? CROSS_PROJECT_FORBIDDEN : CROSS_PROJECT_MISSING}`;
      return inbound ? `${text} · 关联本卡` : text;
    });
}

/** “跨项目关联：3 张，对方阻塞” — the marker's and the cell's name. */
export function crossProjectLabel(ends: readonly CrossProjectEnd[]): string {
  const worst = crossProjectWorst(ends);
  return `跨项目关联：${ends.length} 张${worst ? `，${CROSS_PROJECT_TROUBLE_LABELS[worst]}` : ""}`;
}

/** The list's 跨项目 cell: “N 张” and the worst other end; “—” when none. */
export function CrossProjectCell({
  links,
}: {
  links: CrossProjectLinks | undefined;
}) {
  const ends = crossProjectEnds(links);
  if (!ends.length) return <>—</>;
  const worst = crossProjectWorst(ends);
  return (
    <DetailsTip lines={crossProjectTipLines(ends)}>
      <CrossProjectCellTrigger aria-label={crossProjectLabel(ends)}>
        {ends.length} 张
        {worst && (
          <StatusTag
            status={worst}
            label={CROSS_PROJECT_TROUBLE_LABELS[worst]}
          />
        )}
      </CrossProjectCellTrigger>
    </DetailsTip>
  );
}
