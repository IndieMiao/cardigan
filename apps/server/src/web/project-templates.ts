import type { IncomingMessage, ServerResponse } from "node:http";
import {
  type Clock,
  HARNESSES,
  type MemberId,
  validProjectTemplateId,
} from "@cardigan/domain";
import {
  builtinProjectTemplateContent,
  createProjectTemplate,
  listProjectTemplates,
  type ProjectMergeGate,
  ProjectTemplateError,
  type ProjectTemplateSource,
  projectTemplateChoices,
  projectTemplateDetail,
  projectTemplateSourceFromProject,
  setProjectTemplateStatus,
  updateProjectTemplate,
} from "@cardigan/host";
import type { Store, WebSession } from "@cardigan/store";
import { z } from "zod";
import {
  HttpRejection,
  methodNotAllowed,
  readJsonBody,
  sendJson,
} from "./http.js";
import { ownerWebActor } from "./session-actor.js";

/**
 * C-1044: the Workbench project templates page. Every route here is the
 * administrator's (`handleApi` refuses anyone else first, and each write
 * checks the session again); the host functions the CLI uses decide every
 * rule, so both share one set of data and checks.
 */
export interface ProjectTemplatesContext {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly store: Store;
  readonly clock: Clock;
  /** The path after `/api/project-templates`. */
  readonly rest: string;
  /** The merge gate of a project, for its check workflow path. */
  readonly mergeGate: (project_id: string) => ProjectMergeGate | undefined;
  /** The active administrator's session, or a throw. */
  readonly authorize: () => WebSession;
}

const createInput = z
  .object({
    id: z.string(),
    name: z.string().optional(),
    source: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("blank") }).strict(),
      z
        .object({
          kind: z.literal("template"),
          id: z.string(),
          version: z.number().int().positive().optional(),
        })
        .strict(),
      z.object({ kind: z.literal("project"), project_id: z.string() }).strict(),
    ]),
  })
  .strict();
const updateInput = z
  .object({
    content: z.unknown(),
    expected_version: z.number().int().nonnegative(),
  })
  .strict();

function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const parsed = schema.safeParse(body);
  if (!parsed.success)
    throw new HttpRejection(
      400,
      "validation_failed",
      "提交的内容不完整，请刷新页面后重试",
    );
  return parsed.data;
}

/** Templates are global; the actor's project is not used (as in the CLI). */
function actor(session: WebSession) {
  if (!session.member_id)
    throw new HttpRejection(403, "owner_required", "仅管理员可以访问");
  return ownerWebActor("project-templates", session.member_id as MemberId);
}

function detail(store: Store, id: string) {
  const found = projectTemplateDetail(store, id);
  if (!found)
    throw new HttpRejection(404, "not_found", `项目模板 ${id} 不存在`);
  return found;
}

/** The host's refusal, worded for a person, as a 409 the page shows. */
function rejection(error: unknown): unknown {
  return error instanceof ProjectTemplateError
    ? new HttpRejection(409, "project_template_rejected", error.message)
    : error;
}
function refuse<T>(operation: () => T): T {
  try {
    return operation();
  } catch (error) {
    throw rejection(error);
  }
}

export async function serveProjectTemplates(
  c: ProjectTemplatesContext,
): Promise<void> {
  const { req, res, store, rest } = c;
  c.authorize();
  if (rest === "" || rest === "/") {
    if (req.method === "GET") {
      sendJson(res, 200, {
        templates: listProjectTemplates(store),
        // What the editor may add: the default pack with its launch defaults.
        default_roles: builtinProjectTemplateContent().roles,
        harnesses: HARNESSES,
      });
      return;
    }
    if (req.method !== "POST") methodNotAllowed(["GET", "POST"]);
    const input = parse(createInput, await readJsonBody(req));
    if (!validProjectTemplateId(input.id))
      throw new HttpRejection(
        400,
        "validation_failed",
        "模板编号只能含小写字母、数字和短横线，最长 64 个字符",
      );
    const given = input.source;
    let source: ProjectTemplateSource =
      given.kind === "template"
        ? {
            kind: "template",
            id: given.id,
            ...(given.version === undefined ? {} : { version: given.version }),
          }
        : { kind: "blank" };
    let notes: readonly string[] = [];
    if (given.kind === "project") {
      const project = given.project_id;
      const read = await projectTemplateSourceFromProject(
        store,
        project,
        c.mergeGate(project),
      ).catch((error: unknown) => {
        throw rejection(error);
      });
      source = read.source;
      notes = read.notes;
    }
    const name = input.name?.trim();
    const created = refuse(() =>
      createProjectTemplate(store, actor(c.authorize()), {
        id: input.id,
        ...(name ? { name } : {}),
        source,
        now: c.clock.now(),
      }),
    );
    sendJson(res, 200, { template: detail(store, created.template_id), notes });
    return;
  }

  const match = /^\/([^/]+)(?:\/(update|activate|deactivate))?$/.exec(rest);
  const id = decodeURIComponent(match?.[1] ?? "");
  if (match === null || !validProjectTemplateId(id))
    throw new HttpRejection(404, "not_found", "not found");
  const action = match[2];
  if (action === undefined) {
    if (req.method !== "GET") methodNotAllowed(["GET"]);
    sendJson(res, 200, detail(store, id));
    return;
  }
  if (req.method !== "POST") methodNotAllowed(["POST"]);
  const body = await readJsonBody(req);
  if (action === "update") {
    const input = parse(updateInput, body);
    refuse(() =>
      updateProjectTemplate(store, actor(c.authorize()), {
        id,
        content: input.content,
        expected_version: input.expected_version,
        now: c.clock.now(),
      }),
    );
  } else {
    if (Object.keys(body).length > 0)
      throw new HttpRejection(400, "validation_failed", "启停不需要参数");
    refuse(() =>
      setProjectTemplateStatus(store, actor(c.authorize()), {
        id,
        status: action === "activate" ? "active" : "inactive",
        now: c.clock.now(),
      }),
    );
  }
  sendJson(res, 200, detail(store, id));
}

/** C-1044: what “新建项目” offers; a switched-off template is not among them. */
export function serveProjectTemplateChoices(c: {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly store: Store;
}): void {
  if (c.req.method !== "GET") methodNotAllowed(["GET"]);
  sendJson(c.res, 200, { templates: projectTemplateChoices(c.store) });
}
