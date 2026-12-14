import { lazy, Suspense, useRef, useState } from "react";
import { useProjectRole } from "../current-member.js";
import type { CreateCardProps } from "./CreateCardDialog.js";
import { Button } from "./ui/button.js";

// C-1010: the form (uploads, templates, discard dialog) loads on first use, not with the board.
const loadDialog = () => import("./CreateCardDialog.js");
const CreateCardDialog = lazy(() =>
  loadDialog().then((m) => ({ default: m.CreateCardDialog })),
);

/** C-684: the cards page's standing entry; a person opens a story by default. */
export function CreateCardButton(props: CreateCardProps) {
  const [open, setOpen] = useState(false);
  // Mounted from the first click on, so the form keeps its state like before.
  const [used, setUsed] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  // C-988 (ADR 0013 §7.1): an observer only reads.
  const role = useProjectRole();
  if (role === "observer") return null;
  const prefetch = () => void loadDialog().catch(() => undefined);
  return (
    <>
      <Button
        ref={trigger}
        variant="primary"
        aria-haspopup="dialog"
        aria-expanded={open}
        onPointerEnter={prefetch}
        onFocus={prefetch}
        onClick={() => {
          setUsed(true);
          setOpen(true);
        }}
      >
        新建需求
      </Button>
      {used && (
        <Suspense fallback={null}>
          <CreateCardDialog
            {...props}
            open={open}
            setOpen={setOpen}
            restoreFocus={() => trigger.current?.focus()}
          />
        </Suspense>
      )}
    </>
  );
}
