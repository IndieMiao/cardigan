import {
  cloneElement,
  createContext,
  type ReactElement,
  type ReactNode,
  type Ref,
  type RefObject,
  type SyntheticEvent,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import * as TooltipPrimitive from "./ui/tooltip.js";

export interface TooltipProps {
  readonly content: ReactNode;
  readonly children: ReactElement;
  readonly side?: "top" | "right" | "bottom" | "left";
  readonly className?: string;
  /** Opt in only when the hint text itself must be selectable for copying. */
  readonly selectable?: boolean;
  /** Keep long details within the viewport; scroll with the pointer or trigger's keys. */
  readonly scrollable?: boolean;
  /** Place a top hint above this closest ancestor, keeping its header visible. */
  readonly clearAbove?: string | undefined;
}

/**
 * Gap between trigger and hint. C-691 dropped the arrow (tips share the avatar
 * card's edge, which has none); Radix used to add its 5px height to the offset,
 * so it is kept here and the hint opens exactly where it did.
 */
const OFFSET = 6 + 5;

/**
 * C-1010: tooltips below mount their hint machinery on first use. A board card
 * has ~8 tooltips and mounting them all held up the board's first paint. The
 * trigger element itself never changes, so focus and references stay valid.
 */
const Deferred = createContext(false);
export function DeferredTooltips({ children }: { children: ReactNode }) {
  return <Deferred value={true}>{children}</Deferred>;
}

/** Small text hint for icon buttons and metadata. */
export function Tooltip(props: TooltipProps) {
  const deferred = useContext(Deferred);
  const { content, children } = props;
  if (content === undefined || content === null || content === "")
    return children;
  return deferred ? (
    <DeferredTooltip {...props} />
  ) : (
    <ArmedTooltip {...props} />
  );
}

type Handler = (event: SyntheticEvent) => void;
/** The trigger events Radix listens to; the element forwards them once armed. */
const TRIGGER_EVENTS = [
  "onPointerMove",
  "onPointerLeave",
  "onPointerDown",
  "onFocus",
  "onBlur",
  "onClick",
  "onKeyDown",
] as const;
interface Anchor {
  /** The trigger element, rendered by `DeferredTooltip`. */
  readonly target: RefObject<HTMLElement | null>;
  /** Radix's trigger props, for the element to forward its events to. */
  readonly sink: { current: Record<string, unknown> | undefined };
  /** Armed by keyboard focus: open at once, as focusing a trigger does. */
  readonly open: boolean;
  /** Armed by a pointer move: Radix sees it after mounting. */
  readonly replay: SyntheticEvent | undefined;
  /** The element sets its own description; leave it alone. */
  readonly ownDescription: boolean;
}

function setRef<T>(ref: Ref<T> | undefined, value: T | null) {
  if (typeof ref === "function") ref(value);
  else if (ref) ref.current = value;
}

function DeferredTooltip(props: TooltipProps) {
  const { children } = props;
  const own = children.props as Record<string, unknown> & {
    ref?: Ref<HTMLElement>;
  };
  const target = useRef<HTMLElement | null>(null);
  const sink = useRef<Record<string, unknown> | undefined>(undefined);
  const pointerDown = useRef(false);
  const [armed, setArmed] = useState<
    { open: boolean; replay: SyntheticEvent | undefined } | undefined
  >();
  const handlers = Object.fromEntries(
    TRIGGER_EVENTS.map((name) => [
      name,
      (event: SyntheticEvent) => {
        (own[name] as Handler | undefined)?.(event);
        const radix = sink.current?.[name] as Handler | undefined;
        if (radix) return radix(event);
        if (armed) return;
        const pointer = event as SyntheticEvent & { pointerType?: string };
        if (name === "onPointerMove" && pointer.pointerType !== "touch")
          setArmed({ open: false, replay: event });
        else if (name === "onPointerDown") {
          // As Radix does: a press that focuses the element does not open it.
          pointerDown.current = true;
          document.addEventListener(
            "pointerup",
            () => {
              pointerDown.current = false;
            },
            { once: true },
          );
        } else if (name === "onFocus")
          setArmed({ open: !pointerDown.current, replay: undefined });
      },
    ]),
  );
  return (
    <>
      {cloneElement(children, {
        ...handlers,
        ref: (node: HTMLElement | null) => {
          target.current = node;
          setRef(own.ref, node);
        },
      } as Record<string, unknown>)}
      {armed && (
        <ArmedTooltip
          {...props}
          anchor={{
            target,
            sink,
            open: armed.open,
            replay: armed.replay,
            ownDescription: own["aria-describedby"] !== undefined,
          }}
        />
      )}
    </>
  );
}

/**
 * Stands in for the trigger element inside Radix: hands Radix the real element
 * and its props back to `DeferredTooltip`; renders nothing itself.
 */
function TriggerProxy({
  anchor,
  ref,
  ...props
}: Record<string, unknown> & { anchor: Anchor; ref?: Ref<HTMLElement> }) {
  useLayoutEffect(() => {
    anchor.sink.current = props;
  });
  useLayoutEffect(() => {
    setRef(ref, anchor.target.current);
    return () => setRef(ref, null);
  }, [ref, anchor.target]);
  const description = props["aria-describedby"];
  useLayoutEffect(() => {
    const element = anchor.target.current;
    if (!element || anchor.ownDescription) return;
    if (typeof description === "string")
      element.setAttribute("aria-describedby", description);
    else element.removeAttribute("aria-describedby");
  }, [description, anchor]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: replay the arming move once, on mount.
  useLayoutEffect(() => {
    if (anchor.replay)
      (anchor.sink.current?.onPointerMove as Handler | undefined)?.(
        anchor.replay,
      );
  }, []);
  useEffect(
    () => () => {
      anchor.sink.current = undefined;
    },
    [anchor.sink],
  );
  return null;
}

function ArmedTooltip({
  content,
  children,
  side = "top",
  className = "",
  selectable = false,
  scrollable = false,
  clearAbove,
  anchor,
}: TooltipProps & { anchor?: Anchor }) {
  const trigger = useRef<HTMLButtonElement>(null);
  const scrollArea = useRef<HTMLElement>(null);
  const [open, setOpen] = useState(anchor?.open ?? false);
  const [sideOffset, setSideOffset] = useState(OFFSET);
  const [collisionPadding, setCollisionPadding] = useState(0);
  const prepare = () => {
    const element = trigger.current;
    if (scrollable && element)
      setCollisionPadding(
        Number.parseFloat(
          getComputedStyle(element).getPropertyValue("--ui-space-2"),
        ) || 0,
      );
    const boundary = clearAbove && element?.closest(clearAbove);
    setSideOffset(
      OFFSET +
        (side === "top" && element && boundary
          ? Math.max(
              0,
              element.getBoundingClientRect().top -
                boundary.getBoundingClientRect().top,
            )
          : 0),
    );
  };
  // An instance armed by focus starts open, without an open change to measure in.
  // biome-ignore lint/correctness/useExhaustiveDependencies: measured once, on mount.
  useLayoutEffect(() => {
    if (anchor?.open) prepare();
  }, []);
  return (
    <TooltipPrimitive.Provider delayDuration={1000} skipDelayDuration={0}>
      <TooltipPrimitive.Root
        open={scrollable ? open : undefined}
        defaultOpen={anchor?.open}
        onOpenChange={(open) => {
          // Keep keyboard details open during pointer transit or focus scrolling.
          if (
            !open &&
            scrollable &&
            (scrollArea.current === document.activeElement ||
              trigger.current === document.activeElement)
          )
            return;
          if (scrollable) setOpen(open);
          if (open) prepare();
        }}
      >
        <TooltipPrimitive.Trigger
          ref={trigger}
          asChild
          onClick={scrollable ? () => setOpen(false) : undefined}
          onBlur={(event) => {
            if (scrollArea.current?.contains(event.relatedTarget))
              event.preventDefault();
          }}
          onKeyDown={(event) => {
            const area = scrollArea.current;
            if (
              !area ||
              event.defaultPrevented ||
              event.altKey ||
              event.ctrlKey ||
              event.metaKey ||
              area.scrollHeight <= area.clientHeight
            )
              return;
            if (event.key === "Tab" && !event.shiftKey) {
              area.focus();
              event.preventDefault();
              return;
            }
            const style = getComputedStyle(area);
            const line =
              Number.parseFloat(style.lineHeight) ||
              Number.parseFloat(style.fontSize);
            const page = Math.max(line, area.clientHeight - line);
            let top = area.scrollTop;
            switch (event.key) {
              case "ArrowDown":
                top += line;
                break;
              case "ArrowUp":
                top -= line;
                break;
              case "PageDown":
                top += page;
                break;
              case "PageUp":
                top -= page;
                break;
              case "Home":
                top = 0;
                break;
              case "End":
                top = area.scrollHeight;
                break;
              default:
                return;
            }
            area.scrollTop = Math.max(
              0,
              Math.min(top, area.scrollHeight - area.clientHeight),
            );
            event.preventDefault();
          }}
        >
          {anchor ? <TriggerProxy anchor={anchor} /> : children}
        </TooltipPrimitive.Trigger>
        <TooltipPrimitive.Portal>
          <TooltipPrimitive.Content
            className={`tooltip-content ${className}`}
            data-passive={selectable || scrollable ? undefined : ""}
            // Override Radix's pointer-events: auto inside modal layers too.
            style={{
              pointerEvents: selectable || scrollable ? undefined : "none",
            }}
            side={side}
            sideOffset={sideOffset}
            collisionPadding={scrollable ? collisionPadding : undefined}
            onEscapeKeyDown={
              scrollable
                ? () => {
                    if (scrollArea.current === document.activeElement)
                      trigger.current?.focus();
                    setOpen(false);
                  }
                : undefined
            }
            onPointerDownOutside={scrollable ? () => setOpen(false) : undefined}
          >
            {scrollable ? (
              <section
                ref={scrollArea}
                className="ui-tooltip-scrollarea"
                aria-label="提示详情"
                // biome-ignore lint/a11y/noNoninteractiveTabindex: Scrollable text needs a keyboard focus target.
                tabIndex={0}
                onBlur={(event) => {
                  if (event.relatedTarget !== trigger.current) setOpen(false);
                }}
                onKeyDown={(event) => {
                  if (event.key !== "Tab") return;
                  // Resume the trigger's tab order instead of the portal's.
                  trigger.current?.focus();
                  if (event.shiftKey) event.preventDefault();
                  else setOpen(false);
                }}
              >
                {content}
              </section>
            ) : (
              content
            )}
          </TooltipPrimitive.Content>
        </TooltipPrimitive.Portal>
      </TooltipPrimitive.Root>
    </TooltipPrimitive.Provider>
  );
}
