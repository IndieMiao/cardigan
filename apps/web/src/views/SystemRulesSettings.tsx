import { useId } from "react";
import type { CardiganClient, PreferencesView } from "../api.js";
import {
  SettingsGroup,
  SettingsRow,
} from "../components/layout/SettingsLayout.js";
import { RequestFeedback } from "../components/RequestFeedback.js";
import { Switch } from "../components/ui/switch.js";
import { toggleFailure, useSettingWrite } from "./useSettingWrite.js";

interface Props {
  initial: PreferencesView;
  client: CardiganClient;
  projectId: string;
  saved: () => void;
  source: PreferencesView | undefined;
}

/**
 * Auto-assign and reminders save instantly. Each write sends only its own
 * field, so it cannot undo another. C-1034: the reminder policy has no page
 * control; it keeps its stored value and is set from the command line.
 */
export function SystemRulesSettings({
  initial,
  client,
  projectId,
  saved,
  source,
}: Props) {
  const id = useId();
  const rule = (
    name: string,
    server: boolean,
    field: "system_auto_assign_verifiers" | "system_reminders",
    success: (value: boolean) => string,
  ) => ({
    name,
    failure: toggleFailure(name),
    server,
    source,
    write: (value: boolean, key: string) =>
      client.setSystemRules(projectId, { [field]: value }, key),
    saved,
    success,
  });
  const assign = useSettingWrite(
    rule(
      "自动指派验证项",
      initial.system_auto_assign_verifiers === true,
      "system_auto_assign_verifiers",
      (next) => (next ? "已开启自动指派验证项" : "已关闭自动指派验证项"),
    ),
  );
  const remind = useSettingWrite(
    rule(
      "催办提醒",
      initial.system_reminders === true,
      "system_reminders",
      (next) => (next ? "已开启催办提醒" : "已关闭催办提醒"),
    ),
  );
  return (
    <SettingsGroup title="自动指派与催办">
      <SettingsRow
        label="自动指派验证项"
        labelId={`${id}-assign`}
        description="包括完成验收；手动指派的工作项会跳过。"
        descriptionId={`${id}-assign-help`}
      >
        <Switch
          checked={assign.value}
          aria-disabled={assign.busy}
          aria-labelledby={`${id}-assign`}
          aria-describedby={`${id}-assign-help`}
          onCheckedChange={assign.save}
        />
        <RequestFeedback
          interactive
          pending={assign.saving}
          pendingMessage="正在保存…"
          error={assign.error}
          message={assign.message}
        />
      </SettingsRow>
      <SettingsRow
        label="催办提醒"
        labelId={`${id}-remind`}
        description="没有完整的催办阈值就不催办；手动指派的工作项会跳过。"
        descriptionId={`${id}-remind-help`}
      >
        <Switch
          checked={remind.value}
          aria-disabled={remind.busy}
          aria-labelledby={`${id}-remind`}
          aria-describedby={`${id}-remind-help`}
          onCheckedChange={remind.save}
        />
        <RequestFeedback
          interactive
          pending={remind.saving}
          pendingMessage="正在保存…"
          error={remind.error}
          message={remind.message}
        />
      </SettingsRow>
    </SettingsGroup>
  );
}
