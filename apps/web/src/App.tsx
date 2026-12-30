import { useCallback, useEffect, useRef, useState } from "react";
import {
  type CardiganClient,
  describeError,
  HttpCardiganClient,
  type ProjectGroupsView,
  type ProjectSummary,
  type SessionInfo,
} from "./api.js";
import { CardFavoritesProvider } from "./card-favorites.js";
import { CapacityProvider } from "./components/Capacity.js";
import { EmptyState } from "./components/Foundation.js";
import {
  AppContent,
  AppShell,
  AppSidebar,
} from "./components/layout/AppShell.js";
import { ProjectSwitcherRow } from "./components/layout/ProjectIconLayout.js";
import { MergeBatchPage } from "./components/MergeBatch.js";
import { PageLoader } from "./components/PageLoader.js";
import {
  ProjectIconPicker,
  projectOptionLabel,
  projectSwitcherGroups,
  useProjectDocumentTitle,
} from "./components/ProjectIcon.js";
import { RequestFeedback } from "./components/RequestFeedback.js";
import { RunModeControl } from "./components/RunMode.js";
import { ServiceUpdatingFeedback } from "./components/ServiceUpdatingFeedback.js";
import { NavIcon, SidebarNav } from "./components/SidebarNav.js";
import * as Dialog from "./components/ui/dialog.js";
import { SelectControl } from "./components/ui/select-control.js";
import {
  projectRoleOf,
  SessionProviders,
  useSignedInMe,
} from "./current-member.js";
import { FullIdProvider, ProjectCodeProvider } from "./full-id.js";
import {
  ActivityPage,
  CardDetailPage,
  DecisionHistoryPage,
  ExecutionPage,
  FavoritesPage,
  HelpPage,
  MemoryPage,
  NeedsYouPage,
  ReleaseNotesPage,
  SettingsPage,
  SharedFilesPage,
  SnapshotPage,
} from "./lazy-pages.js";
import { guardLeave } from "./leave-guard.js";
import { pendingPairingCode } from "./pairing-link.js";
import { routeHash, useRoute } from "./route.js";
import {
  type ServiceUpdatingNotice,
  serviceUpdatingNotice,
} from "./service-retry.js";
import { useNeedsResource } from "./useNeedsResource.js";
import { useProjectStream } from "./useProjectStream.js";
import { useResource } from "./useResource.js";
import {
  type AccountLinkKind,
  AccountLinkPage,
  accountLinkKind,
} from "./views/AccountLinkPage.js";
import { CardListPage } from "./views/CardListPage.js";
import { FeishuDraftNotice } from "./views/feishu-draft.js";
import { LoginPage } from "./views/LoginPage.js";
import { SettingsSaveNotice } from "./views/useSettingWrite.js";

/**
 * Application shell (M5 plan §4 M5.3).
 *
 * Three states, in order: the session is unknown (checking), the session is
 * absent (login page), or the session is live (shell + the route's view). The
 * shell owns the project switcher and the navigation, and nothing else holds
 * application state — no store library for one screen and one parameter.
 */

const defaultClient = new HttpCardiganClient();
/** C-988 (ADR 0013 §6.2): pages only the administrator can use. */
// C-990: settings opens for everyone, with only the person's own panels.
const ADMIN_PAGES: readonly string[] = ["memory", "shared-files"];

type SessionState =
  | { readonly kind: "loading"; readonly interactive?: boolean }
  | { readonly kind: "error"; readonly message: string }
  | { readonly kind: "ready"; readonly info: SessionInfo };

export interface AppProps {
  /** Injected by tests; production uses the same-origin HTTP client. */
  readonly client?: CardiganClient;
  /** C-250: the retry notice the client reports to; injected by tests. */
  readonly serviceNotice?: ServiceUpdatingNotice;
}

export function App({
  client = defaultClient,
  serviceNotice = serviceUpdatingNotice,
}: AppProps = {}) {
  return (
    <>
      <ServiceUpdatingFeedback notice={serviceNotice} />
      <AppSession client={client} />
    </>
  );
}

/** C-986: an invitation or reset link opened in this tab, read once. */
function openedAccountLink():
  | { readonly kind: AccountLinkKind; readonly token: string }
  | undefined {
  if (typeof window === "undefined") return undefined;
  const kind = accountLinkKind(window.location.pathname);
  return kind === undefined
    ? undefined
    : { kind, token: window.location.hash.slice(1) };
}

