import { useNarrow } from "./ExecutionContent.js";
import { InboxIcon, ListIcon, PreviewIcon } from "./ui/icons.js";
import { ViewSwitch } from "./ViewSwitch.js";

export type MemoryView = "overview" | "preview" | "pending";

/**
 * C-885: the memory page's three views, in the card page's switch style.
 * Narrow screens (≤760px) show the icons only, with the names as tooltips,
 * so the right group stays within a 390px content column.
 */
export function MemoryViewSwitch({
  value,
  onChange,
}: {
  value: MemoryView;
  onChange: (value: MemoryView) => void;
}) {
  const narrow = useNarrow();
  return (
    <ViewSwitch
      label="视图"
      value={value}
      showLabel={!narrow}
      onChange={(next) =>
        onChange(next === "preview" || next === "pending" ? next : "overview")
      }
      options={[
        { value: "overview", label: "总览", icon: <ListIcon /> },
        { value: "preview", label: "预览", icon: <PreviewIcon /> },
        { value: "pending", label: "待处理", icon: <InboxIcon /> },
      ]}
    />
  );
}
