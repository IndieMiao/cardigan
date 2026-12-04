import { useEffect, useRef, useState } from "react";
import {
  allowHash,
  registerHashGuard,
  registerLeaveGuard,
} from "../leave-guard.js";
import { parseRoute, type Route } from "../route.js";
import { SettingsDiscardDialog } from "./layout/SettingsLayout.js";

/**
 * An unsent draft on a card: closing or reloading the tab asks through the
 * browser; links to another page, browser back/forward or a typed hash
 * (C-885), closing the card drawer and `ask(leave)` ask through the dialog
 * titled `title`. `keeps` says which routes still show the draft (default:
 * this card's page or drawer).
 */
export function useDraftLeaveGuard(
  dirty: boolean,
  projectId: string,
  cardId: string,
  forget: () => void,
  title: string,
  keeps?: (route: Route) => boolean,
) {
  const forgetRef = useRef(forget);
  forgetRef.current = forget;
  const keepsRef = useRef(keeps);
  keepsRef.current = keeps;
  const [pending, setPending] = useState<() => void>();
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    const click = (event: MouseEvent) => {
      if (
        event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey
      )
        return;
      const link =
        event.target instanceof Element
          ? event.target.closest<HTMLAnchorElement>("a[href^='#']")
          : null;
      if (!link || link.target === "_blank") return;
      const href = link.getAttribute("href") ?? "";
      if (stays(href)) return;
      event.preventDefault();
      event.stopPropagation();
      setPending(() => () => leaveTo(href));
    };
    // Anchors within this card keep the page and the draft.
    const stays = (hash: string) => {
      const route = parseRoute(hash);
      if (!route || route.projectId !== projectId) return false;
      const custom = keepsRef.current;
      return custom
        ? custom(route)
        : (route.kind === "card" && route.cardId === cardId) ||
            route.filters?.card === cardId;
    };
    const leaveTo = (hash: string) => {
      forgetRef.current();
      allowHash(hash);
      window.location.hash = hash;
    };
    // Back, forward or a typed hash: the address returns, then we ask.
    const unregisterHash = registerHashGuard((hash) => {
      if (stays(hash)) return false;
      setPending(() => () => leaveTo(hash));
      return true;
    });
    // Closing the card drawer (button, Escape, outside click) asks too.
    const unregister = registerLeaveGuard((leave) => {
      setPending(() => () => {
        forgetRef.current();
        leave();
      });
      return true;
    });
    window.addEventListener("beforeunload", warn);
    document.addEventListener("click", click, true);
    return () => {
      unregister();
      unregisterHash();
      window.removeEventListener("beforeunload", warn);
      document.removeEventListener("click", click, true);
    };
  }, [dirty, projectId, cardId]);
  const ask = (leave: () => void) => {
    if (dirty) setPending(() => leave);
    else leave();
  };
  const dialog = (
    <SettingsDiscardDialog
      title={title}
      open={pending !== undefined}
      onKeep={() => setPending(undefined)}
      onDiscard={() => {
        const leave = pending;
        setPending(undefined);
        leave?.();
      }}
    />
  );
  return { ask, dialog };
}