function AppSession({ client }: { readonly client: CardiganClient }) {
  const [session, setSession] = useState<SessionState>({ kind: "loading" });
  const [link] = useState(openedAccountLink);
  // The token leaves the address bar (and the history entry) once read.
  useEffect(() => {
    if (link !== undefined && window.location.hash !== "")
      window.history.replaceState(null, "", window.location.pathname);
  }, [link]);

  const loadSession = useCallback(
    async (interactive = true) => {
      setSession({ kind: "loading", interactive });
      try {
        setSession({ kind: "ready", info: await client.session() });
      } catch (error) {
        setSession({ kind: "error", message: describeError(error) });
      }
    },
    [client],
  );

  useEffect(() => {
    void loadSession(false);
  }, [loadSession]);

  if (link !== undefined) {
    return (
      <AccountLinkPage
        client={client}
        kind={link.kind}
        token={link.token}
        onDone={() => window.location.replace("/")}
      />
    );
  }
  if (session.kind === "loading") {
    return (
      <AppContent className="centered">
        <RequestFeedback
          pending
          interactive={session.interactive}
          pendingMessage="正在检查登录状态…"
        />
      </AppContent>
    );
  }
  if (session.kind === "error") {
    return (
      <AppContent className="centered">
        <RequestFeedback
          error={session.message}
          retry={() => void loadSession()}
        />
      </AppContent>
    );
  }
  if (!session.info.authenticated) {
    return (
      <LoginPage
        client={client}
        passwordConfigured={session.info.password_configured}
        onLoggedIn={loadSession}
      />
    );
  }
  return (
    <Workbench
      client={client}
      build={session.info.build}
      onLoggedOut={loadSession}
    />
  );
}

type ProjectsState =
  | { readonly kind: "loading" }
  | { readonly kind: "error"; readonly message: string }
  | { readonly kind: "ready"; readonly projects: readonly ProjectSummary[] };

const NARROW_QUERY = "(max-width: 760px)";

