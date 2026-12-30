import type { IncomingMessage, ServerResponse } from "node:http";
import type { CacheMissReason } from "./cache-outcome.js";

/**
 * HTTP plumbing for the Workbench listener: one place that decides response
 * headers, the JSON error envelope and the request checks of M5 plan §3.2.
 *
 * There is no framework on purpose: the surface is a dozen routes, and every
 * check below (Host, Origin, Content-Type, cookie flags) has to be visible in
 * one file to be reviewable.
 */

/**
 * Headers on every response, including static files (M5 plan §3.2).
 *
 * `default-src 'self'` with `script-src 'self'` forbids inline scripts, so a
 * Markdown body written by an Agent can never become executable code.
 * `style-src` allows inline styles: React style attributes and Vite's injected
 * CSS are not a script surface, and disallowing them would break the UI for no
 * security gain.
 */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "Content-Security-Policy": [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self'",
    "connect-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "object-src 'none'",
  ].join("; "),
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Permissions-Policy": "geolocation=(), microphone=(), camera=()",
};

/** Largest JSON body the Workbench accepts; login is a few hundred bytes. */
export const MAX_JSON_BODY_BYTES = 64 * 1024;

/** Session cookie name (§3.2). */
export const SESSION_COOKIE = "cardigan_session";

/**
 * C-949: what a `web_http` line may add besides its route template. The
 * project is set only after login and only for a registered project (the
 * same ids `repository_lock` and attention events log); the card query is a
 * fixed vocabulary of parameter names, never their values.
 */
export interface RequestLogTags {
  project_id?: string;
  /** Card list shape: `board`, `list` or `ids` (dependency lookups). */
  query?: "board" | "list" | "ids";
  /** Names of the non-empty card filters, sorted; values are never logged. */
  query_filters?: readonly string[];
  /** `cursor` (a lane's next page), `page` (past the first), `delta`. */
  query_paging?: readonly string[];
  /** C-1011: the read answered from its cache (card detail, card page). */
  cache_hit?: boolean;
  /** C-1006: why it did not (`cache-outcome.ts`). */
  cache_miss?: CacheMissReason;
  /**
   * C-1011: index of the read worker thread the read ran in. C-1006: the
   * slow (card detail) workers follow the project workers.
   */
  read_worker?: number;
  /** C-1006: the read waited for an identical one queued before it. */
  read_coalesced?: true;
}

const CARD_FILTER_PARAMS = [
  "experiment",
  "next",
  "overview",
  "parent",
  "q",
  "role",
  "status",
  "template",
] as const;

/** C-949: the card list query's shape for `web_http`, from parameter names. */
export function cardsQueryLog(url: URL): RequestLogTags {
  const params = url.searchParams;
  const present = (name: string) => (params.get(name) ?? "").trim() !== "";
  const filter = params.get("filter");
  const filters: string[] = CARD_FILTER_PARAMS.filter(present);
  if (filter && filter !== "all") filters.push("filter");
  const paging = [
    ...(present("cursor") ? ["cursor"] : []),
    ...(present("since_version") ? ["delta"] : []),
    ...(present("page") && params.get("page") !== "1" ? ["page"] : []),
  ];
  return {
    query: present("ids")
      ? "ids"
      : params.get("mode") === "board"
        ? "board"
        : "list",
    query_filters: filters.sort(),
    ...(paging.length ? { query_paging: paging } : {}),
  };
}

/**
 * C-1011: every route the Workbench serves, as a fixed template. `:name`
 * stands for one path segment (an identifier, never logged); `(a|b)` lists
 * the fixed words a segment may be. A path that matches none is `unmatched`
 * (under `/api`) or `/static/*`. Keep this list in step with the handlers:
 * `request-route.test.ts` sends every read route through it.
 */
