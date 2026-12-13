import { useId, useSyncExternalStore } from "react";
import {
  SettingsGroup,
  SettingsPanel,
  SettingsRow,
} from "../components/layout/SettingsLayout.js";
import { ToggleGroup, ToggleGroupItem } from "../components/ui/toggle-group.js";
import {
  setThemePreference,
  subscribeThemePreference,
  type ThemePreference,
  themePreference,
} from "../theme-preference.js";

const themes: readonly { value: ThemePreference; label: string }[] = [
  { value: "system", label: "跟随系统" },
  { value: "light", label: "浅色" },
  { value: "dark", label: "深色" },
];

/**
 * C-984: 设置 → 外观. The theme is kept in this browser, not on the server:
 * a choice applies and saves at once, with no draft and nothing to confirm.
 */
export function AppearanceSettings({ hidden }: { hidden: boolean }) {
  const preference = useSyncExternalStore(
    subscribeThemePreference,
    themePreference,
  );
  const labelId = useId();
  return (
    <SettingsPanel
      hidden={hidden}
      id="appearance"
      tabIndex={-1}
      title="外观"
      titleId="appearance-title"
    >
      <SettingsGroup title="显示">
        <SettingsRow label="主题" labelId={labelId}>
          {/* Same aria-pressed toggles as the other settings choices. */}
          <ToggleGroup
            type="multiple"
            aria-labelledby={labelId}
            value={[preference]}
            onValueChange={(next) => {
              const value = themes.find((t) => t.value === next.at(-1))?.value;
              if (value && value !== preference) setThemePreference(value);
            }}
          >
            {themes.map((theme) => (
              <ToggleGroupItem key={theme.value} value={theme.value}>
                {theme.label}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        </SettingsRow>
      </SettingsGroup>
    </SettingsPanel>
  );
}
