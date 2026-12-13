import { useState } from "react";
import { describeError } from "../api.js";
import { type FavoriteSource, useCardFavorite } from "../card-favorites.js";
import { FavoriteToggleLayout } from "./layout/FavoriteToggleLayout.js";
import { Tooltip } from "./Tooltip.js";
import { IconButton } from "./ui/button.js";
import { StarIcon } from "./ui/icons.js";

/** C-983: the hover text of a failed favorite save. */
export const FAVORITE_SAVE_FAILED = "保存失败";

/**
 * C-983: the favorite star of one card (filled when favorited). A click shows
 * the new state and sends one request; while it is pending the button stays
 * focusable but `aria-disabled` and ignores clicks. A failure restores the
 * earlier state and says 保存失败 beside the star, with the reason on hover.
 * Renders nothing outside a `CardFavoritesProvider` or when the data carries
 * no mark.
 */
export function FavoriteButton({
  projectId,
  cardId,
  source,
  className,
  onSaved,
}: {
  readonly projectId: string;
  readonly cardId: string;
  /** The view's server data for this card (a list row or the detail). */
  readonly source: FavoriteSource;
  readonly className?: string | undefined;
  /** After the server stored a state (the stored state). */
  readonly onSaved?: ((favorited: boolean) => void) | undefined;
}) {
  const { client, marks, shown } = useCardFavorite(projectId, cardId, source);
  const [error, setError] = useState<string>();
  if (!client || !marks || shown.favorited === undefined) return null;
  const favorited = shown.favorited;
  const hint = favorited ? "取消收藏" : "收藏";
  return (
    <FavoriteToggleLayout
      className={className}
      error={
        error !== undefined && (
          <Tooltip content={`${FAVORITE_SAVE_FAILED}：${error}`}>
            <span>{FAVORITE_SAVE_FAILED}</span>
          </Tooltip>
        )
      }
    >
      <Tooltip content={hint}>
        <IconButton
          variant="ghost"
          aria-label={`收藏 ${cardId}`}
          aria-pressed={favorited}
          aria-disabled={shown.pending || undefined}
          data-favorited={favorited}
          onClick={() => {
            if (shown.pending) return;
            setError(undefined);
            marks.toggle(client, projectId, cardId, favorited).then(
              (stored) => {
                if (stored !== undefined) onSaved?.(stored);
              },
              (failure: unknown) => setError(describeError(failure)),
            );
          }}
        >
          <StarIcon
            aria-hidden="true"
            fill={favorited ? "currentColor" : "none"}
          />
        </IconButton>
      </Tooltip>
    </FavoriteToggleLayout>
  );
}
