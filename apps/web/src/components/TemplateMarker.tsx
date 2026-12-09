import { type CardTemplateIcon, isCardTemplateIcon } from "@cardigan/domain";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { CardTemplateInfo, CardView } from "../api.js";
import { TemplateTag } from "./layout/TemplateTagLayout.js";
import { IconButton } from "./ui/button.js";

/** C-411 B: neutral shapes express template identity, never priority or gates. */
export const TEMPLATE_GLYPHS = {
  dev: {
    name: "开发卡",
    shape: "代码括号",
    path: "m7 5-5 5 5 5m6-10 5 5-5 5m-2-12-2 14",
  },
  product: {
    name: "产品卡",
    shape: "立方体",
    path: "m10 2 7 4v8l-7 4-7-4V6Zm-7 4 7 4 7-4m-7 4v8",
  },
  integration: {
    name: "集成验证",
    shape: "相连方块",
    path: "M3 3h5v6H3zM12 11h5v6h-5zM8 6h5v5M7 14h5M5 9v5h2",
  },
  fast_patch: {
    name: "快速补丁",
    shape: "闪电",
    path: "m11 2-7 9h5l-1 7 8-10h-6Z",
  },
  design: {
    name: "设计稿",
    shape: "画笔",
    path: "m3 13 9-9 4 4-9 9-5 1Zm7-7 4 4M3 13l4 4m6-14 1-1 4 4-1 1",
  },
  artifact: {
    name: "产出物",
    shape: "折角文档",
    path: "M4 2h8l4 4v12H4Zm8 0v5h4M7 11h6m-6 3h4",
  },
  general: {
    name: "通用任务",
    shape: "夹板",
    path: "M5 4H3v14h14V4h-2M7 2h6v4H7ZM6 10h8m-8 4h5",
  },
  story: {
    name: "需求卡",
    shape: "对话气泡",
    path: "M3 3h14v11H9l-4 4v-4H3Zm3 5.5h1m2.5 0h1m2.5 0h1",
  },
  ui: {
    name: "界面卡",
    shape: "浏览器窗口",
    path: "M2 3h16v14H2Zm0 4h16M5 5h.01M8 5h.01",
  },
  release: {
    name: "打包发布",
    shape: "带向上箭头的包裹",
    path: "M3 7h14v11H3Zm0 0 2-4h10l2 4m-7 9v-6m-2.5 2.5L10 10l2.5 2.5",
  },
  experiment: {
    name: "实验",
    shape: "烧瓶",
    path: "M7.5 2h5M9 2v5l-5 9.2A1.2 1.2 0 0 0 5 18h10a1.2 1.2 0 0 0 1-1.8L11 7V2M6 13h8",
  },
  frame: {
    name: "画框",
    shape: "画框",
    path: "M2 2h16v16H2Zm3 3h10v10H5Z",
  },
  custom: {
    name: "自定义或未知模板",
    shape: "六边形内框",
    path: "m10 2 7 4v8l-7 4-7-4V6ZM7 7h6v6H7Z",
  },
} as const satisfies Record<
  CardTemplateIcon,
  { name: string; shape: string; path: string }
>;
type Glyph = CardTemplateIcon;

export function TemplateGlyph({ kind }: { kind: Glyph }) {
  return (
    <span className="template-marker-ink" data-template-glyph={kind}>
      <svg
        viewBox="0 0 20 20"
        aria-hidden="true"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d={TEMPLATE_GLYPHS[kind].path} />
      </svg>
    </span>
  );
}

export function templateIdentity(
  card: Pick<CardView, "template" | "template_version">,
  info?: CardTemplateInfo | null,
) {
  const version = card.template_version;
  // C-771: like the server (cardTemplate), a card that recorded no version is
  // bound to v1; the label still says the version was not recorded.
  const matched =
    info?.id === card.template && info?.version === (version ?? 1)
      ? info
      : undefined;
  const builtin = matched?.builtin === true;
  // C-868: builtins draw their own id; a project template draws the icon it
  // registered; anything unknown or unset falls back to the custom hexagon.
  const kind: Glyph =
    builtin && card.template && Object.hasOwn(TEMPLATE_GLYPHS, card.template)
      ? (card.template as Glyph)
      : matched && !builtin && isCardTemplateIcon(matched.icon)
        ? matched.icon
        : "custom";
  const name =
    matched?.title ||
    (card.template ? `未识别模板（${card.template}）` : "未知模板");
  return {
    kind,
    name,
    label: `模板：${name} · ${version === undefined ? "版本未记录" : `v${version}`}`,
    omitted: builtin && card.template === "dev" && version === 2,
    /** C-947: the builtin experiment never merges; boards and details say so. */
    experiment: builtin && card.template === "experiment",
  };
}

