import type { HumanActionQuickResult } from "@cardigan/domain";
import { useRef, useState } from "react";
import { type CardiganClient, describeWriteError } from "../api.js";
import { RequestFeedback } from "./RequestFeedback.js";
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

/**
 * C-891: the card panel's write for `ActionQuickResults`: one request at a
 * time, the same idempotency key on a retry, the server's refusal as the
 * feedback, and `onSaved` to reload from the server after it is recorded.
 */
export function useActionQuickResult({
  client,
  projectId,
  onSaved,
}: {
  readonly client: CardiganClient;
  readonly projectId: string;
  readonly onSaved: () => void;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const sending = useRef(false);
  const keys = useRef(new Map<string, string>());
  const choose = async (id: string, option: HumanActionQuickResult) => {
    if (sending.current) return;
    sending.current = true;
    setPending(true);
    setError("");
    setMessage("");
    const request = JSON.stringify([id, option.key]);
    const key = keys.current.get(request) ?? crypto.randomUUID();
    keys.current.set(request, key);
    try {
      await client.completeActionOption(projectId, id, option.key, key);
      keys.current.delete(request);
      setMessage("已提交");
      onSaved();
    } catch (cause) {
      setError(describeWriteError(cause));
    } finally {
      sending.current = false;
      setPending(false);
    }
  };
  return {
    choose,
    pending,
    feedback: (
      <RequestFeedback
        interactive
        pending={pending}
        pendingMessage="提交中…"
        error={error}
        message={message}
      />
    ),
  };
}
