import type { CrossProjectLinks, CrossProjectLinkView } from "../api.js";
import { routeHash } from "../route.js";
import {
  CROSS_PROJECT_FORBIDDEN,
  CROSS_PROJECT_MISSING,
} from "./CrossProjectLinks.js";
import { StatusTag } from "./Foundation.js";
import { IdBadge } from "./IdTag.js";
import {
  DetailCardList,
  DetailCardRow,
  DetailMuted,
  DetailSection,
} from "./layout/CardDetailLayout.js";

/**
 * C-1110 (C-1109 方案 B): the card detail's “关联项目” and “被关联”. A
 * project the viewer has no grant for shows the full number and “无权查看”
 * only: no link, title or status.
 */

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
              {end.access === "forbidden"
                ? CROSS_PROJECT_FORBIDDEN
                : CROSS_PROJECT_MISSING}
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
