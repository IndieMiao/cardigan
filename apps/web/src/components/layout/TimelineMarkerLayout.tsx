import { type ComponentProps, forwardRef } from "react";
import { cn } from "../../lib/utils.js";
import styles from "./TimelineMarkerLayout.module.css";

/**
 * C-975: the round type icon left of a timeline entry, as a button. It keeps
 * the icon's legacy `.timeline-icon` geometry and colours; only the button
 * defaults are reset and the hover and focus states added.
 */
export const TimelineMarker = forwardRef<
  HTMLButtonElement,
  ComponentProps<"button">
>(function TimelineMarker({ className, ...props }, ref) {
  return (
    <button
      ref={ref}
      type="button"
      {...props}
      className={cn("timeline-icon", styles.marker, className)}
    />
  );
});
