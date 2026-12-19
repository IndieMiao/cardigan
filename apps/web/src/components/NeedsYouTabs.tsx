import {
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import type {
  CardiganClient,
  NeedsCounts,
  NeedsPage,
  NeedsTab,
} from "../api.js";
import { useNeedsResource } from "../useNeedsResource.js";
import { useResource } from "../useResource.js";
import { FilterSelect } from "./FilterSelect.js";
import { PageTitle } from "./Foundation.js";
import { NeedsToolbar } from "./layout/NeedsRowLayout.js";
import { Feedback } from "./Operations.js";
import { PageToolbar } from "./PageToolbar.js";
import { RequestFeedbackScope } from "./RequestFeedback.js";
import { Skeleton } from "./ui/skeleton.js";

/**
 * C-1038: two tabs. “要你处理” reads the three working sections (拍板、合并确认、
 * 待你执行) into one panel; its “范围” filter swaps to the deferred items,
 * which the server moves back into those sections once their time comes.
 */
type NeedsView = "todo" | "notices";
type Scope = "now" | "later";
type PanelKey = Scope | "notices";
const tabs: readonly (readonly [NeedsView, string])[] = [
  ["todo", "要你处理"],
  ["notices", "知会"],
];
const working = ["decisions", "merges", "actions"] as const;
const panelSections: Record<PanelKey, readonly NeedsTab[]> = {
  now: working,
  later: ["later"],
  notices: ["notices"],
};
const tabPanels: Record<NeedsView, readonly PanelKey[]> = {
  todo: ["now", "later"],
  notices: ["notices"],
};
/**
 * C-822: “要你处理” shows how many of its items are the owner's, the number the
 * header and the sidebar badge add up; 交给张良, PM-held merges and host
 * actions are listed under it but not counted. 知会 shows every notice and is
 * marked while some are unread.
 */
function tabCount(view: NeedsView, counts: NeedsCounts) {
  if (view === "notices") return counts.tabs.notices;
  const attention = working.reduce(
    (total, key) => total + counts.tabs[key].attention,
    0,
  );
  return { count: attention, attention };
}
const listed = (counts: NeedsCounts) =>
  working.reduce((total, key) => total + counts.tabs[key].count, 0) +
  counts.tabs.later.count;
/**
 * Page-wide fields every section read repeats in full (the server's
 * memory_confirmations); kept once, like the scalar banners.
 */
const pageWide: ReadonlySet<string> = new Set(["memory_confirmations"]);
/**
 * One page from the working sections' reads. Each section's lists are
 * disjoint and are joined; scalars (pause banner, incident contacts, viewer
 * role) are the same in every section and the first one is kept.
 */
export function mergeNeedsPages(pages: readonly NeedsPage[]): NeedsPage {
  const merged: Record<string, unknown> = {};
  for (const page of pages)
    for (const [key, value] of Object.entries(page)) {
      const old = merged[key];
      if (Array.isArray(value) && !pageWide.has(key))
        merged[key] = Array.isArray(old) ? [...old, ...value] : value;
      else if (key === "waiting_merge_checks_count")
        merged[key] = (typeof old === "number" ? old : 0) + Number(value);
      else if (old === undefined) merged[key] = value;
    }
  return {
    decisions: [],
    human_actions: [],
    incidents: [],
    ...merged,
  } as NeedsPage;
}
export type NeedsCountsResource = ReturnType<typeof useResource<NeedsCounts>>;
type PanelResource = ReturnType<typeof useResource<NeedsPage>>;
type Props = {
  client: CardiganClient;
  projectId: string;
  revision?: number;
  invalidation?: string;
  renderPanel: (resource: PanelResource) => ReactNode;
};
export function NeedsYouTabs(props: Props & { counts?: NeedsCountsResource }) {
  return props.counts ? (
    <Tabs {...props} counts={props.counts} key={props.projectId} />
  ) : (
    <Loader {...props} key={props.projectId} />
  );
}
function Loader(props: Props) {
  const counts = useNeedsResource(
    props.client,
    props.projectId,
    props.revision ?? 0,
    props.invalidation ?? String(props.revision ?? 0),
  );
  return <Tabs {...props} counts={counts} />;
}
function Tabs(props: Props & { counts: NeedsCountsResource }) {
  const { counts } = props;
  const id = useId();
  const [selected, setSelected] = useState<NeedsView>();
  const [scope, setScope] = useState<Scope>("now");
  const [visited, setVisited] = useState<readonly PanelKey[]>([]);
  const refs = useRef(new Map<NeedsView, HTMLButtonElement>());
  const visit = (key: PanelKey) =>
    setVisited((old) => (old.includes(key) ? old : [...old, key]));
  const panelOf = (view: NeedsView): PanelKey =>
    view === "notices" ? "notices" : scope;
  const choose = (view: NeedsView) => {
    setSelected(view);
    visit(panelOf(view));
  };
  const chooseScope = (value: string | undefined) => {
    const next: Scope = value === "later" ? "later" : "now";
    setScope(next);
    visit(next);
  };
  useEffect(() => {
    if (selected || !counts.data) return;
    // 知会 opens first only when nothing, deferred items included, is listed
    // under 要你处理.
    const first: NeedsView =
      listed(counts.data) === 0 && counts.data.tabs.notices.count > 0
        ? "notices"
        : "todo";
    // Enabling the buttons and choosing a default are separate commits.
    // An intervening click already selected and visited its panel.
    setSelected((current) => current ?? first);
    setVisited((current) =>
      current.length ? current : [first === "todo" ? "now" : "notices"],
    );
  }, [counts.data, selected]);
  const active = selected && panelOf(selected);
  return (
    <section className="needs-page" aria-label="Needs You">
      <PageTitle
        title="Needs You"
        count={
          counts.data?.total_pending
            ? `${counts.data.total_pending} 件事等你处理`
            : undefined
        }
      />
      <Feedback
        pending={counts.pending}
        interactive={counts.interactive}
        error={counts.error}
        retry={counts.reload}
      />
      <div className="needs-tabs" role="tablist" aria-label="Needs You 内容">
        {tabs.map(([key, label], index) => {
          const count = counts.data && tabCount(key, counts.data);
          return (
            <button
              key={key}
              ref={(node) => {
                if (node) refs.current.set(key, node);
                else refs.current.delete(key);
              }}
              type="button"
              role="tab"
              disabled={!counts.data}
              id={`${id}-${key}-tab`}
              aria-controls={`${id}-${key}-panel`}
              aria-selected={selected === key}
              tabIndex={selected === key ? 0 : -1}
              className={
                count?.attention ? "needs-tab has-attention" : "needs-tab"
              }
              onClick={() => choose(key)}
              onKeyDown={(event) => {
                const next =
                  event.key === "ArrowRight"
                    ? (index + 1) % tabs.length
                    : event.key === "ArrowLeft"
                      ? (index + tabs.length - 1) % tabs.length
                      : event.key === "Home"
                        ? 0
                        : event.key === "End"
                          ? tabs.length - 1
                          : undefined;
                if (next === undefined) return;
                event.preventDefault();
                const target = tabs[next];
                if (target) {
                  choose(target[0]);
                  refs.current.get(target[0])?.focus();
                }
              }}
            >
              <span>{label}</span>
              <span className="needs-tab-count">
                {count ? count.count : "—"}
              </span>
              {!!count?.attention && (
                <span className="visually-hidden">
                  ，{count.attention} 项待处理或未读
                </span>
              )}
            </button>
          );
        })}
      </div>
      {counts.data &&
        tabs.map(([key]) => (
          <div
            key={key}
            role="tabpanel"
            id={`${id}-${key}-panel`}
            aria-labelledby={`${id}-${key}-tab`}
            hidden={selected !== key}
            // biome-ignore lint/a11y/noNoninteractiveTabindex: ARIA tab panels are keyboard focus targets, including empty panels.
            tabIndex={0}
          >
            {key === "todo" && (
              <ScopeToolbar
                scope={scope}
                later={counts.data?.tabs.later.count ?? 0}
                onChange={chooseScope}
              />
            )}
            {tabPanels[key]
              .filter((panel) => visited.includes(panel))
              .map((panel) => (
                <div key={panel} hidden={active !== panel}>
                  <Panel {...props} panel={panel} active={active === panel} />
                </div>
              ))}
          </div>
        ))}
      {!counts.data && counts.pending && <Skeleton />}
    </section>
  );
}
/** C-1038: “稍后” is a filter on 要你处理, not a tab of its own. */
function ScopeToolbar({
  scope,
  later,
  onChange,
}: {
  scope: Scope;
  later: number;
  onChange: (value: string | undefined) => void;
}) {
  const options = [
    { value: "now", label: "待处理" },
    { value: "later", label: `稍后（${later}）` },
  ];
  return (
    <NeedsToolbar>
      <PageToolbar
        fields={[
          {
            key: "scope",
            label: "范围",
            render: (value, setValue) => (
              <FilterSelect
                label="范围"
                required
                value={value}
                options={options}
                onChange={setValue}
              />
            ),
          },
        ]}
        values={{ scope }}
        onChange={(values) => onChange(values.scope)}
      />
    </NeedsToolbar>
  );
}
function Panel({
  client,
  projectId,
  revision = 0,
  invalidation,
  panel,
  active,
  renderPanel,
  counts,
}: Props & {
  panel: PanelKey;
  active: boolean;
  counts: NeedsCountsResource;
}) {
  const [visible, setVisible] = useState(() => !document.hidden);
  useEffect(() => {
    const update = () => setVisible(!document.hidden);
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, []);
  const version = useRef(invalidation);
  version.current = invalidation;
  const load = useCallback(async () => {
    const sections = panelSections[panel];
    const pages = await Promise.all(
      sections.map((section) =>
        client.needsYouSection(projectId, section, version.current),
      ),
    );
    return mergeNeedsPages(pages);
  }, [client, projectId, panel]);
  const resource = useResource(load, revision, active && visible);
  const reload = () => {
    version.current = undefined;
    counts.reload();
    resource.reload();
  };
  return (
    <RequestFeedbackScope hidden={!active}>
      {renderPanel({ ...resource, reload })}
    </RequestFeedbackScope>
  );
}
