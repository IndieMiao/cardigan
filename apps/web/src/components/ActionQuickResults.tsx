import type { HumanActionQuickResult } from "@cardigan/domain";
import { Button } from "./ui/button.js";

/**
 * C-891: one button per quick result of a human action; a click completes the
 * action with that option, no confirmation. Shared 28px buttons, in Needs
 * You above the result field and on the card's “下一步” panel under the
 * action's line. The caller places, disables and reports them.
 */
export function ActionQuickResults({
  id,
  options,
  disabled,
  onChoose,
}: {
  /** The action's id; part of each button's accessible name. */
  readonly id: string;
  readonly options: readonly HumanActionQuickResult[];
  readonly disabled: boolean;
  readonly onChoose: (option: HumanActionQuickResult) => void;
}) {
  return (
    <>
      {options.map((option) => (
        <Button
          key={option.key}
          aria-label={`${option.label} ${id}`}
          disabled={disabled}
          onClick={() => onChoose(option)}
        >
          {option.label}
        </Button>
      ))}
    </>
  );
}
