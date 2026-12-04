import { InboxIcon, ListIcon, PreviewIcon } from "./ui/icons.js";
import { ViewSwitch } from "./ViewSwitch.js";

export type MemoryView = "overview" | "preview" | "pending";

/**
 * C-885: the memory page's three views, in the card page's switch style.
 * Short labels keep the right group within a 390px toolbar.
 */
export function MemoryViewSwitch({
  value,
  onChange,
}: {
  value: MemoryView;
  onChange: (value: MemoryView) => void;
}) {
  return (
    <ViewSwitch
      label="视图"
      value={value}
      showLabel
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