const P = "/api/projects/:project_id";
export const ROUTE_TEMPLATES: readonly string[] = [
  // Session, account and process.
  "/api/login",
  "/api/logout",
  "/api/session",
  "/api/me",
  "/api/me/feishu",
  "/api/projects",
  "/api/offsite",
  "/api/process-health",
  "/api/run-mode",
  "/api/refs/resolve",
  "/api/invitations/accept",
  "/api/password-resets/accept",
  // C-685: the shared file library.
  "/api/shared-files",
  "/api/shared-files/(versions|download|dirs|uploads|delete)",
  "/api/shared-files/uploads/commit",
  // C-705: the device pairing code travels in the body, never in the path.
  "/api/device-pairings",
  "/api/device-pairings/(status|init-script|initialized)",
  "/api/avatars/:sha256",
  // C-989: the members page.
  "/api/members",
  "/api/members/invitations",
  "/api/members/:id/(role|grants|deactivate|activate)",
  // C-1044: the project templates page.
  "/api/project-templates",
  "/api/project-templates/:id",
  "/api/project-templates/:id/(update|activate|deactivate)",
  "/api/project-template-choices",
  // C-1043: the new project page.
  "/api/project-new",
  "/api/project-new/:project",
  "/api/project-new/:project/(retry|staff)",
  "/api/project-new-staff",
  "/api/feishu-settings",
  "/api/feishu-settings/(preview|confirm)",
  "/api/feishu-settings/test/(lark|lark_app)",
  "/api/launch-settings",
  "/api/launch-settings/(profiles|checks|models|model-check|preview|confirm)",
  // C-1104: the owner's project icon write.
  `${P}/icon`,
  // Project reads.
  `${P}/(cards|needs-you|notices|snapshot|execution|activity|stream|preferences|release-notes|favorites|uploads|employees|capability-guides|decision-history|card-templates|roles|memory|machines|worker-wizards)`,
  `${P}/cards/version`,
  `${P}/needs-you/(version|counts)`,
  `${P}/execution/(capacity|diagnostics)`,
  `${P}/execution/assignments/:id/(runs|start|stop|diff)`,
  `${P}/employees/options`,
  `${P}/employees/:id/update`,
  `${P}/cards/:id`,
  `${P}/cards/:id/(mentions|favorite|attachment-refs)`,
  `${P}/cards/:id/attachment-refs/:attachment_id`,
  `${P}/cards/:id/attachment-refs/:attachment_id/(thumbnail|preview|poster)`,
  `${P}/attachments/:id`,
  `${P}/attachments/:id/(thumbnail|preview|poster)`,
  `${P}/uploads/:id`,
  `${P}/prechecks/:attempt_id`,
  `${P}/merge-checks/:attempt_id`,
  `${P}/merge-batches/:id`,
  `${P}/card-templates/validate`,
  `${P}/card-templates/:id`,
  `${P}/card-templates/:id/history`,
  `${P}/roles/copy`,
  `${P}/roles/:id`,
  `${P}/roles/:id/(history|export|update|activate|deactivate|rollback)`,
  `${P}/role-document/(preview|apply)`,
  `${P}/memory/(layers|proposals|confirmations|events|delegations)`,
  `${P}/memory/delegations/:id`,
  `${P}/memory/assets/:id`,
  `${P}/memory/proposals/:id/decision`,
  `${P}/memory/entries/:key`,
  `${P}/memory/entries/:key/(diff|assets|retire|restore|rollback|owner-confirm)`,
  `${P}/machines/:id`,
  `${P}/machines/:id/(check|drain|resume|devices)`,
  `${P}/machines/:id/checks/:check_id`,
  `${P}/machines/:id/devices/:type/:device`,
  `${P}/machines/:id/reservations/:reservation_id/cancel`,
  `${P}/worker-wizards/(defaults|pairing)`,
  `${P}/worker-wizards/machines/:id`,
  `${P}/worker-wizards/:id`,
  `${P}/worker-wizards/:id/(confirm|run|cancel|launch-preview|enable)`,
  // Project writes.
  `${P}/notices/read`,
  `${P}/work-items/:id/(manual-assign|replace-primary|cancel)`,
  `${P}/(cards|decisions|human-actions)/:id/(comments|comment-edit|instructions|attachments|resolve|complete|update|cancel|reassign|merge-blocking|supersede|recheck-merge|mark-done|story-confirm|sensitive|merge-solo|merge-window|design-followup|experiment-abandon|distill|distillation-decision|source-unrelated)`,
];

