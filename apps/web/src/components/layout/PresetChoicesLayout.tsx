import type { ReactNode } from "react";
import { Button } from "../ui/button.js";
import styles from "./PresetChoicesLayout.module.css";

/**
 * C-863: a row of preset answers above a free-text field (e.g. the common
 * results of “标记完成”). Each choice is a 28px button with `aria-pressed`;
 * the row wraps at narrow widths, 8px apart.
 */
export function PresetChoices({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <fieldset aria-label={label} className={styles.choices}>
      {children}
    </fieldset>
  );
}

/** One preset: pressed uses the selected fill (`primary`), as a ToggleGroup item. */
export function PresetChoice({
  pressed,
  disabled = false,
  onPress,
  children,
}: {
  pressed: boolean;
  disabled?: boolean;
  onPress: () => void;
  children: ReactNode;
}) {
  return (
    <Button
      variant={pressed ? "primary" : "default"}
      aria-pressed={pressed}
      disabled={disabled}
      onClick={onPress}
    >
      {children}
    </Button>
  );
}
