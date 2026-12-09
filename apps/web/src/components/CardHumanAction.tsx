import type { HumanActionQuickResult } from "@cardigan/domain";
import { type ReactNode, useRef, useState } from "react";
import {
  type CardiganClient,
  describeWriteError,
  type HumanActionView,
} from "../api.js";
import { ActionQuickResults } from "./ActionQuickResults.js";
import {
  DetailChoiceField,
  DetailChoiceForm,
  DetailNextStepFeedback,
  DetailNextStepLine,
} from "./layout/CardDetailLayout.js";
import { RequestFeedback } from "./RequestFeedback.js";
import { useResolutionFiles } from "./ResolutionFiles.js";
import { Button } from "./ui/button.js";
import { Textarea } from "./ui/textarea.js";

/** C-900: an action the “下一步” panel can complete in place. */
export function completableInCard(
  action: HumanActionView | undefined,
): action is HumanActionView {
  // A device prompt is answered through its own endpoint in Needs You.
  return !!action && action.status === "open" && !action.device_enablement;
}

/**
 * C-900: complete your human action inside “下一步”, as in Needs You: the
 * quick results (C-891), a result field and files (C-899). A quick result
 * takes what was written and attached along (as its supplement); with
 * neither it completes in one click. “确认已完成” records the written
 * result. Nothing is written until a button is pressed; a failure stays in
 * the panel with the text and the uploaded files kept, and the server's
 * answer is reloaded after a success.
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
      /** The confirm button is disabled; the dock (C-701) mirrors it. */
      readonly disabled: boolean;
    }
  | undefined {
  const [words, setWords] = useState<{ id: string; text: string }>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const sending = useRef(false);
  const keys = useRef(new Map<string, string>());
  const files = useResolutionFiles({
    client,
    projectId,
    cardId: action?.card_id,
    target: { kind: "human_action", id: action?.id ?? "" },
    disabled: pending,
  });
  if (!completableInCard(action)) return undefined;
  const { id } = action;
  const text = words?.id === id ? words.text : "";
  const blocked = pending || busy || files.uploading;
  const write = async (
    input: readonly unknown[],
    call: (key: string, attachments: readonly string[]) => Promise<void>,
  ) => {
    if (sending.current || busy || files.uploading) return;
    sending.current = true;
    const request = JSON.stringify(input);
    const key = keys.current.get(request) ?? crypto.randomUUID();
    keys.current.set(request, key);
    setPending(true);
    setError("");
    setMessage("");
    try {
      // Files were uploaded to this action when chosen.
      await call(key, await files.ensure());
      keys.current.delete(request);
      files.reset();
      setWords(undefined);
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
    const supplement = text.trim();
    void write(
      [
        projectId,
        id,
        "option",
        option.key,
        ...(supplement || files.key.length ? [supplement, files.key] : []),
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
  const options = action.quick_results?.length
    ? action.quick_results
    : undefined;
  const body = (
    <DetailChoiceForm
      id={formId}
      aria-label={`执行 ${id}`}
      onSubmit={(event) => {
        event.preventDefault();
        complete();
      }}
    >
      {options && (
        <DetailNextStepLine>
          <ActionQuickResults
            id={id}
            options={options}
            disabled={blocked}
            onChoose={choose}
          />
        </DetailNextStepLine>
      )}
      <DetailChoiceField label="执行结果" htmlFor={`${formId}-result`}>
        <Textarea
          id={`${formId}-result`}
          aria-label={`${id} 执行结果`}
          value={text}
          disabled={pending}
          submitShortcut
          placeholder={files.placeholder}
          onChange={(event) => setWords({ id, text: event.target.value })}
          onFiles={files.onFiles}
        />
      </DetailChoiceField>
      {files.node}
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
  const disabled = blocked || !text.trim();
  return {
    body,
    action: (
      <Button
        type="submit"
        form={formId}
        size="regular"
        variant="emphasis"
        disabled={disabled}
      >
        确认已完成
      </Button>
    ),
    disabled,
  };
}
