import type {
  CardListItem,
  CrossProjectLinks,
  CrossProjectLinkView,
} from "../api.js";
import { routeHash } from "../route.js";
import { cardStatusLabel } from "../status.js";
import { DetailsTip } from "./DetailsTip.js";
import { StatusTag } from "./Foundation.js";
import { IdBadge } from "./IdTag.js";
import {
  DetailCardList,
  DetailCardRow,
  DetailMuted,
  DetailSection,
} from "./layout/CardDetailLayout.js";
import { CrossProjectCellTrigger } from "./layout/CrossProjectLayout.js";

/**
 * C-1110 (C-1109 方案 B): cards of other projects linked to a card, and
 * linking it. Every other card shows its full number; a project the viewer
 * has no grant for shows the number and “无权查看” only, never a link, title
 * or status. Such ends still count, so everyone sees the same number.
 */

export const CROSS_PROJECT_FORBIDDEN = "无权查看";
const MISSING = "已不存在";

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
          : `${end.id} · ${end.access === "forbidden" ? CROSS_PROJECT_FORBIDDEN : MISSING}`;
      return inbound ? `${text} · 关联本卡` : text;
    });
}

/** “跨项目关联：3 张，对方阻塞” — the marker's and the cell's name. */
export function crossProjectLabel(ends: readonly CrossProjectEnd[]): string {
  const worst = crossProjectWorst(ends);
  return `跨项目关联：${ends.length} 张${worst ? `，${CROSS_PROJECT_TROUBLE_LABELS[worst]}` : ""}`;
}

const endHref = (end: CrossProjectLinkView & { access: "granted" }) =>
  routeHash({ kind: "card", projectId: end.project_id, cardId: end.local_id });

/** 已合并 / 阻塞 take the place of the other card's board status. */
function EndStatus({
  end,
}: {
  end: CrossProjectLinkView & { access: "granted" };
}) {
  if (end.merged) return <StatusTag status="done" label="已合并" />;
  if (end.blocked) return <StatusTag status="blocked" label="阻塞" />;
  return <StatusTag status={end.status} />;
}

function EndRows({
  ends,
  label,
}: {
  ends: readonly CrossProjectLinkView[];
  label: string;
}) {
  return (
    <DetailCardList aria-label={label}>
      {ends.map((end) =>
        end.access === "granted" ? (
          <DetailCardRow
            key={end.id}
            id={
              <a href={endHref(end)}>
                <IdBadge id={end.id} titled={false} />
              </a>
            }
            status={<EndStatus end={end} />}
          >
            <a href={endHref(end)}>{end.title}</a>
          </DetailCardRow>
        ) : (
          <DetailCardRow key={end.id} id={<IdBadge id={end.id} />} status="—">
            <DetailMuted>
              {end.access === "forbidden" ? CROSS_PROJECT_FORBIDDEN : MISSING}
            </DetailMuted>
          </DetailCardRow>
        ),
      )}
    </DetailCardList>
  );
}

/** Card detail: “关联项目（N）” and “被关联（N）”, each only when not empty. */
export function CrossProjectSections({
  links,
}: {
  links: CrossProjectLinks | undefined;
}) {
  if (!links) return null;
  return (
    <>
      {links.links.length > 0 && (
        <DetailSection title="关联项目" count={links.links.length}>
          <EndRows ends={links.links} label="关联项目" />
        </DetailSection>
      )}
      {links.linked_by.length > 0 && (
        <DetailSection title="被关联" count={links.linked_by.length}>
          <EndRows ends={links.linked_by} label="被关联" />
        </DetailSection>
      )}
    </>
  );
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
