import type { MemoryAssetPolarity, MemoryAssetRef } from "@cardigan/domain";
import { type ReactNode, useState } from "react";
import { StatusTag } from "../components/Foundation.js";
import { Lightbox } from "../components/Lightbox.js";
import {
  AttachmentThumb,
  AttachmentTile,
  AttachmentTileGrid,
} from "../components/layout/AttachmentTileLayout.js";
import { ImageUnavailableIcon } from "../components/ui/icons.js";
import type { MemoryAsset } from "../memory-api.js";
import { MEMORY_POLARITY_LABELS } from "../memory-api.js";
import { formatBytes } from "../shared-files-api.js";

const POLARITY_STATUS: Readonly<Record<MemoryAssetPolarity, string>> = {
  positive: "passed",
  negative: "rejected",
  neutral: "superseded",
};

/** 正例 / 反例 / 说明 as a status tag (shape, text and colour). */
export function PolarityTag({ polarity }: { polarity: MemoryAssetPolarity }) {
  return (
    <StatusTag
      status={POLARITY_STATUS[polarity]}
      label={MEMORY_POLARITY_LABELS[polarity]}
    />
  );
}

/**
 * C-885: a revision's reference images as the shared attachment tiles, in
 * the revision's order; a thumbnail opens the lightbox over all of them.
 * `footer` adds per-image controls (the edit form's caption and polarity).
 */
export function MemoryGallery({
  label,
  refs,
  assets,
  href,
  footer,
}: {
  label: string;
  refs: readonly MemoryAssetRef[];
  assets: readonly MemoryAsset[];
  href: (assetId: string) => string;
  footer?: (ref: MemoryAssetRef, index: number) => ReactNode;
}) {
  const [open, setOpen] = useState<number>();
  const [failed, setFailed] = useState<ReadonlySet<string>>(new Set());
  const byId = new Map(assets.map((a) => [a.id, a]));
  const name = (ref: MemoryAssetRef) =>
    byId.get(ref.asset_id)?.filename ?? ref.asset_id;
  return (
    <>
      <AttachmentTileGrid label={label}>
        {refs.map((ref, index) => {
          const asset = byId.get(ref.asset_id);
          return (
            <AttachmentTile
              key={ref.asset_id}
              attachmentId={ref.asset_id}
              kind="media"
              media={
                <AttachmentThumb
                  aria-label={`预览 ${name(ref)}`}
                  onClick={() => setOpen(index)}
                >
                  {failed.has(ref.asset_id) ? (
                    <ImageUnavailableIcon />
                  ) : (
                    <img
                      src={href(ref.asset_id)}
                      alt={ref.caption || name(ref)}
                      loading="lazy"
                      onError={() =>
                        setFailed((old) => new Set(old).add(ref.asset_id))
                      }
                    />
                  )}
                </AttachmentThumb>
              }
              name={name(ref)}
              uploader={<PolarityTag polarity={ref.polarity} />}
              facts={
                <span>
                  {ref.asset_id}
                  {asset ? ` · ${formatBytes(asset.size)}` : ""}
                </span>
              }
              factsTip={`${ref.asset_id}${asset ? ` · ${asset.mime} · ${formatBytes(asset.size)}` : ""}`}
              note={ref.caption || undefined}
              download={href(ref.asset_id)}
              footer={footer?.(ref, index)}
            />
          );
        })}
      </AttachmentTileGrid>
      <Lightbox
        open={open !== undefined}
        onOpenChange={(next) => {
          if (!next) setOpen(undefined);
        }}
        images={refs.map((ref) => ({
          src: href(ref.asset_id),
          alt: ref.caption || name(ref),
          caption: `${MEMORY_POLARITY_LABELS[ref.polarity]}${ref.caption ? `：${ref.caption}` : ""}`,
        }))}
        index={open ?? 0}
        onIndexChange={setOpen}
      />
    </>
  );
}
