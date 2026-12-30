import type { IncomingMessage, ServerResponse } from "node:http";
import type { Clock, GlobalActor } from "@cardigan/domain";
import {
  clearProjectGroup,
  projectGroups,
  type Store,
  setProjectGroup,
  type WebSession,
} from "@cardigan/store";
import { z } from "zod";
import {
  HttpRejection,
  methodNotAllowed,
  readJsonBody,
  sendJson,
} from "./http.js";

/**
 * C-1106: project groups for the Workbench (the page comes with a later
 * card). Every route is the administrator's: `handleApi` refuses anyone else
 * first and each write checks the session again inside its transaction.
 * The CLI (`cardigan project group`) shares the same store functions.
 */
export interface ProjectGroupsContext {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly store: Store;
  readonly clock: Clock;
  /** The path after `/api/project-groups`. */
  readonly rest: string;
  /** The active administrator's session, or a throw. */
  readonly authorize: () => WebSession;
}

const setInput = z.object({ projects: z.array(z.string()).max(50) }).strict();

function actor(session: WebSession): GlobalActor {
  if (!session.member_id)
    throw new HttpRejection(403, "owner_required", "仅管理员可以访问");
  return { kind: "human", member_id: session.member_id, role: "owner" };
}

/** Every group and every project (with its group), as the page lists them. */
export function projectGroupsView(store: Store) {
  const groups = projectGroups(store.database);
  const groupOf = new Map(
    groups.flatMap((g) => g.projects.map((p) => [p, g.name] as const)),
  );
  const projects = store.listProjects();
  const byId = new Map(projects.map((p) => [p.id, p]));
  return {
    groups: groups.map((g) => ({
      name: g.name,
      projects: g.projects.map((id) => ({
        id,
        code: byId.get(id)?.code ?? null,
        name: byId.get(id)?.name ?? id,
      })),
      updated_at: g.updated_at,
    })),
    projects: projects
      .filter((p) => p.archived_at === undefined)
      .map((p) => ({
        id: p.id,
        code: p.code,
        name: p.name,
        group: groupOf.get(p.id) ?? null,
      })),
  };
}

export async function serveProjectGroups(
  c: ProjectGroupsContext,
): Promise<void> {
  const { req, res, store, rest } = c;
  c.authorize();
  if (rest === "" || rest === "/") {
    if (req.method !== "GET") methodNotAllowed(["GET"]);
    sendJson(res, 200, projectGroupsView(store));
    return;
  }
  const match = /^\/([^/]+)$/.exec(rest);
  if (match === null) throw new HttpRejection(404, "not_found", "not found");
  let name: string;
  try {
    name = decodeURIComponent(match[1] as string);
  } catch {
    throw new HttpRejection(404, "not_found", "not found");
  }
  if (req.method !== "PUT" && req.method !== "DELETE")
    methodNotAllowed(["PUT", "DELETE"]);
  const at = c.clock.now();
  const by = () => actor(c.authorize());
  if (req.method === "PUT") {
    const parsed = setInput.safeParse(await readJsonBody(req));
    if (!parsed.success)
      throw new HttpRejection(
        400,
        "validation_failed",
        "提交的内容不完整，请刷新页面后重试",
      );
    const result = setProjectGroup(store, by, {
      name,
      projects: parsed.data.projects,
      at,
    });
    if (!result.ok)
      throw new HttpRejection(
        409,
        "project_group_rejected",
        result.error.message,
      );
  } else {
    if (Object.keys(await readJsonBody(req)).length > 0)
      throw new HttpRejection(400, "validation_failed", "解散不需要参数");
    const result = clearProjectGroup(store, by, { name, at });
    if (!result.ok)
      throw new HttpRejection(
        result.error.code === "not_found" ? 404 : 409,
        "project_group_rejected",
        result.error.message,
      );
  }
  sendJson(res, 200, projectGroupsView(store));
}