/** C-947: “实验” beside the status of a builtin experiment card. */
export function TemplateTagFor({
  card,
  info,
}: {
  card: Pick<CardView, "template" | "template_version">;
  info?: CardTemplateInfo | null | undefined;
}) {
  return templateIdentity(card, info).experiment ? (
    <TemplateTag>{TEMPLATE_GLYPHS.experiment.name}</TemplateTag>
  ) : null;
}

/** C-816: custom, copied and unresolved templates share one filter value
 * (template ids never start with "_"), matching the server's card filter. */
export const CUSTOM_TEMPLATE_FILTER = "_custom";
export function templateFilterOption(
  card: Pick<CardView, "template" | "template_version">,
  info?: CardTemplateInfo | null,
): { value: string; label: string } {
  const builtin =
    info?.builtin === true &&
    info.id === card.template &&
    info.version === (card.template_version ?? 1);
  return builtin && card.template
    ? { value: card.template, label: info.title }
    : { value: CUSTOM_TEMPLATE_FILTER, label: TEMPLATE_GLYPHS.custom.name };
}

export function TemplateMarker({
  card,
  info,
  force = false,
}: {
  card: Pick<CardView, "template" | "template_version">;
  info?: CardTemplateInfo | null | undefined;
  force?: boolean;
}) {
  const { kind, label, omitted } = templateIdentity(card, info);
  const [open, setOpen] = useState(false);
  const [pinned, setPinned] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const tip = useRef<HTMLSpanElement>(null);
  const [position, setPosition] = useState({ top: 0, left: 0 });
  const visible = (force || !omitted) && open;
  const close = () => {
    setOpen(false);
    setPinned(false);
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: A changed card/template must dismiss the pinned hint.
  useEffect(() => {
    setOpen(false);
    setPinned(false);
  }, [label, omitted]);
  useEffect(() => {
    if (!visible) return;
    const outside = (event: PointerEvent) => {
      if (!trigger.current?.contains(event.target as Node)) {
        setOpen(false);
        setPinned(false);
      }
    };
    const dismiss = () => {
      setOpen(false);
      setPinned(false);
    };
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      // Hover does not move focus. Handle Escape before Radix's document
      // capture listener, even when focus remains on the drawer's close button.
      event.preventDefault();
      event.stopPropagation();
      dismiss();
    };
    document.addEventListener("pointerdown", outside);
    window.addEventListener("keydown", handleEscape, true);
    window.addEventListener("scroll", dismiss, true);
    window.addEventListener("resize", dismiss);
    return () => {
      document.removeEventListener("pointerdown", outside);
      window.removeEventListener("keydown", handleEscape, true);
      window.removeEventListener("scroll", dismiss, true);
      window.removeEventListener("resize", dismiss);
    };
  }, [visible]);
  useLayoutEffect(() => {
    if (!visible || !trigger.current || !tip.current) return;
    const a = trigger.current.getBoundingClientRect(),
      t = tip.current.getBoundingClientRect();
    setPosition({
      left: Math.max(
        12,
        Math.min(a.right - t.width, window.innerWidth - t.width - 12),
      ),
      top:
        a.bottom + t.height + 8 < window.innerHeight
          ? a.bottom + 6
          : Math.max(12, a.top - t.height - 6),
    });
  }, [visible]);
  if (omitted && !force) return null;
  return (
    <>
      <IconButton
        variant="ghost"
        ref={trigger}
        type="button"
        className="template-marker"
        aria-label={label}
        data-state={visible ? "open" : "closed"}
        onPointerEnter={(event) => {
          if (event.pointerType !== "touch") setOpen(true);
        }}
        onPointerLeave={() => {
          if (!pinned && document.activeElement !== trigger.current)
            setOpen(false);
        }}
        onFocus={() => setOpen(true)}
        onBlur={close}
        onClick={() => {
          setPinned(!pinned);
          setOpen(!pinned);
        }}
      >
        <TemplateGlyph kind={kind} />
      </IconButton>
      {/* The button already has the complete accessible name; no duplicate description. */}
      {visible &&
        createPortal(
          <span
            ref={tip}
            className="template-marker-tip ui-tip"
            style={position}
            aria-hidden="true"
          >
            {label}
          </span>,
          document.body,
        )}
    </>
  );
}
