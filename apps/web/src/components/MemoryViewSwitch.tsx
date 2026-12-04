import { InboxIcon, ListIcon, PreviewIcon } from "./ui/icons.js";
import { ViewSwitch } from "./ViewSwitch.js";

export type MemoryView = "overview" | "preview" | "pending";

/** C-885: the memory page's three views, in the card page's switch style. */
export function MemoryViewSwitch({
  value,
  pendingCount,
  onChange,
}: {
  value: MemoryView;
  /** Shown in the 待处理 label when something waits. */
  pendingCount?: number | undefined;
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
        { value: "preview", label: "按角色预览", icon: <PreviewIcon /> },
        {
          value: "pending",
          label: pendingCount ? `待处理 ${pendingCount}` : "待处理",
          icon: <InboxIcon />,
        },
      ]}
    />
  );
}
