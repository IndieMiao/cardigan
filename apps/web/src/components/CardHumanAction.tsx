import type { HumanActionQuickResult } from "@cardigan/domain";
import { type ReactNode, useEffect, useRef, useState } from "react";
import {
  type CardiganClient,
  describeWriteError,
  type HumanActionView,
} from "../api.js";
import { useNextStepDraft } from "../next-step-drafts.js";
import { CARD_DECISION_COPY } from "./CardDecision.js";
import {
  DetailChoiceField,
  DetailChoiceForm,
  DetailNextStepFeedback,
} from "./layout/CardDetailLayout.js";
import { Menu, type MenuItem } from "./Menu.js";
import { RequestFeedback } from "./RequestFeedback.js";
import { useResolutionFiles } from "./ResolutionFiles.js";
import { Tooltip } from "./Tooltip.js";
import { Button, ButtonLabel } from "./ui/button.js";
import { MoreButton } from "./ui/more-button.js";
import { Textarea } from "./ui/textarea.js";

/** C-900: an action the “下一步” panel can complete in place. */
export function completableInCard(
  action: HumanActionView | undefined,
): action is HumanActionView {
  // A device prompt is answered through its own endpoint in Needs You.
  return !!action && action.status === "open" && !action.device_enablement;
}

/**
 * C-1036 (C-891, C-900): complete your human action inside “下一步” with the
 * decision panel's structure. With quick results the first is the emphasis
 * button (one click, no confirmation); the others, “加补充说明” and
 * “其他（自己填写）” are in the ⋯ menu. A quick result takes the supplement
 * you opened and its files along; your own result is written in the box that
 * “其他” opens and recorded by “确认已完成”. Without quick results there is
 * nothing else to pick: the result box and “确认已完成” show at once. The
 * words stay in this tab's session when you leave. Nothing is written until
 * a button or menu item is pressed; a failure stays in the panel with the
 * text and the uploaded files kept, and the server's answer is reloaded
 * after a success.
 */
