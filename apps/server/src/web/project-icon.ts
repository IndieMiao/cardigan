import type { IncomingMessage, ServerResponse } from "node:http";
import {
  defaultProjectIcon,
  type ProjectIconView,
  type ProjectId,
  projectIconViews,
} from "@cardigan/domain";
import { type ProjectRecord, projectGroups, type Store } from "@cardigan/store";
import {
  HttpRejection,
  methodNotAllowed,
  readJsonBody,
  sendJson,
} from "./http.js";

/** C-1104: refused outright when the request carries an Agent's Token. */
export const PROJECT_ICON_ROUTE = /^\/api\/projects\/[^/]+\/icon$/;

export interface ProjectView extends ProjectIconView {
  readonly id: ProjectId;
  readonly name: string;
  readonly created_at: string;
  /** C-674: the display code full numbers are written with (`SEN-C-34`). */
  readonly code: string | null;
  /**
   * C-1110: the project group, when at least one other listed project is in
   * it too (the switcher puts them together); absent otherwise.
   */
  readonly group?: string;
}

/**
 * `/api/projects` rows of the given projects. C-1104: each carries its
 * icon, the one the owner set or the default of its position among every
 * registered project (`store.listProjects`, archived ones included).
 */
export function projectViews(
  store: Store,
  projects: readonly ProjectRecord[],
): ProjectView[] {
  const icons = projectIconViews(store.listProjects());
  const listed = new Set<string>(projects.map((p) => p.id));
  const groupOf = new Map<string, string>();
  for (const group of projectGroups(store.database)) {
    const shown = group.projects.filter((id) => listed.has(id));
    if (shown.length > 1) for (const id of shown) groupOf.set(id, group.name);
  }
  return projects.map((project) => {
    const group = groupOf.get(project.id);
    return {
      id: project.id,
      name: project.name,
      created_at: project.created_at,
      code: project.code,
      // A project created after the list was read is the newest one.
      ...(icons.get(project.id) ?? {
        icon: project.icon ?? defaultProjectIcon(icons.size),
        icon_is_default: project.icon === undefined,
      }),
      ...(group === undefined ? {} : { group }),
    };
  });
}

/**
 * C-1104: `POST /api/projects/<p>/icon` with `{ "icon": "🦊" }` sets the
 * project icon, `{ "icon": null }` clears it back to the default. Only the
 * project owner (the administrator, `authorize`) may; members and
 * observers get 403, and an Agent's Bearer Token never opens the Workbench
 * API (server.ts).
 */
export async function serveProjectIcon(context: {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly store: Store;
  readonly project_id: ProjectId;
  readonly authorize: () => unknown;
}): Promise<void> {
  const { req, res, store, project_id } = context;
  if (req.method !== "POST") methodNotAllowed(["POST"]);
  context.authorize();
  const body = await readJsonBody(req);
  const icon = body.icon;
  if (
    Object.keys(body).length !== 1 ||
    (icon !== null && typeof icon !== "string")
  )
    throw new HttpRejection(400, "validation_failed", "图标请求无效");
  const result = store.uow.run(() => {
    // Revalidated under the write lock, like the other Workbench writes.
    context.authorize();
    return store.setProjectIcon(project_id, icon);
  });
  if (!result.ok)
    throw new HttpRejection(
      result.error.code === "not_found" ? 404 : 400,
      result.error.code,
      result.error.message,
    );
  const [view] = projectViews(store, [result.value]);
  sendJson(res, 200, { project: view });
}
