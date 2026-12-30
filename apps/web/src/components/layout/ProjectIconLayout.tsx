import { type ComponentProps, forwardRef, type ReactNode } from "react";
import { cn } from "../../lib/utils.js";
import { Button } from "../ui/button.js";
import { Input } from "../ui/input.js";
import { PopoverContent } from "../ui/popover.js";
import styles from "./ProjectIconLayout.module.css";

/**
 * C-1105: the project switcher's control row — the dropdown takes the width,
 * the owner's icon button (when shown) sits after it, 4px apart.
 */
export function ProjectSwitcherRow({ children }: { children: ReactNode }) {
  return <span className={styles.row}>{children}</span>;
}

/**
 * C-1105: the icon picker popover — the emoji field, the common emoji in
 * rows of six 28px cells, then 恢复默认 and the failure feedback; 12px
 * padding, 8px between parts, never wider than the viewport.
 */
export function ProjectIconPanel({
  className,
  ...props
}: ComponentProps<typeof PopoverContent>) {
  return <PopoverContent {...props} className={cn(styles.panel, className)} />;
}

export function ProjectIconChoices({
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

/**
 * One common emoji: a 28px cell, the current icon pressed (selected fill).
 * Unavailable while a save runs, it keeps focus (`aria-disabled`) and
 * ignores presses.
 */
export function ProjectIconChoice({
  emoji,
  pressed,
  disabled,
  onPress,
}: {
  emoji: string;
  pressed: boolean;
  disabled: boolean;
  onPress: () => void;
}) {
  return (
    <Button
      size="icon"
      variant={pressed ? "primary" : "ghost"}
      aria-pressed={pressed}
      {...pendingProps(disabled)}
      className={styles.choice}
      onClick={() => {
        if (!disabled) onPress();
      }}
    >
      {emoji}
    </Button>
  );
}

/** The emoji field; read-only and dimmed while a save runs, keeping focus. */
export const ProjectIconField = forwardRef<
  HTMLInputElement,
  Omit<ComponentProps<typeof Input>, "readOnly"> & { pending: boolean }
>(({ pending, ...props }, ref) => (
  <Input ref={ref} {...props} readOnly={pending} {...pendingProps(pending)} />
));
ProjectIconField.displayName = "ProjectIconField";

/** 恢复默认: `unavailable` when nothing is set; ignores presses while saving. */
export function ProjectIconRestore({
  unavailable,
  pending,
  onPress,
}: {
  unavailable: boolean;
  pending: boolean;
  onPress: () => void;
}) {
  return (
    <div>
      <Button
        disabled={unavailable}
        {...pendingProps(pending)}
        onClick={() => {
          if (!pending) onPress();
        }}
      >
        恢复默认
      </Button>
    </div>
  );
}

/** `aria-disabled` plus the shared dimmed look; focus stays where it is. */
function pendingProps(pending: boolean) {
  return pending ? { "aria-disabled": true as const, "data-disabled": "" } : {};
}
