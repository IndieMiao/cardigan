import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useState,
} from "react";
import type { CardiganClient, CurrentMemberView } from "./api.js";

/**
 * C-962: the member signed in to this Workbench session, so the timeline can
 * mark that person's own comments. Unknown (no highlight) while loading, when
 * the session has no member, or when the read fails; it is only a look.
 */
const CurrentMember = createContext<string | undefined>(undefined);
export const CurrentMemberProvider = CurrentMember.Provider;
export const useCurrentMemberId = () => useContext(CurrentMember);

/** C-988 (ADR 0013 §3.2): the role one person has inside a project. */
export type ProjectRole = "owner" | "member" | "observer";

/**
 * The role inside `projectId` from `GET /api/me`. The administrator (or an
 * older server without project grants, or a read still loading) is `owner`:
 * hiding is only a convenience, the server decides every request.
 */
export function projectRoleOf(
  me: CurrentMemberView | undefined,
  projectId: string | undefined,
): ProjectRole {
  if (!me?.role || me.role === "owner" || !me.projects) return "owner";
  return (
    me.projects.find((project) => project.id === projectId)?.role ?? "observer"
  );
}

/**
 * C-988 (ADR 0013 §8): the session's role in the open project. Pages read it
 * to hide administrator-only entries and to disable what this person cannot
 * do; defaults to `owner` outside a provider (tests, older shells).
 */
const ProjectRoleContext = createContext<ProjectRole>("owner");
export const ProjectRoleProvider = ProjectRoleContext.Provider;
export const useProjectRole = () => useContext(ProjectRoleContext);

/** The signed-in member and the role in the open project, for the shell. */
export function SessionProviders({
  memberId,
  projectRole,
  children,
}: {
  memberId: string | undefined;
  projectRole: ProjectRole;
  children: ReactNode;
}) {
  return (
    <CurrentMemberProvider value={memberId}>
      <ProjectRoleProvider value={projectRole}>{children}</ProjectRoleProvider>
    </CurrentMemberProvider>
  );
}

export const OBSERVER_READ_ONLY = "观察者只能查看";
const ADMIN_ONLY = "这项操作仅限管理员";

/**
 * Hover text when this person cannot act on an item, else undefined. A
 * Needs You row says so itself (`actionable`); a card item carries only its
 * administrator-only reason, judged here against the project role.
 */
export function readOnlyReason(
  role: ProjectRole,
  item: {
    readonly actionable?: boolean | undefined;
    readonly admin_only_reason?: string | null | undefined;
    readonly admin_only_text?: string | null | undefined;
  },
): string | undefined {
  if (role === "observer") return OBSERVER_READ_ONLY;
  if (item.actionable === false) return item.admin_only_text ?? ADMIN_ONLY;
  if (role === "member" && item.admin_only_reason)
    return item.admin_only_text ?? ADMIN_ONLY;
  return undefined;
}

/** Read once per signed-in shell; a new login mounts a new shell. */
export function useSignedInMe(
  client: CardiganClient,
): CurrentMemberView | undefined {
  const [me, setMe] = useState<CurrentMemberView | undefined>(undefined);
  useEffect(() => {
    let live = true;
    setMe(undefined);
    client.me?.().then(
      (value) => {
        if (live) setMe(value);
      },
      () => {},
    );
    return () => {
      live = false;
    };
  }, [client]);
  return me;
}

/** C-962: the signed-in member's id (see `useSignedInMe`). */
export function useSignedInMemberId(client: CardiganClient) {
  return useSignedInMe(client)?.member?.id ?? undefined;
}
