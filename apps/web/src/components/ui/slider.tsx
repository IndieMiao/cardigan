// Adapted from shadcn/ui new-york Radix components (MIT). Workbench owns token styling.

import * as P from "@radix-ui/react-slider";
import type * as React from "react";
import { cn } from "../../lib/utils.js";

/**
 * C-971: one horizontal track with a single thumb. The accessible name and
 * value text belong to the thumb (the element with `role="slider"`).
 */
export function Slider({
  className,
  "aria-label": label,
  "aria-valuetext": valueText,
  ...props
}: Omit<React.ComponentProps<typeof P.Root>, "orientation"> & {
  "aria-label": string;
  "aria-valuetext"?: string | undefined;
}) {
  return (
    <P.Root {...props} data-ui="slider" className={cn("ui-slider", className)}>
      <P.Track className="ui-slider-track">
        <P.Range className="ui-slider-range" />
      </P.Track>
      <P.Thumb
        className="ui-slider-thumb"
        aria-label={label}
        aria-valuetext={valueText}
      />
    </P.Root>
  );
}