export function useCardHumanAction({
  action,
  client,
  projectId,
  onSaved,
  busy = false,
}: {
  readonly action: HumanActionView | undefined;
  readonly client: CardiganClient;
  readonly projectId: string;
  readonly onSaved: () => void;
  /** Another card form is open: the write waits. */
  readonly busy?: boolean;
}):
  | {
      readonly body: ReactNode;
      readonly action: ReactNode;
      /** The emphasis action the dock (C-701) repeats. */
      readonly primary: { readonly label: string; readonly disabled: boolean };
    }
  | undefined {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const sending = useRef(false);
  const keys = useRef(new Map<string, string>());
  const field = useRef<HTMLTextAreaElement>(null);
  const focusField = useRef(false);
  const { draft, update, clear } = useNextStepDraft(
    projectId,
    action?.id ?? "",
  );
  const files = useResolutionFiles({
    client,
    projectId,
    cardId: action?.card_id,
    target: { kind: "human_action", id: action?.id ?? "" },
    disabled: pending,
  });
  useEffect(() => {
    if (draft.mode !== "pick" && focusField.current) field.current?.focus();
  }, [draft.mode]);
  if (!completableInCard(action)) return undefined;
  const { id } = action;
  const options = action.quick_results?.length
    ? action.quick_results
    : undefined;
  // Without quick results the only answer is your own result.
  const mode = options ? draft.mode : "other";
  const other = mode === "other";
  const text = draft.text;
  const withFiles = mode !== "pick";
  const blocked = pending || busy || files.uploading;
  const write = async (
    input: readonly unknown[],
    call: (key: string, attachments: readonly string[]) => Promise<void>,
  ) => {
    if (sending.current || blocked) return;
    sending.current = true;
    const request = JSON.stringify(input);
    const key = keys.current.get(request) ?? crypto.randomUUID();
    keys.current.set(request, key);
    setPending(true);
    setError("");
    setMessage("");
    try {
      // Files were uploaded to this action when chosen.
      await call(key, withFiles ? await files.ensure() : []);
      keys.current.delete(request);
      files.reset();
      clear();
      setMessage("已提交");
      onSaved();
    } catch (cause) {
      setError(describeWriteError(cause));
    } finally {
      sending.current = false;
      setPending(false);
    }
  };
  const choose = (option: HumanActionQuickResult) => {
    const supplement = mode === "note" ? text.trim() : "";
    const fileKey = withFiles ? files.key : [];
    void write(
      [
        projectId,
        id,
        "option",
        option.key,
        ...(supplement || fileKey.length ? [supplement, fileKey] : []),
      ],
      (key, attachments) =>
        supplement || attachments.length
          ? client.completeActionOption(projectId, id, option.key, key, {
              ...(supplement ? { supplement } : {}),
              ...(attachments.length ? { attachments } : {}),
            })
          : client.completeActionOption(projectId, id, option.key, key),
    );
  };
  const complete = () => {
    if (!text.trim()) return;
    void write(
      [projectId, id, "complete", text, files.key],
      (key, attachments) =>
        attachments.length
          ? client.completeAction(
              projectId,
              id,
              text,
              key,
              undefined,
              attachments,
            )
          : client.completeAction(projectId, id, text, key),
    );
  };
  const formId = `card-action-${id}`;
  const open = (next: "note" | "other") => {
    focusField.current = true;
    update({ mode: next });
  };
  const [first, ...rest] = options ?? [];
  const menu: MenuItem[] = [
    ...rest.map(
      (option): MenuItem => ({
        id: `option-${option.key}`,
        label: option.label,
        disabled: blocked,
        onSelect: () => choose(option),
      }),
    ),
    ...(rest.length ? [{ id: "separator", kind: "separator" } as const] : []),
    mode === "note"
      ? {
          id: "no-note",
          label: CARD_DECISION_COPY.noNote,
          onSelect: () => update({ mode: "pick" }),
        }
      : {
          id: "note",
          label: CARD_DECISION_COPY.note,
          onSelect: () => open("note"),
        },
    {
      id: "other",
      label: CARD_DECISION_COPY.other,
      onSelect: () => open("other"),
    },
  ];
  const confirm = (
    <Button
      type="submit"
      form={formId}
      size="regular"
      variant="emphasis"
      disabled={blocked || !text.trim()}
    >
      确认已完成
    </Button>
  );
  const buttons =
    other || !first ? (
      <>
        {confirm}
        {options && (
          <Button
            size="regular"
            disabled={pending}
            onClick={() => update({ mode: "pick" })}
          >
            {CARD_DECISION_COPY.cancel}
          </Button>
        )}
      </>
    ) : (
      <>
        <Tooltip content={first.text}>
          <Button
            size="regular"
            variant="emphasis"
            aria-label={`${first.label} ${id}`}
            disabled={blocked}
            onClick={() => choose(first)}
          >
            <ButtonLabel>{first.label}</ButtonLabel>
          </Button>
        </Tooltip>
        <Menu
          label={CARD_DECISION_COPY.more}
          onCloseAutoFocus={(event) => {
            if (!focusField.current) return;
            focusField.current = false;
            event.preventDefault();
            field.current?.focus();
          }}
          trigger={
            <MoreButton
              label={CARD_DECISION_COPY.more}
              size="regular"
              variant="default"
              disabled={blocked}
            />
          }
          items={menu}
        />
      </>
    );
  const body = (
    <DetailChoiceForm
      id={formId}
      aria-label={`执行 ${id}`}
      onSubmit={(event) => {
        event.preventDefault();
        if (other) complete();
        else if (first && mode === "note") choose(first);
      }}
    >
      {mode !== "pick" && (
        <DetailChoiceField
          label={other ? "执行结果" : "补充说明（可选）"}
          htmlFor={`${formId}-result`}
        >
          <Textarea
            ref={field}
            id={`${formId}-result`}
            aria-label={other ? `${id} 执行结果` : `${id} 补充说明`}
            value={text}
            disabled={pending}
            submitShortcut
            placeholder={files.placeholder}
            onChange={(event) => update({ text: event.target.value })}
            onFiles={files.onFiles}
          />
        </DetailChoiceField>
      )}
      {withFiles && files.node}
      <DetailNextStepFeedback>
        <RequestFeedback
          interactive
          pending={pending}
          pendingMessage="提交中…"
          error={error}
          message={message}
        />
      </DetailNextStepFeedback>
    </DetailChoiceForm>
  );
  return {
    body,
    action: buttons,
    primary:
      other || !first
        ? { label: "确认已完成", disabled: blocked || !text.trim() }
        : { label: first.label, disabled: blocked },
  };
}
