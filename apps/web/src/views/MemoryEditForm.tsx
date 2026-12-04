import {
  MEMORY_ASSET_MAX_BYTES,
  MEMORY_KINDS,
  MEMORY_LOADS,
  MEMORY_SOURCE_KINDS,
  type MemoryAssetPolarity,
  type MemoryAssetRef,
  type MemoryKind,
  type MemoryLoad,
  type MemorySourceKind,
} from "@cardigan/domain";
import { useEffect, useRef, useState } from "react";
import { ApiError, describeError } from "../api.js";
import {
  SettingsDialogActions,
  SettingsDialogFields,
  SettingsDrawerFeedback,
  SettingsFileButton,
  SettingsRowActions,
  SettingsSection,
  SettingsWarning,
} from "../components/layout/SettingsLayout.js";
import { RequestFeedback } from "../components/RequestFeedback.js";
import { Button } from "../components/ui/button.js";
import { Checkbox } from "../components/ui/checkbox.js";
import { Input } from "../components/ui/input.js";
import { SelectControl } from "../components/ui/select-control.js";
import { Textarea } from "../components/ui/textarea.js";
import {
  MEMORY_KIND_LABELS,
  MEMORY_LOAD_LABELS,
  MEMORY_POLARITY_LABELS,
  MEMORY_SOURCE_LABELS,
  type MemoryAsset,
  type MemoryClient,
  type MemoryDetail,
  type MemoryRevision,
  type MemorySaveInput,
} from "../memory-api.js";
import { MemoryRevisionDiff } from "./MemoryDiff.js";
import { MemoryGallery } from "./MemoryGallery.js";

const IMAGE_TYPES = "image/png,image/jpeg,image/webp,image/gif";
const KEY = /^[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)*$/u;

interface Draft {
  readonly key: string;
  readonly kind: MemoryKind;
  readonly owner_confirm: boolean;
  readonly title: string;
  readonly summary: string;
  readonly body: string;
  readonly load: MemoryLoad;
  readonly roles: string;
  readonly capabilities: string;
  readonly tags: string;
  readonly paths: string;
  readonly sources: readonly { kind: MemorySourceKind; ref: string }[];
  readonly review_after: string;
  readonly assets: readonly MemoryAssetRef[];
  readonly reason: string;
}

const join = (values: readonly string[]) => values.join(", ");
const split = (value: string) =>
  value
    .split(/[,，、\s]+/u)
    .map((part) => part.trim())
    .filter(Boolean);

function draftOf(detail: MemoryDetail | undefined): Draft {
  const r = detail?.current ?? detail?.revisions[0];
  return {
    key: detail?.entry.key ?? "",
    kind: detail?.entry.kind ?? "rule",
    owner_confirm: detail?.entry.owner_confirm ?? false,
    title: r?.title ?? "",
    summary: r?.summary ?? "",
    body: r?.body ?? "",
    load: r?.load ?? "on_demand",
    roles: join(r?.applies_to.roles ?? []),
    capabilities: join(r?.applies_to.capabilities ?? []),
    tags: join(r?.applies_to.tags ?? []),
    paths: join(r?.applies_to.paths ?? []),
    sources: r?.sources.map(({ kind, ref }) => ({ kind, ref })) ?? [],
    review_after: r?.review_after ?? "",
    assets: r?.assets ?? [],
    reason: "",
  };
}

/**
 * Only what the owner changed against the version the form started from;
 * sources are always sent (each version states its own). A new entry sends
 * everything.
 */
function patchOf(
  draft: Draft,
  start: Draft,
  isNew: boolean,
): Omit<MemorySaveInput, "base_revision"> {
  const applies = (d: Draft) => ({
    roles: split(d.roles),
    capabilities: split(d.capabilities),
    tags: split(d.tags),
    paths: split(d.paths),
  });
  const same = (a: unknown, b: unknown) =>
    JSON.stringify(a) === JSON.stringify(b);
  const patch: Record<string, unknown> = {
    sources: draft.sources
      .map(({ kind, ref }) => ({ kind, ref: ref.trim() }))
      .filter((s) => s.ref),
  };
  if (isNew) {
    patch.kind = draft.kind;
    patch.owner_confirm = draft.owner_confirm;
  }
  for (const field of ["title", "summary", "body", "load"] as const)
    if (isNew || draft[field] !== start[field]) patch[field] = draft[field];
  if (isNew || !same(applies(draft), applies(start)))
    patch.applies_to = applies(draft);
  if (isNew || draft.review_after !== start.review_after)
    patch.review_after = draft.review_after || null;
  if (!isNew && !same(draft.assets, start.assets)) patch.assets = draft.assets;
  if (draft.reason.trim()) patch.reason = draft.reason.trim();
  return patch as Omit<MemorySaveInput, "base_revision">;
}

function readBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () =>
      resolve(String(reader.result).replace(/^data:[^,]*,/u, ""));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

/**
 * C-885: the owner's edit form. 保存 sends one write that becomes one new
 * confirmed version, including images uploaded meanwhile (an upload only
 * stores the file; the saved version lists it). The save names the version
 * it started from; if someone changed the entry first, the form keeps the
 * draft, shows what changed and offers to save it on the latest version.
 */
export function MemoryEditForm({
  client,
  detail,
  onDirtyChange,
  onCancel,
  onLatest,
  onSaved,
}: {
  client: MemoryClient;
  detail: MemoryDetail | undefined;
  onDirtyChange: (dirty: boolean) => void;
  onCancel: () => void;
  /** The entry moved on: reload it to compare and to save on top of it. */
  onLatest: () => void;
  onSaved: (revision: number, key: string) => void;
}) {
  const isNew = detail === undefined;
  // The version the edit started from, fixed for the life of the form.
  const [start] = useState(() => ({
    draft: draftOf(detail),
    revision: detail?.current ?? null,
  }));
  const [draft, setDraft] = useState(start.draft);
  const [base, setBase] = useState<MemoryRevision | null>(start.revision);
  const [extraAssets, setExtraAssets] = useState<readonly MemoryAsset[]>([]);
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState("");
  const [conflict, setConflict] = useState(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const set = <K extends keyof Draft>(field: K, value: Draft[K]) =>
    setDraft((old) => ({ ...old, [field]: value }));
  const patch = patchOf(draft, start.draft, isNew);
  const dirty =
    JSON.stringify(draft) !== JSON.stringify(start.draft) ||
    extraAssets.length > 0;
  useEffect(() => {
    onDirtyChange(dirty);
  }, [dirty, onDirtyChange]);
  useEffect(() => () => onDirtyChange(false), [onDirtyChange]);
  const latest = detail?.current ?? null;
  const moved = !isNew && latest?.id !== base?.id;
  const assets = [...(detail?.assets ?? []), ...extraAssets];
  const keyValid = !isNew || KEY.test(draft.key);
  const missing = [
    ...(keyValid ? [] : ["键只能用小写字母、数字和 . _ -，用 / 分组"]),
    ...(draft.title.trim() ? [] : ["标题不能为空"]),
    ...(draft.summary.trim() ? [] : ["摘要不能为空"]),
  ];

  const save = async (on: MemoryRevision | null) => {
    if (busy || uploading || missing.length) return;
    setBusy(true);
    setError("");
    try {
      const key = isNew ? draft.key : (detail?.entry.key ?? "");
      // Sources never carry over between versions: unless the owner edited
      // them, a save on a newer version keeps that version's sources.
      const sourcesEdited =
        JSON.stringify(draft.sources) !== JSON.stringify(start.draft.sources);
      const result = await client.save(key, {
        ...patch,
        ...(!sourcesEdited && on && on.id !== start.revision?.id
          ? { sources: on.sources.map(({ kind, ref }) => ({ kind, ref })) }
          : {}),
        base_revision: on?.number ?? null,
      });
      if (alive.current) onSaved(result.revision?.number ?? 0, key);
    } catch (cause) {
      if (!alive.current) return;
      if (cause instanceof ApiError && cause.code === "stale_target") {
        setConflict(true);
        onLatest();
      }
      setError(describeError(cause));
    } finally {
      if (alive.current) setBusy(false);
    }
  };

  const upload = async (file: File | undefined, replace?: string) => {
    if (!file || !detail) return;
    if (file.size > MEMORY_ASSET_MAX_BYTES) {
      setError("参考图最大 10 MiB");
      return;
    }
    setUploading(true);
    setError("");
    try {
      const { asset } = await client.upload(detail.entry.key, {
        filename: file.name,
        mime: file.type,
        base64: await readBase64(file),
      });
      if (!alive.current) return;
      setExtraAssets((old) => [...old, asset]);
      setDraft((old) => ({
        ...old,
        assets: replace
          ? old.assets.map((a) =>
              a.asset_id === replace ? { ...a, asset_id: asset.id } : a,
            )
          : [
              ...old.assets,
              { asset_id: asset.id, caption: "", polarity: "neutral" },
            ],
      }));
    } catch (cause) {
      if (alive.current) setError(describeError(cause));
    } finally {
      if (alive.current) setUploading(false);
    }
  };

  const setAsset = (id: string, change: Partial<MemoryAssetRef>) =>
    set(
      "assets",
      draft.assets.map((a) => (a.asset_id === id ? { ...a, ...change } : a)),
    );

  return (
    <form
      aria-label={isNew ? "新建记忆" : "编辑记忆"}
      onSubmit={(event) => {
        event.preventDefault();
        void save(base);
      }}
    >
      <SettingsDrawerFeedback>
        <RequestFeedback
          interactive
          pending={busy || uploading}
          pendingMessage={uploading ? "正在上传参考图…" : "保存中…"}
          error={error}
        />
      </SettingsDrawerFeedback>
      {moved && latest && base && (
        <SettingsSection
          title={`r${base.number} 之后已有新版本 r${latest.number}`}
        >
          <MemoryRevisionDiff
            from={base}
            to={latest}
            fromTitle={`r${base.number}（编辑起点）`}
            toTitle={`r${latest.number}（最新）`}
            assets={assets}
            href={client.assetHref}
          />
          {conflict && (
            <SettingsRowActions>
              <Button onClick={onCancel}>放弃我的修改</Button>
              <Button
                variant="primary"
                disabled={busy}
                onClick={() => {
                  setBase(latest);
                  setConflict(false);
                  void save(latest);
                }}
              >
                在 r{latest.number} 上保存我的修改
              </Button>
            </SettingsRowActions>
          )}
        </SettingsSection>
      )}
      <SettingsDialogFields>
        {isNew && (
          <>
            <label>
              键
              <Input
                value={draft.key}
                aria-invalid={(draft.key !== "" && !keyValid) || undefined}
                placeholder="art/palette"
                onChange={(e) => set("key", e.target.value.trim())}
              />
            </label>
            <label>
              类型
              <SelectControl
                value={draft.kind}
                onValueChange={(v) => set("kind", v as MemoryKind)}
              >
                {MEMORY_KINDS.map((kind) => (
                  <option key={kind} value={kind}>
                    {MEMORY_KIND_LABELS[kind]}
                  </option>
                ))}
              </SelectControl>
            </label>
            <label>
              <Checkbox
                checked={draft.owner_confirm}
                onCheckedChange={(v) => set("owner_confirm", v === true)}
              />
              需所有者确认
            </label>
          </>
        )}
        <label>
          标题
          <Input
            value={draft.title}
            onChange={(e) => set("title", e.target.value)}
          />
        </label>
        <label>
          摘要
          <Textarea
            rows={3}
            value={draft.summary}
            onChange={(e) => set("summary", e.target.value)}
          />
        </label>
        <label>
          正文
          <Textarea
            rows={12}
            value={draft.body}
            onChange={(e) => set("body", e.target.value)}
          />
        </label>
        <label>
          加载方式
          <SelectControl
            value={draft.load}
            onValueChange={(v) => set("load", v as MemoryLoad)}
          >
            {MEMORY_LOADS.map((load) => (
              <option key={load} value={load}>
                {MEMORY_LOAD_LABELS[load]}
              </option>
            ))}
          </SelectControl>
        </label>
        <label>
          适用角色（逗号分隔）
          <Input
            value={draft.roles}
            onChange={(e) => set("roles", e.target.value)}
          />
        </label>
        <label>
          适用能力（逗号分隔）
          <Input
            value={draft.capabilities}
            onChange={(e) => set("capabilities", e.target.value)}
          />
        </label>
        <label>
          标签（逗号分隔）
          <Input
            value={draft.tags}
            onChange={(e) => set("tags", e.target.value)}
          />
        </label>
        <label>
          路径（逗号分隔）
          <Input
            value={draft.paths}
            onChange={(e) => set("paths", e.target.value)}
          />
        </label>
        <fieldset>
          <legend>来源</legend>
          {draft.sources.map((source, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: sources are edited in place.
            <SettingsRowActions key={index}>
              <SelectControl
                aria-label={`来源 ${index + 1} 类型`}
                value={source.kind}
                onValueChange={(v) =>
                  set(
                    "sources",
                    draft.sources.map((s, i) =>
                      i === index ? { ...s, kind: v as MemorySourceKind } : s,
                    ),
                  )
                }
              >
                {MEMORY_SOURCE_KINDS.map((kind) => (
                  <option key={kind} value={kind}>
                    {MEMORY_SOURCE_LABELS[kind]}
                  </option>
                ))}
              </SelectControl>
              <Input
                aria-label={`来源 ${index + 1}`}
                value={source.ref}
                onChange={(e) =>
                  set(
                    "sources",
                    draft.sources.map((s, i) =>
                      i === index ? { ...s, ref: e.target.value } : s,
                    ),
                  )
                }
              />
              <Button
                aria-label={`移除来源 ${index + 1}`}
                onClick={() =>
                  set(
                    "sources",
                    draft.sources.filter((_, i) => i !== index),
                  )
                }
              >
                移除
              </Button>
            </SettingsRowActions>
          ))}
          <SettingsRowActions>
            <Button
              onClick={() =>
                set("sources", [...draft.sources, { kind: "quote", ref: "" }])
              }
            >
              添加来源
            </Button>
          </SettingsRowActions>
        </fieldset>
        <label>
          复核日期
          <Input
            type="date"
            value={draft.review_after}
            onChange={(e) => set("review_after", e.target.value)}
          />
        </label>
        {!isNew && (
          <fieldset>
            <legend>参考图</legend>
            {draft.assets.length > 0 && (
              <MemoryGallery
                label="参考图"
                refs={draft.assets}
                assets={assets}
                href={client.assetHref}
                footer={(ref, index) => (
                  <SettingsDialogFields>
                    <Input
                      aria-label={`图片 ${index + 1} 说明`}
                      value={ref.caption}
                      onChange={(e) =>
                        setAsset(ref.asset_id, { caption: e.target.value })
                      }
                    />
                    <SettingsRowActions>
                      <SelectControl
                        aria-label={`图片 ${index + 1} 标记`}
                        value={ref.polarity}
                        onValueChange={(v) =>
                          setAsset(ref.asset_id, {
                            polarity: v as MemoryAssetPolarity,
                          })
                        }
                      >
                        {(["positive", "negative", "neutral"] as const).map(
                          (p) => (
                            <option key={p} value={p}>
                              {MEMORY_POLARITY_LABELS[p]}
                            </option>
                          ),
                        )}
                      </SelectControl>
                      <SettingsFileButton
                        label="替换"
                        accept={IMAGE_TYPES}
                        disabled={uploading || busy}
                        onFile={(file) => void upload(file, ref.asset_id)}
                      />
                      <Button
                        aria-label={`移除图片 ${index + 1}`}
                        onClick={() =>
                          set(
                            "assets",
                            draft.assets.filter(
                              (a) => a.asset_id !== ref.asset_id,
                            ),
                          )
                        }
                      >
                        移除
                      </Button>
                    </SettingsRowActions>
                  </SettingsDialogFields>
                )}
              />
            )}
            <SettingsRowActions>
              <SettingsFileButton
                label="添加参考图"
                accept={IMAGE_TYPES}
                disabled={uploading || busy}
                onFile={(file) => void upload(file)}
              />
            </SettingsRowActions>
          </fieldset>
        )}
        <label>
          修改原因
          <Input
            value={draft.reason}
            onChange={(e) => set("reason", e.target.value)}
          />
        </label>
        {missing.length > 0 && dirty && (
          <SettingsWarning>
            <ul aria-label="填写提示">
              {missing.map((hint) => (
                <li key={hint}>{hint}</li>
              ))}
            </ul>
          </SettingsWarning>
        )}
      </SettingsDialogFields>
      <SettingsDialogActions>
        <Button onClick={onCancel} disabled={busy}>
          取消
        </Button>
        <Button
          type="submit"
          variant="primary"
          disabled={busy || uploading || !dirty || missing.length > 0}
        >
          {isNew ? "创建" : "保存为新版本"}
        </Button>
      </SettingsDialogActions>
    </form>
  );
}