function Workbench({
  client,
  build,
  onLoggedOut,
}: {
  readonly client: CardiganClient;
  readonly build: SessionInfo["build"];
  readonly onLoggedOut: () => void | Promise<void>;
}) {
  const [route, navigate, invalidHash] = useRoute();
  const [loggingOut, setLoggingOut] = useState(false);
  // C-209: below the 760px breakpoint the sidebar becomes a modal drawer.
  // The top bar only exists on narrow screens, so wide screens (and screen
  // readers there) see a single Needs You link.
  const [narrow, setNarrow] = useState(
    () =>
      typeof window.matchMedia === "function" &&
      window.matchMedia(NARROW_QUERY).matches,
  );
  const [drawerOpen, setDrawerOpen] = useState(false);
  const closeRef = useRef<HTMLButtonElement>(null);
  const mainRef = useRef<HTMLElement>(null);
  const focusMainOnClose = useRef(false);
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const query = window.matchMedia(NARROW_QUERY);
    const sync = (event: MediaQueryListEvent) => {
      setNarrow(event.matches);
      if (!event.matches) setDrawerOpen(false);
    };
    query.addEventListener("change", sync);
    return () => query.removeEventListener("change", sync);
  }, []);
  const loadProjects = useCallback(() => client.projects(), [client]);
  const projectResource = useResource(loadProjects);
  const projects: ProjectsState = projectResource.data
    ? { kind: "ready", projects: projectResource.data }
    : projectResource.error
      ? { kind: "error", message: projectResource.error }
      : { kind: "loading" };

  const selected =
    projects.kind === "ready"
      ? projects.projects.find((p) => p.id === route?.projectId)
      : undefined;

  const live = useProjectStream(client, selected?.id, onLoggedOut);
  const me = useSignedInMe(client);
  const memberId = me?.member?.id ?? undefined;
  // C-988 (ADR 0013 §8): the role in the open project hides what this person
  // cannot use; the server still decides every request.
  const projectRole = projectRoleOf(me, selected?.id);
  const isAdmin = projectRole === "owner";
  useProjectDocumentTitle(selected);
  // C-1105: the owner's icon picker, once the session's role is known and the
  // server reports icons; a save shows its result here at once, then rereads.
  const canEditIcon =
    me !== undefined &&
    isAdmin &&
    client.setProjectIcon !== undefined &&
    selected?.icon !== undefined;
  const latestProjects = useRef(projectResource.data);
  latestProjects.current = projectResource.data;
  const { replace: replaceProjects, refresh: refreshProjects } =
    projectResource;
  const projectIconSettled = useCallback(
    (updated: ProjectSummary | undefined) => {
      const list = latestProjects.current;
      if (updated !== undefined && list !== undefined)
        replaceProjects(
          list.map((project) =>
            project.id === updated.id ? { ...project, ...updated } : project,
          ),
        );
      refreshProjects();
    },
    [replaceProjects, refreshProjects],
  );
  // C-1110: a saved project group regroups the switcher at once (from the
  // server's answer), then the list is read again.
  const projectGroupsSaved = useCallback(
    (view: ProjectGroupsView) => {
      const list = latestProjects.current;
      if (list !== undefined) {
        const listed = new Set(list.map((project) => project.id));
        const groupOf = new Map<string, string>();
        for (const group of view.groups) {
          const shown = group.projects.filter((p) => listed.has(p.id));
          if (shown.length > 1)
            for (const p of shown) groupOf.set(p.id, group.name);
        }
        replaceProjects(
          list.map(({ group: _group, ...project }) => {
            const group = groupOf.get(project.id);
            return group === undefined ? project : { ...project, group };
          }),
        );
      }
      refreshProjects();
    },
    [replaceProjects, refreshProjects],
  );
  const needs = useNeedsResource(
    client,
    selected?.id,
    live.revision,
    live.needsKey,
  );
  const needsCount = needs.data?.total_pending ?? 0;

  // Land on the first project's board when the URL names no project (or one
  // that no longer exists). An unparseable hash is not a missing project: keep
  // the current screen instead of silently switching projects (M5.S S23).
  useEffect(() => {
    if (projects.kind !== "ready") return;
    if (projects.projects.length === 0) return;
    if (invalidHash !== undefined) return;
    if (route !== undefined && selected !== undefined) return;
    const first = projects.projects[0];
    if (first !== undefined) {
      // C-707: a pairing link (already cleared) opens the machine panel.
      navigate(
        pendingPairingCode()
          ? {
              kind: "settings",
              projectId: first.id,
              filters: { tab: "machines" },
            }
          : { kind: "cards", projectId: first.id },
      );
    }
  }, [projects, route, selected, navigate, invalidHash]);

  // C-1043: a project made on 新建项目 opens on its board once the project
  // list (reread here) has it.
  const reloadProjects = projectResource.reload;
  const opening = useRef<string | undefined>(undefined);
  const openProject = useCallback(
    (id: string) => {
      opening.current = id;
      reloadProjects();
    },
    [reloadProjects],
  );
  useEffect(() => {
    const id = opening.current;
    if (id === undefined || projects.kind !== "ready") return;
    if (!projects.projects.some((p) => p.id === id)) return;
    opening.current = undefined;
    navigate({ kind: "cards", projectId: id });
  }, [projects, navigate]);

  // Old board/list URLs are bookmarks: move them to the merged cards route and
  // keep every filter (the old view becomes ?view=list|board).
  useEffect(() => {
    if (route?.kind !== "board" && route?.kind !== "list") return;
    const { projectId, filters } = route;
    navigate({
      kind: "cards",
      projectId,
      filters: { view: route.kind, ...filters },
    });
  }, [route, navigate]);

  async function logout(): Promise<void> {
    if (loggingOut) return;
    setLoggingOut(true);
    try {
      await client.logout();
      await onLoggedOut();
    } catch {
      // The login gate re-checks the session on the next load either way.
      await onLoggedOut();
    } finally {
      setLoggingOut(false);
    }
  }

  const activeView =
    route?.kind === "card" ||
    route?.kind === "merge-batch" ||
    route?.kind === "board" ||
    route?.kind === "list"
      ? "cards"
      : (route?.kind ?? "cards");

  const projectSwitcher = projects.kind === "ready" &&
    projects.projects.length > 0 && (
      <label className="project-switcher">
        <span>项目</span>
        <ProjectSwitcherRow>
          <SelectControl
            value={selected?.id ?? ""}
            onValueChange={(event) => {
              // C-1035: an unsaved draft (e.g. authorization ticks) asks first.
              guardLeave(() =>
                navigate({ kind: activeView, projectId: event }),
              );
            }}
          >
            {projectSwitcherGroups(projects.projects).map(
              ({ group, projects: members }) => {
                const options = members.map((project) => (
                  <option
                    key={project.id}
                    value={project.id}
                    label={project.name}
                  >
                    {projectOptionLabel(project)}
                  </option>
                ));
                return group === undefined ? (
                  options
                ) : (
                  <optgroup key={group} label={group}>
                    {options}
                  </optgroup>
                );
              },
            )}
          </SelectControl>
          {canEditIcon && selected !== undefined && (
            <ProjectIconPicker
              client={client}
              project={selected}
              onSettled={projectIconSettled}
            />
          )}
        </ProjectSwitcherRow>
      </label>
    );
  const feedback = (
    <>
      {selected && (
        <RequestFeedback
          pending={live.status !== "live"}
          pendingMessage="正在连接实时更新…"
          error={live.status === "retrying" ? "连接中断，正在重连" : undefined}
        />
      )}
      <RequestFeedback
        interactive
        pending={loggingOut}
        pendingMessage="登出中…"
      />
      <SettingsSaveNotice />
      <FeishuDraftNotice />
    </>
  );
  const navProps = {
    build,
    projectId: selected?.id,
    projectRole,
    activeView,
    needsCount,
    loggingOut,
    onLogout: () => void logout(),
  };

  return (
    <SessionProviders memberId={memberId} projectRole={projectRole}>
      <AppShell className="app">
        {narrow && (
          <header className="mobile-header">
            <Dialog.Root open={drawerOpen} onOpenChange={setDrawerOpen}>
              <Dialog.Trigger asChild>
                <button
                  type="button"
                  className="icon-button"
                  aria-label="打开导航"
                >
                  <NavIcon name="menu" />
                </button>
              </Dialog.Trigger>
              <Dialog.Portal>
                <Dialog.Overlay className="nav-drawer-overlay" />
                <Dialog.Content
                  className="nav-drawer sidebar-panel"
                  aria-describedby={undefined}
                  onOpenAutoFocus={(event) => {
                    event.preventDefault();
                    closeRef.current?.focus();
                  }}
                  onCloseAutoFocus={(event) => {
                    // Choosing an entry moves on to the page; Escape, the overlay
                    // and the close button return to the menu button (default).
                    if (!focusMainOnClose.current) return;
                    focusMainOnClose.current = false;
                    event.preventDefault();
                    mainRef.current?.focus();
                  }}
                >
                  <Dialog.Title className="visually-hidden">
                    项目导航
                  </Dialog.Title>
                  <SidebarNav
                    {...navProps}
                    projectSwitcher={projectSwitcher}
                    feedback={feedback}
                    onNavigate={() => {
                      focusMainOnClose.current = true;
                      setDrawerOpen(false);
                    }}
                    brandAction={
                      <Dialog.Close asChild>
                        <button
                          ref={closeRef}
                          type="button"
                          className="icon-button"
                          aria-label="关闭导航"
                        >
                          <NavIcon name="close" />
                        </button>
                      </Dialog.Close>
                    }
                  />
                </Dialog.Content>
              </Dialog.Portal>
            </Dialog.Root>
            <span className="brand">Cardigan</span>
            {isAdmin && (
              <RunModeControl
                client={client}
                revision={live.revision}
                placement="header"
              />
            )}
            {selected !== undefined && (
              <a
                className="mobile-needs"
                href={routeHash({
                  kind: "needs-you",
                  projectId: selected.id,
                })}
                aria-label={
                  needsCount > 0
                    ? `Needs You，${needsCount} 件待处理`
                    : "Needs You"
                }
                aria-current={activeView === "needs-you" ? "page" : undefined}
              >
                <NavIcon name="inbox" />
                {needsCount > 0 && (
                  <span className="nav-count">{needsCount}</span>
                )}
              </a>
            )}
          </header>
        )}
        <AppSidebar
          className="sidebar sidebar-panel"
          aria-label="Workbench 导航"
        >
          <SidebarNav
            {...navProps}
            runMode={
              !narrow &&
              isAdmin && (
                <RunModeControl
                  client={client}
                  revision={live.revision}
                  placement="sidebar"
                />
              )
            }
            projectSwitcher={projectSwitcher}
            feedback={feedback}
          />
        </AppSidebar>

        <AppContent
          className="content"
          id="main-content"
          ref={mainRef}
          tabIndex={-1}
        >
          <RequestFeedback
            {...projectResource}
            retry={projectResource.reload}
            pendingMessage="正在加载项目…"
          />
          {projects.kind === "ready" && projects.projects.length === 0 && (
            <EmptyState>
              还没有项目。先在终端运行{" "}
              <code>cardigan project create &lt;id&gt;</code>。
            </EmptyState>
          )}
          {invalidHash !== undefined && route === undefined && (
            <RequestFeedback
              error={`无法识别链接 ${invalidHash}；请从项目导航重新进入。`}
            />
          )}
          {selected && (
            <ProjectCodeProvider code={selected.code}>
              <CapacityProvider
                key={selected.id}
                client={client}
                projectId={selected.id}
                revision={live.revision + live.capacityRevision}
                canEdit={isAdmin}
              >
                <CardFavoritesProvider client={client}>
                  <PageLoader key={`${selected?.id}/${route?.kind}`}>
                    {selected && route?.kind === "help" && (
                      <HelpPage projectId={selected.id} />
                    )}
                    {selected &&
                      !isAdmin &&
                      ADMIN_PAGES.includes(route?.kind ?? "") && (
                        <EmptyState>仅管理员可以访问</EmptyState>
                      )}
                    {isAdmin && selected && route?.kind === "memory" && (
                      <MemoryPage projectId={selected.id} />
                    )}
                    {isAdmin && selected && route?.kind === "shared-files" && (
                      <SharedFilesPage projectId={selected.id} />
                    )}
                    {selected && route?.kind === "decision-history" && (
                      <DecisionHistoryPage
                        client={client}
                        projectId={selected.id}
                        revision={live.revision}
                      />
                    )}
                    {selected && route?.kind === "settings" && (
                      <SettingsPage
                        key={selected.id}
                        client={client}
                        admin={isAdmin}
                        projectId={selected.id}
                        revision={live.revision}
                        machineRevision={live.revision + live.capacityRevision}
                        onOpenProject={openProject}
                        onProjectGroupsSaved={projectGroupsSaved}
                      />
                    )}
                    {selected && route?.kind === "activity" && (
                      <ActivityPage
                        key={selected.id}
                        client={client}
                        projectId={selected.id}
                        revision={live.revision}
                      />
                    )}
                    {selected && route?.kind === "release-notes" && (
                      <ReleaseNotesPage
                        key={selected.id}
                        client={client}
                        projectId={selected.id}
                        revision={live.revision}
                      />
                    )}
                    {selected && route?.kind === "snapshot" && (
                      <SnapshotPage
                        key={selected.id}
                        client={client}
                        projectId={selected.id}
                        revision={live.revision}
                      />
                    )}
                    {selected && route?.kind === "execution" && (
                      <ExecutionPage
                        key={selected.id}
                        client={client}
                        projectId={selected.id}
                        revision={live.revision}
                        contextRevision={live.contextRevision}
                      />
                    )}
                    {selected !== undefined && route?.kind === "needs-you" && (
                      <FullIdProvider code={selected.code}>
                        <NeedsYouPage
                          counts={needs}
                          key={selected.id}
                          client={client}
                          projectId={selected.id}
                          revision={live.revision}
                          invalidation={live.needsKey}
                        />
                      </FullIdProvider>
                    )}
                    {selected !== undefined &&
                      route?.kind === "merge-batch" && (
                        <MergeBatchPage
                          client={client}
                          projectId={selected.id}
                          batchId={route.batchId}
                          revision={live.revision}
                        />
                      )}
                    {selected !== undefined && route?.kind === "card" && (
                      <CardDetailPage
                        key={`${selected.id}/${route.cardId}`}
                        client={client}
                        projectId={selected.id}
                        cardRevision={live.cardRevision}
                        cardId={route.cardId}
                        {...(route.anchor === undefined
                          ? {}
                          : { anchor: route.anchor })}
                      />
                    )}
                    {selected !== undefined && route?.kind === "favorites" && (
                      <FavoritesPage
                        key={selected.id}
                        client={client}
                        projectId={selected.id}
                        revision={live.revision}
                      />
                    )}
                    {selected !== undefined && route?.kind === "cards" && (
                      <CardListPage
                        client={client}
                        key={selected.id}
                        projectId={selected.id}
                        revision={live.revision}
                        changedCards={live.changedCards}
                        changedCardsSince={live.changedCardsSince}
                        cardRevision={live.cardRevision}
                      />
                    )}
                  </PageLoader>
                </CardFavoritesProvider>
              </CapacityProvider>
            </ProjectCodeProvider>
          )}
        </AppContent>
      </AppShell>
    </SessionProviders>
  );
}
