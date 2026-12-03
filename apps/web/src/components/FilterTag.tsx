import { Tooltip } from "./Tooltip.js";
import { Button } from "./ui/button.js";
import { CloseIcon } from "./ui/icons.js";

/**
 * C-879: a toolbar filter that has no menu of its own (需求 C-12 ×). The
 * same 28px box as FilterSelect, muted label then value; the whole tag clears
 * the filter.
 */
export function FilterTag({
  label,
  value,
  onClear,
}: {
  readonly label: string;
  readonly value: string;
  readonly onClear: () => void;
}) {
  const name = `清除筛选：${label} ${value}`;
  return (
    <Tooltip content={name}>
      <Button type="button" aria-label={name} onClick={onClear}>
        <span className="ui-select-prefix">{label}</span>
        <span>{value}</span>
        <CloseIcon aria-hidden="true" />
      </Button>
    </Tooltip>
  );
}
