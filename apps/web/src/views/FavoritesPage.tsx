import { useCallback, useEffect, useRef, useState } from "react";
import type { CardiganClient, FavoriteCard } from "../api.js";
import { favoriteMarks, useFavoriteMarks } from "../card-favorites.js";
import { FavoriteButton } from "../components/FavoriteButton.js";
import {
  EmptyState,
  IdTag,
  PageTitle,
  StatusTag,
} from "../components/Foundation.js";
import {
  DataTableCell,
  DataTableLayout,
} from "../components/layout/DataTableLayout.js";
import { Feedback } from "../components/Operations.js";
import { PriorityBadge } from "../components/Priority.js";
import {
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "../components/ui/table.js";
import { routeHash } from "../route.js";
import { useResource } from "../useResource.js";

type FavoriteRow = FavoriteCard & { readonly favorited: true };

/**
 * C-983: the member's favorite cards in one flat list, the most recently
 * favorited first (the server's order), without status lanes. Unfavoriting
 * a row removes it once the server stored it; focus moves to the next row's
 * star, else the previous one, else the page.
 */
export function FavoritesPage({
  client,
  projectId,
  revision = 0,
}: {
  readonly client: CardiganClient;
  readonly projectId: string;
  readonly revision?: number;
}) {
  const load = useCallback(async (): Promise<readonly FavoriteRow[]> => {
    if (!client.favoriteCards) return [];
    const marks = favoriteMarks(client);
    const startedAt = marks.readStarted();
    const view = await client.favoriteCards(projectId);
    const rows = view.cards.map((card) => ({
      ...card,
      favorited: true as const,
    }));
    marks.noteRead(rows, startedAt);
    return rows;
  }, [client, projectId]);
  const { data, pending, error, reload, interactive } = useResource(
    load,
    revision,
  );
  const marks = useFavoriteMarks(client);
  const rows = (data ?? []).filter((row) => {
    const shown = marks.shown(projectId, row.id, row);
    return shown.favorited !== false || shown.pending;
  });
  const page = useRef<HTMLElement>(null);
  const [refocus, setRefocus] = useState<{ readonly id?: string }>();
  useEffect(() => {
    if (!refocus) return;
    setRefocus(undefined);
    const star =
      refocus.id &&
      page.current?.querySelector<HTMLElement>(
        `[aria-label="收藏 ${CSS.escape(refocus.id)}"]`,
      );
    (star || page.current)?.focus();
  }, [refocus]);
  const removed = (id: string) => {
    const index = rows.findIndex((row) => row.id === id);
    const next = rows[index + 1] ?? rows[index - 1];
    setRefocus(next ? { id: next.id } : {});
  };
  const href = (cardId: string) =>
    routeHash({ kind: "card", projectId, cardId });
  return (
    <section
      ref={page}
      className="ui-workspace"
      aria-label="收藏"
      tabIndex={-1}
    >
      <PageTitle title="收藏" />
      <Feedback
        pending={pending}
        interactive={interactive}
        error={error}
        retry={reload}
      />
      {data && rows.length === 0 && <EmptyState>没有收藏的卡片</EmptyState>}
      {rows.length > 0 && (
        <DataTableLayout records label="收藏的卡片">
          <TableHeader>
            <TableRow>
              <TableHead>编号</TableHead>
              <TableHead>标题</TableHead>
              <TableHead>状态</TableHead>
              <TableHead>
                <span className="visually-hidden">收藏</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((row) => (
              <TableRow key={row.id}>
                <DataTableCell nowrap data-record="lead">
                  <IdTag
                    id={row.id}
                    label="卡片"
                    detail={row.title}
                    href={href(row.id)}
                  />
                </DataTableCell>
                <TableCell>
                  {/* The card list's title cell: priority, then the title. */}
                  <div className="card-table-heading ui-data-heading">
                    <PriorityBadge value={row.priority ?? 0} />
                    <a
                      className="card-table-title ui-data-title"
                      href={href(row.id)}
                    >
                      {row.title}
                    </a>
                  </div>
                </TableCell>
                <DataTableCell nowrap>
                  <StatusTag status={row.status} />
                </DataTableCell>
                <DataTableCell nowrap data-record="aside">
                  <FavoriteButton
                    projectId={projectId}
                    cardId={row.id}
                    source={row}
                    onSaved={(favorited) => {
                      if (!favorited) removed(row.id);
                    }}
                  />
                </DataTableCell>
              </TableRow>
            ))}
          </TableBody>
        </DataTableLayout>
      )}
    </section>
  );
}