/** One template: the regex for a path, and how to print the match. */
const ROUTES = ROUTE_TEMPLATES.map((template) => {
  const parts = template.split("/").map((part) => {
    if (part.startsWith(":")) return { source: "[^/]+", fixed: part };
    if (part.startsWith("(")) return { source: part, fixed: undefined };
    return {
      source: part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
      fixed: part,
    };
  });
  return {
    regex: new RegExp(`^${parts.map((p) => p.source).join("/")}$`),
    // A `(a|b)` segment prints the word the path used: it is one of the
    // listed words, never an identifier.
    print: (path: string) => {
      const segments = path.split("/");
      return parts
        .map((p, i) => (p.fixed === undefined ? segments[i] : p.fixed))
        .join("/");
    },
  };
});

/** Fixed templates only: neither identifiers nor query strings reach logs. */
export function requestRoute(path: string): string {
  for (const route of ROUTES)
    if (route.regex.test(path)) return route.print(path);
  return path.startsWith("/api") ? "unmatched" : "/static/*";
}

const CARD_SECTIONS = new Set([
  "overview",
  "timeline",
  "work",
  "records",
  "attachments",
]);
const NEEDS_SECTIONS = new Set([
  "decisions",
  "merges",
  "actions",
  "later",
  "notices",
]);

/**
 * C-1011: which part of a card detail or Needs You page a read asked for,
 * from a fixed vocabulary: `full` without `section`, `other` for a value the
 * route refuses. Other routes have no section.
 */
export function requestSection(
  route: string,
  params: URLSearchParams,
): string | undefined {
  const sections =
    route === `${P}/cards/:id`
      ? CARD_SECTIONS
      : route === `${P}/needs-you`
        ? NEEDS_SECTIONS
        : undefined;
  if (!sections) return undefined;
  const section = params.get("section");
  if (section === null) return "full";
  return sections.has(section) ? section : "other";
}

export interface ErrorBody {
  readonly error: {
    readonly code: string;
    readonly message: string;
    readonly details?: unknown;
  };
}

/**
 * A rejection that ends the request with a status and the shared JSON envelope.
 * Thrown from route handlers and caught by the listener.
 */
export class HttpRejection extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
    readonly headers: Readonly<Record<string, string>> = {},
  ) {
    super(message);
  }
}

export const reject = (
  status: number,
  code: string,
  message: string,
  options: {
    readonly details?: unknown;
    readonly headers?: Readonly<Record<string, string>>;
  } = {},
): never => {
  throw new HttpRejection(
    status,
    code,
    message,
    options.details,
    options.headers ?? {},
  );
};

const UNAUTHORIZED_HINT: Readonly<Record<string, string>> = {
  "WWW-Authenticate": 'Session realm="cardigan-workbench"',
};

/** 401 for an absent, expired or revoked session (§3.2 credential separation). */
export function unauthorized(message = "login required"): never {
  return reject(401, "unauthorized", message, {
    headers: UNAUTHORIZED_HINT,
  });
}

/**
 * C-614: `imageOrigin` is the private OSS bucket origin that signed thumbnail
 * and preview redirects point to; only images may load from it.
 */
export function applySecurityHeaders(
  res: ServerResponse,
  bucketOrigin?: string,
): void {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    res.setHeader(
      name,
      bucketOrigin && name === "Content-Security-Policy"
        ? value
            .replace(
              "img-src 'self' data: blob:",
              `img-src 'self' data: blob: ${bucketOrigin}`,
            )
            // C-685: shared-library uploads go from the browser straight to
            // the private bucket with a signed PUT.
            .replace("connect-src 'self'", `connect-src 'self' ${bucketOrigin}`)
        : value,
    );
  }
}

/** JSON response; API bodies are never cached. */
export function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Readonly<Record<string, string>> = {},
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    "Cache-Control": "no-store",
    ...headers,
  });
  res.end(payload);
}

/** C-644: a JSON body a read worker already serialized. */
export function sendJsonText(
  res: ServerResponse,
  status: number,
  payload: string,
  headers: Readonly<Record<string, string>> = {},
): void {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    "Cache-Control": "no-store",
    ...headers,
  });
  res.end(payload);
}

export function sendError(
  res: ServerResponse,
  status: number,
  code: string,
  message: string,
  options: {
    readonly details?: unknown;
    readonly headers?: Readonly<Record<string, string>>;
  } = {},
): void {
  const body: ErrorBody = {
    error: {
      code,
      message,
      ...(options.details === undefined ? {} : { details: options.details }),
    },
  };
  sendJson(res, status, body, options.headers ?? {});
}

