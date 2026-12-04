import {
  diffMemoryRevisions,
  type MemoryAppliesTo,
  type MemoryAssetRef,
  type MemoryContent,
  type MemorySource,
} from "@cardigan/domain";
import { Fragment, type ReactNode } from "react";
import { IdTag } from "../components/Foundation.js";
import { IdentityRow } from "../components/IdentityRow.js";
import { CompareColumns } from "../components/layout/CompareColumnsLayout.js";
import {
  SettingsDiff,
  SettingsFact,
  SettingsFacts,
  SettingsText,
} from "../components/layout/SettingsLayout.js";
import {
  MEMORY_LOAD_LABELS,
  MEMORY_POLARITY_LABELS,
  MEMORY_SOURCE_LABELS,
  type MemoryAsset,
  type MemoryRevision,
} from "../memory-api.js";
import { routeHash } from "../route.js";
import { MemoryGallery } from "./MemoryGallery.js";

export const MEMORY_FIELD_LABELS: Readonly<
  Record<keyof MemoryContent, string>
> = {
  title: "标题",
  summary: "摘要",
  body: "正文",
  assets: "参考图",
  applies_to: "适用条件",
  load: "加载方式",
  sources: "来源",
  review_after: "复核日期",
};

const list = (values: readonly string[]) =>
  values.length ? values.join("、") : "";

/** `角色 a、b；能力 c` — empty lists left out; all empty = every role. */
export function appliesText(applies: MemoryAppliesTo): string {
  const parts = [
    ["角色", list(applies.roles)],
    ["能力", list(applies.capabilities)],
    ["标签", list(applies.tags)],
    ["路径", list(applies.paths)],
  ]
    .filter(([, value]) => value)
    .map(([label, value]) => `${label} ${value}`);
  return parts.length ? parts.join("；") : "全部角色";
}

function sourceText(source: MemorySource): string {
  return `${MEMORY_SOURCE_LABELS[source.kind]} ${source.ref}`;
}

function assetsText(assets: readonly MemoryAssetRef[]): string {
  return assets.length
    ? assets
        .map(
          (a) =>
            `${a.asset_id}（${MEMORY_POLARITY_LABELS[a.polarity]}${a.caption ? `：${a.caption}` : ""}）`,
        )
        .join("、")
    : "无";
}

const CARD_REF = /^(C-[1-9]\d*)(?:#(\d+))?$/u;
const DECISION_REF = /^Q-[1-9]\d*$/u;

/**
 * A source as a link where the Workbench has a page for it: a card entry
 * (`C-21#12`) opens that timeline entry, a decision (`Q-154`) the decision
 * record; repository paths and quotes stay text.
 */
export function SourceRef({
  projectId,
  source,
}: {
  projectId: string;
  source: MemorySource;
}) {
  const card = CARD_REF.exec(source.ref);
  if (source.kind === "card_entry" && card?.[1])
    return (
      <IdTag
        id={card[1]}
        label={card[2] ? `#${card[2]}` : "卡片"}
        href={routeHash({
          kind: "card",
          projectId,
          cardId: card[1],
          ...(card[2] ? { anchor: `entry-${source.ref}` } : {}),
        })}
      />
    );
  if (source.kind === "decision" && DECISION_REF.test(source.ref))
    return (
      <IdTag
        id={source.ref}
        label={MEMORY_SOURCE_LABELS.decision}
        href={routeHash({
          kind: "decision-history",
          projectId,
          filters: { decision: source.ref },
        })}
      />
    );
  return <span>{sourceText(source)}</span>;
}

export function SourceList({
  projectId,
  sources,
}: {
  projectId: string;
  sources: readonly MemorySource[];
}) {
  if (sources.length === 0) return <>—</>;
  return (
    <IdentityRow as="span">
      {sources.map((source) => (
        <SourceRef
          key={`${source.kind}:${source.ref}`}
          projectId={projectId}
          source={source}
        />
      ))}
    </IdentityRow>
  );
}

function valueText(field: keyof MemoryContent, value: unknown): string {
  switch (field) {
    case "applies_to":
      return appliesText(value as MemoryAppliesTo);
    case "load":
      return MEMORY_LOAD_LABELS[value as MemoryRevision["load"]];
    case "sources":
      return (
        (value as readonly MemorySource[]).map(sourceText).join("、") || "无"
      );
    case "assets":
      return assetsText(value as readonly MemoryAssetRef[]);
    case "review_after":
      return (value as string | null) ?? "无";
    default:
      return String(value) || "（空）";
  }
}

/** Body lines as the role diff shows them: `+` added, `-` removed. */
export function BodyDiff({
  lines,
}: {
  lines: readonly { op: "same" | "added" | "removed"; text: string }[];
}) {
  return (
    <SettingsText>
      {lines.map((line, index) => (
        <SettingsDiff
          // biome-ignore lint/suspicious/noArrayIndexKey: diff lines are positional.
          key={index}
          op={
            line.op === "added"
              ? "add"
              : line.op === "removed"
                ? "remove"
                : undefined
          }
        >
          {line.op === "added" ? "+ " : line.op === "removed" ? "- " : "  "}
          {line.text}
          {"\n"}
        </SettingsDiff>
      ))}
    </SettingsText>
  );
}

/**
 * C-885: what changed from one revision to another: changed fields as
 * “旧 → 新”, the body line by line, and the two image sets side by side.
 */
export function MemoryRevisionDiff({
  from,
  to,
  fromTitle,
  toTitle,
  assets,
  href,
}: {
  from: MemoryRevision;
  to: MemoryRevision;
  fromTitle?: ReactNode;
  toTitle?: ReactNode;
  assets: readonly MemoryAsset[];
  href: (assetId: string) => string;
}) {
  const diff = diffMemoryRevisions(from, to);
  if (diff.changed.length === 0)
    return (
      <p>
        r{from.number} 与 r{to.number} 内容相同
      </p>
    );
  return (
    <SettingsFacts>
      {diff.changed.map((field) => (
        <Fragment key={field}>
          {field === "body" ? (
            <SettingsFact label={MEMORY_FIELD_LABELS.body}>
              <BodyDiff lines={diff.body} />
            </SettingsFact>
          ) : field === "assets" ? (
            <SettingsFact label={MEMORY_FIELD_LABELS.assets}>
              <CompareColumns
                label="参考图对比"
                before={{
                  title: fromTitle ?? `r${from.number}`,
                  content: from.assets.length ? (
                    <MemoryGallery
                      label={`r${from.number} 参考图`}
                      refs={from.assets}
                      assets={assets}
                      href={href}
                    />
                  ) : (
                    "无"
                  ),
                }}
                after={{
                  title: toTitle ?? `r${to.number}`,
                  content: to.assets.length ? (
                    <MemoryGallery
                      label={`r${to.number} 参考图`}
                      refs={to.assets}
                      assets={assets}
                      href={href}
                    />
                  ) : (
                    "无"
                  ),
                }}
              />
            </SettingsFact>
          ) : (
            <SettingsFact label={MEMORY_FIELD_LABELS[field]}>
              <SettingsDiff op="remove">
                {valueText(field, diff.fields[field]?.before)}
              </SettingsDiff>
              {" → "}
              <SettingsDiff op="add">
                {valueText(field, diff.fields[field]?.after)}
              </SettingsDiff>
            </SettingsFact>
          )}
        </Fragment>
      ))}
    </SettingsFacts>
  );
}
