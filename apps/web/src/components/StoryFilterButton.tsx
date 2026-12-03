import type { MouseEvent } from "react";
import { storyFilterHref } from "../story-filter.js";
import { Tooltip } from "./Tooltip.js";
import { IconButton } from "./ui/button.js";
import { FilterIcon } from "./ui/icons.js";

/**
 * C-879: the story card's "only this story and its children" entry. On the
 * cards page it toggles the filter in place (`aria-pressed`); elsewhere it is
 * a link to the filtered cards page whose click is handled by `onSelect`.
 */
export function StoryFilterButton({
  projectId,
  storyId,
  active = false,
  onSelect,
  link = false,
  className,
}: {
  readonly projectId: string;
  readonly storyId: string;
  readonly active?: boolean;
  readonly onSelect: (storyId: string) => void;
  /** Render a link (new tab, copy link) instead of a toggle button. */
  readonly link?: boolean;
  readonly className?: string | undefined;
}) {
  const label = active
    ? `取消只看 ${storyId} 和子卡`
    : `只看 ${storyId} 和子卡`;
  return (
    <Tooltip content={label}>
      {link ? (
        <IconButton
          asChild
          variant="ghost"
          aria-label={label}
          className={className}
        >
          <a
            href={storyFilterHref(projectId, storyId)}
            onClick={(event: MouseEvent<HTMLAnchorElement>) => {
              if (
                event.metaKey ||
                event.ctrlKey ||
                event.shiftKey ||
                event.altKey
              )
                return;
              event.preventDefault();
              onSelect(storyId);
            }}
          >
            <FilterIcon aria-hidden="true" />
          </a>
        </IconButton>
      ) : (
        <IconButton
          variant={active ? "primary" : "ghost"}
          aria-label={label}
          aria-pressed={active}
          className={className}
          onClick={() => onSelect(storyId)}
        >
          <FilterIcon aria-hidden="true" />
        </IconButton>
      )}
    </Tooltip>
  );
}