/**
 * The `Host` header must name this listener (§3.2, DNS rebinding).
 *
 * A page on `evil.example` that resolves to 127.0.0.1 still sends its own Host,
 * so this check stops the rebinding attack before any credential is read.
 */
export function requireHost(
  req: IncomingMessage,
  allowed: readonly string[],
): string {
  const header = req.headers.host;
  if (header === undefined || !allowed.includes(header)) {
    throw new HttpRejection(
      421,
      "misdirected_request",
      "unexpected Host header",
      { allowed },
    );
  }
  return header;
}

/**
 * Every state-changing request must come from the page we serve (§3.2, CSRF).
 *
 * `SameSite=Strict` already keeps the cookie off cross-site requests; checking
 * Origin as well means a request from anywhere else is refused explicitly
 * instead of merely arriving without credentials.
 */
export function requireOrigin(
  req: IncomingMessage,
  host: string,
  publicOrigins: readonly string[] = [],
): string {
  const expected = publicOrigins.includes(`https://${host}`)
    ? `https://${host}`
    : `http://${host}`;
  if (req.method === "GET" || req.method === "HEAD") {
    return expected;
  }
  const origin = req.headers.origin;
  if (typeof origin !== "string" || origin.length === 0) {
    throw new HttpRejection(
      403,
      "origin_required",
      "Origin header is required for this request",
    );
  }
  if (origin !== expected && !publicOrigins.includes(origin)) {
    throw new HttpRejection(403, "origin_rejected", "unexpected Origin", {
      expected,
    });
  }
  return origin;
}

/** JSON bodies only, and bounded (§3.2). */
export async function readJsonBody(
  req: IncomingMessage,
  limit = MAX_JSON_BODY_BYTES,
  tooLarge = "request body is too large",
): Promise<Record<string, unknown>> {
  const contentType = req.headers["content-type"];
  const type = Array.isArray(contentType) ? contentType[0] : contentType;
  if (type === undefined || !/^application\/json\b/i.test(type.trim())) {
    throw new HttpRejection(
      415,
      "unsupported_media_type",
      "this endpoint requires application/json",
    );
  }
  const declared = Number(req.headers["content-length"] ?? "0");
  if (Number.isFinite(declared) && declared > limit) {
    throw new HttpRejection(413, "payload_too_large", tooLarge);
  }

  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk)
      ? chunk
      : Buffer.from(chunk as string);
    size += buffer.byteLength;
    if (size > limit) {
      throw new HttpRejection(413, "payload_too_large", tooLarge);
    }
    chunks.push(buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (text.trim().length === 0) {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new HttpRejection(400, "invalid_json", "body is not valid JSON");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HttpRejection(400, "invalid_json", "body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

/** `Cookie: a=1; b=2` → map. Later duplicates win, which browsers do not send. */
export function parseCookies(
  header: string | string[] | undefined,
): Map<string, string> {
  const cookies = new Map<string, string>();
  const values = Array.isArray(header)
    ? header
    : header === undefined
      ? []
      : [header];
  for (const value of values) {
    for (const part of value.split(";")) {
      const index = part.indexOf("=");
      if (index <= 0) continue;
      const name = part.slice(0, index).trim();
      const raw = part.slice(index + 1).trim();
      if (name.length === 0) continue;
      try {
        cookies.set(name, decodeURIComponent(raw));
      } catch {
        // A malformed escape is just an unusable cookie.
        cookies.set(name, raw);
      }
    }
  }
  return cookies;
}

export function sessionCookie(
  token: string,
  maxAgeSeconds: number,
  secure = false,
): string {
  return [
    `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Strict",
    `Max-Age=${maxAgeSeconds}`,
    ...(secure ? ["Secure"] : []),
  ].join("; ");
}

/** Logout: the same attributes, an empty value and no lifetime. */
export function clearedSessionCookie(secure = false): string {
  return sessionCookie("", 0, secure);
}

export function methodNotAllowed(allowed: readonly string[]): never {
  return reject(405, "method_not_allowed", "method not allowed", {
    headers: { Allow: allowed.join(", ") },
  });
}
