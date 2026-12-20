import { createPrivateKey, sign } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { basename, relative } from "node:path";
import {
  CheckExecutorUnavailable,
  type OpenFailureLog,
} from "./check-executor.js";
import { CHECKOUT_LIMITS } from "./checkout-limits.js";
import {
  type ExecutorHttpObservation,
  recordGithubHttp,
  safeRequestId,
  summarizeErrorText,
  summarizeProviderBody,
} from "./executor-diagnostics.js";
import {
  GithubProgressTimeout,
  githubDeadline,
  githubProgressDeadline,
} from "./github-deadline.js";
import { githubProxyFetch } from "./github-proxy-fetch.js";
import { GithubRateLimit, GithubRetryLater } from "./github-rate-limit.js";
import type { GithubMergeGateExecutor } from "./merge-gate-executors.js";
import { secureCredentialFile } from "./merge-push-config.js";

export type GithubFailureCategory =
  | "auth"
  | "api"
  | "security"
  | "recovery_incomplete"
  | "dispatch_unknown"
  | "card_busy"
  /** C-876: an earlier server's run of this attempt cannot be proven after a restart. */
  | "resume_unproven";
/** Only fixed categories escape a credential/API boundary, never cause/body/URL. */
export class GithubExecutorError extends CheckExecutorUnavailable {
  constructor(category: GithubFailureCategory) {
    super(category);
  }
}
/** Fixed 404 evidence; only unbound dispatch discovery may defer this error. */
export class GithubNotFoundError extends GithubExecutorError {
  constructor() {
    super("api");
    this.diagnostic = "HTTP 404";
  }
}
export type GithubLogFailure = "timeout" | "network" | "http";
/** Classified job log download failure. The diagnostic is assembled only from
 * fixed text, numbers and allow-listed error names, codes and messages. */
export class GithubLogError extends GithubExecutorError {
  constructor(
    readonly failure: GithubLogFailure,
    diagnostic: string,
    readonly limit?: GithubProgressTimeout["limit"],
  ) {
    super("api");
    this.diagnostic = diagnostic;
  }
}
function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
/** Error names, codes and plain-word messages only: messages carrying hosts,
 * addresses, URLs or punctuation are dropped, never quoted. */
function errorChain(cause: unknown): string {
  const parts: string[] = [];
  let current = cause;
  for (let depth = 0; depth < 3 && current instanceof Error; depth++) {
    const name = /^[A-Za-z]{1,40}$/u.test(current.name)
      ? current.name
      : "Error";
    const message = /^[A-Za-z][A-Za-z ,'-]{0,79}$/u.test(current.message)
      ? `: ${current.message}`
      : "";
    const code =
      "code" in current &&
      typeof current.code === "string" &&
      /^[A-Z][A-Z0-9_]{1,40}$/u.test(current.code)
        ? ` (${current.code})`
        : "";
    parts.push(name + message + code);
    current = current.cause;
  }
  return parts.join(" <- ") || "未知错误";
}
/** Transport text may contain an Authorization header, signed URL or private key.
 * Preserve only provider status / known transport causes across this boundary. */
function transportFailure(category: GithubFailureCategory, cause: unknown) {
  const error = new GithubExecutorError(category);
  if (cause instanceof GithubExecutorError)
    error.diagnostic = cause.diagnostic ?? cause.message;
  else if (cause instanceof Error) {
    const underlying = cause.cause ?? cause;
    const code =
      underlying && typeof underlying === "object" && "code" in underlying
        ? underlying.code
        : undefined;
    const detail =
      typeof code === "string" &&
      [
        "ETIMEDOUT",
        "ECONNRESET",
        "ECONNREFUSED",
        "ENOTFOUND",
        "EAI_AGAIN",
        "CERT_HAS_EXPIRED",
        "CERT_NOT_YET_VALID",
        "ERR_TLS_CERT_ALTNAME_INVALID",
        "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
        "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
        "SELF_SIGNED_CERT_IN_CHAIN",
        "DEPTH_ZERO_SELF_SIGNED_CERT",
        "UND_ERR_CONNECT_TIMEOUT",
        "UND_ERR_SOCKET",
      ].includes(code)
        ? code
        : cause.name === "TimeoutError"
          ? "GitHub operation timed out"
          : cause.name === "AbortError"
            ? "GitHub operation aborted"
            : undefined;
    if (detail) error.diagnostic = detail;
  }
  return error;
}
function githubOperation(path: string): ExecutorHttpObservation["operation"] {
  const bare = path.split("?")[0] ?? "";
  if (bare.startsWith("app/installations/")) return "token";
  if (bare.endsWith("/dispatches")) return "dispatch";
  if (/\/actions\/runs\/\d+$/u.test(bare)) return "run";
  if (bare.endsWith("/runs")) return "runs";
  if (bare.endsWith("/jobs")) return "jobs";
  return "other";
}
const ERROR_BODY_LIMIT = 4096;
/** Reads at most a few KiB of an error body; failures become fixed text. */
async function errorSummary(response: Response): Promise<string> {
  try {
    const reader = response.body?.getReader();
    if (!reader) return "无正文";
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (size < ERROR_BODY_LIMIT) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.byteLength;
    }
    if (size >= ERROR_BODY_LIMIT) void reader.cancel().catch(() => {});
    const text = Buffer.concat(chunks)
      .subarray(0, ERROR_BODY_LIMIT)
      .toString("utf8");
    return summarizeErrorText(text);
  } catch {
    return "响应正文不可读";
  }
}
export interface GithubRun {
  readonly id: number;
  readonly run_attempt: number;
  readonly path: string;
  readonly event: string;
  readonly head_branch: string;
  readonly head_sha: string;
  readonly actor: { readonly login: string };
  readonly triggering_actor?: { readonly login: string };
  readonly display_title: string;
  readonly name?: string;
  readonly html_url: string;
  readonly created_at: string;
  readonly status?: string;
  readonly conclusion?: string | null;
  readonly run_started_at?: string;
}
/** Compare only the fields used as trusted binding evidence, not provider metadata. */
export function sameGithubRun(a: GithubRun, b: GithubRun): boolean {
  const identity = (run: GithubRun) => [
    run.id,
    run.run_attempt,
    run.path,
    run.event,
    run.head_branch,
    run.head_sha,
    run.actor?.login,
    run.triggering_actor?.login,
    run.display_title,
    run.html_url,
    run.created_at,
  ];
  return JSON.stringify(identity(a)) === JSON.stringify(identity(b));
}
/** Host-only REST client. No response text or credential enters diagnostics. */
export interface GithubStep {
  readonly started_at?: string | null;
  readonly completed_at?: string | null;
  readonly name: string;
  readonly number: number;
  readonly status: string;
  readonly conclusion: string | null;
}
export interface GithubJob {
  readonly id: number;
  readonly run_id: number;
  readonly run_attempt: number;
  readonly head_sha: string;
  readonly name: string;
  readonly status: string;
  readonly conclusion: string | null;
  /** C-894: reported by the jobs API; used only for the timing log. */
  readonly started_at?: string | null;
  readonly completed_at?: string | null;
  readonly steps: readonly GithubStep[];
}
export class GithubClient {
  private readonly rate: GithubRateLimit;
  #cached?: { token: string; expires: number };
  #refresh: Promise<string> | undefined;
  readonly #fetch: typeof fetch;
  constructor(
    private readonly options: {
      config: GithubMergeGateExecutor;
      dataDir: string;
      fetch?: typeof fetch;
      now?: () => number;
      rate?: GithubRateLimit;
      /** Job log download windows; defaults come from CHECKOUT_LIMITS. */
      logLimits?: Partial<{
        responseMs: number;
        idleMs: number;
        totalMs: number;
      }>;
    },
  ) {
    this.rate = options.rate ?? new GithubRateLimit(undefined, options.now);
    // C-1067: with a host GitHub proxy every API request goes through it.
    this.#fetch =
      options.fetch ??
      (options.config.proxy ? githubProxyFetch(options.config.proxy) : fetch);
  }
  private now() {
    return this.options.now?.() ?? Date.now();
  }
  async token(): Promise<string> {
    if (this.#cached && this.now() < this.#cached.expires - 60_000)
      return this.#cached.token;
    if (this.#refresh) return this.#refresh;
    this.#refresh = githubDeadline((signal) => this.exchange(signal)).catch(
      (error: unknown) => {
        if (
          error instanceof GithubExecutorError ||
          error instanceof GithubRetryLater
        )
          throw error;
        throw transportFailure("auth", error);
      },
    );
    try {
      return await this.#refresh;
    } finally {
      this.#refresh = undefined;
    }
  }
  private async exchange(signal: AbortSignal): Promise<string> {
    try {
      const { config, dataDir } = this.options;
      const path = await secureCredentialFile(
        dataDir,
        relative(dataDir, config.privateKeyFile),
      );
      const file = await open(
        path,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      let pem: Buffer;
      try {
        const stat = await file.stat();
        if (
          !stat.isFile() ||
          stat.nlink !== 1 ||
          stat.uid !== process.getuid?.() ||
          (stat.mode & 0o7777) !== 0o600
        )
          throw new Error("Invalid private key");
        pem = await file.readFile();
      } finally {
        await file.close();
      }
      let jwt: string;
      try {
        const key = createPrivateKey(pem);
        if (key.asymmetricKeyType !== "rsa") throw new Error("Invalid App key");
        const now = Math.floor(this.now() / 1000);
        const unsigned = [
          Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString(
            "base64url",
          ),
          Buffer.from(
            JSON.stringify({
              iat: now - 60,
              exp: now + 540,
              iss: String(config.appId),
            }),
          ).toString("base64url"),
        ].join(".");
        jwt = `${unsigned}.${sign("RSA-SHA256", Buffer.from(unsigned), key).toString("base64url")}`;
      } finally {
        pem.fill(0);
      }
      const { body } = await this.request(
        `app/installations/${config.installationId}/access_tokens`,
        jwt,
        "POST",
        {
          repositories: [config.repo.split("/")[1]],
          permissions: {
            actions: "write",
            contents: "write",
            workflows: "write",
            metadata: "read",
          },
        },
        undefined,
        signal,
      );
      signal.throwIfAborted();
      const expires = Date.parse(body.expires_at as string);
      if (
        typeof body.token !== "string" ||
        // Q-661: local credential boundary, not a provider length guarantee.
        !/^[A-Za-z0-9_.-]{1,2048}$/u.test(body.token) ||
        !Number.isFinite(expires) ||
        expires <= this.now() + 60_000
      )
        throw new Error("Invalid installation token");
      this.#cached = { token: body.token, expires };
      return body.token;
    } catch (error) {
      if (error instanceof GithubRetryLater) throw error;
      throw transportFailure("auth", error);
    }
  }
  private async request(
    path: string,
    token: string,
    method = "GET",
    body?: unknown,
    etag?: string,
    signal?: AbortSignal,
  ): Promise<{
    body: Record<string, unknown>;
    link: string | null;
    etag?: string;
    unchanged?: boolean;
  }> {
    try {
      return await githubDeadline(async (deadline) => {
        const refund = this.rate.reserve();
        const operation = githubOperation(path);
        let response: Response;
        try {
          response = await this.#fetch(`https://api.github.com/${path}`, {
            method,
            redirect: "error",
            signal: deadline,
            headers: {
              ...(etag ? { "If-None-Match": etag } : {}),
              Authorization: `Bearer ${token}`,
              Accept: "application/vnd.github+json",
              "X-GitHub-Api-Version": "2022-11-28",
              "Content-Type": "application/json",
            },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          });
        } catch (cause) {
          // C-681: only a fixed transport code, never the error text.
          recordGithubHttp({
            operation,
            method,
            summary:
              transportFailure("api", cause).diagnostic ?? "请求未得到响应",
          });
          throw cause;
        }
        const requestId = safeRequestId(
          response.headers.get("x-github-request-id"),
        );
        const observe = (summary: string) =>
          recordGithubHttp({
            operation,
            method,
            status: response.status,
            ...(requestId ? { requestId } : {}),
            summary,
          });
        deadline.throwIfAborted();
        if (response.status === 304) {
          observe("未变更");
          refund();
          return { body: {}, link: null, unchanged: true };
        }
        if (response.status === 403 || response.status === 429)
          this.rate.backoff(response.headers.get("retry-after"));
        if (!response.ok) {
          observe(await errorSummary(response));
          if (response.status === 404) throw new GithubNotFoundError();
          const error = new GithubExecutorError("api");
          error.diagnostic = `HTTP ${response.status}`;
          throw error;
        }
        if (response.status === 204 || response.status === 202) {
          observe("无正文");
          return { body: {}, link: null };
        }
        let result: unknown;
        try {
          result = await response.json();
        } catch (cause) {
          if (!(cause instanceof SyntaxError)) throw cause;
          observe("响应 JSON 无效");
          const error = new GithubExecutorError("api");
          error.diagnostic = "Invalid GitHub response JSON";
          throw error;
        }
        observe(summarizeProviderBody(result));
        if (!result || typeof result !== "object" || Array.isArray(result)) {
          const error = new GithubExecutorError("api");
          error.diagnostic = "Invalid GitHub response object";
          throw error;
        }
        const responseEtag = response.headers.get("etag");
        return {
          body: result as Record<string, unknown>,
          link: response.headers.get("link"),
          ...(responseEtag ? { etag: responseEtag } : {}),
        };
      }, signal);
    } catch (error) {
      if (
        error instanceof GithubRetryLater ||
        error instanceof GithubExecutorError
      )
        throw error;
      throw transportFailure(
        signal?.aborted ? "recovery_incomplete" : "api",
        error,
      );
    }
  }
  async dispatch(
    ref: string,
    inputs: Readonly<Record<string, string>>,
  ): Promise<number | undefined> {
    const { config } = this.options;
    const { body: result } = await this.request(
      `repos/${config.repo}/actions/workflows/${encodeURIComponent(basename(config.workflow))}/dispatches`,
      await this.token(),
      "POST",
      { ref, inputs, return_run_details: true },
    );
    // GitHub may return 204 (traditional) or a run id when supported.
    const id = result.workflow_run_id ?? result.id;
    if (id === undefined) return undefined;
    if (!Number.isSafeInteger(id) || (id as number) <= 0)
      throw new GithubExecutorError("security");
    return id as number;
  }
  /** C-611: visibility decides whether a hosted macOS run is billable. */
  async repository(
    signal?: AbortSignal,
  ): Promise<{ readonly private: boolean }> {
    const { body } = await this.request(
      `repos/${this.options.config.repo}`,
      await this.token(),
      "GET",
      undefined,
      undefined,
      signal,
    );
    if (typeof body.private !== "boolean")
      throw new GithubExecutorError("security");
    return { private: body.private };
  }
  async run(id: number, signal?: AbortSignal): Promise<GithubRun> {
    if (!Number.isSafeInteger(id) || id < 1)
      throw new GithubExecutorError("security");
    const { body } = await this.request(
      `repos/${this.options.config.repo}/actions/runs/${id}`,
      await this.token(),
      "GET",
      undefined,
      undefined,
      signal,
    );
    return body as unknown as GithubRun;
  }

  async runs(
    branch: string,
    since: string,
    signal?: AbortSignal,
    onObserved?: (page: readonly unknown[]) => void,
  ): Promise<readonly GithubRun[]> {
    try {
      return await githubDeadline(
        (deadline) => this.discover(branch, since, deadline, onObserved),
        signal,
      );
    } catch (error) {
      if (
        error instanceof GithubRetryLater ||
        error instanceof GithubExecutorError
      )
        throw error;
      throw transportFailure("recovery_incomplete", error);
    }
  }
  private async discover(
    branch: string,
    since: string,
    signal: AbortSignal,
    onObserved?: (page: readonly unknown[]) => void,
  ) {
    // GitHub's created filter has second precision. Fix the upper bound once;
    // subdivision must not extend the recovery interval while it is scanned.
    const from = Math.floor(Date.parse(since) / 1000);
    const to = Math.floor(this.now() / 1000);
    if (!Number.isFinite(from) || !Number.isFinite(to) || from > to)
      throw new GithubExecutorError("security");
    const path = `repos/${this.options.config.repo}/actions/workflows/${encodeURIComponent(basename(this.options.config.workflow))}/runs`;
    const windows: [number, number][] = [[from, to]];
    const found = new Map<number, GithubRun>();
    // Parent pages are incomplete discovery, but their observed identities
    // remain evidence. Subdivision cannot erase a conflict or a vanished ID.
    const observed = new Map<number, GithubRun>();
    const saturated: { start: number; end: number; count: number }[] = [];
    const add = (target: Map<number, GithubRun>, run: GithubRun) => {
      const previous = target.get(run.id);
      if (previous && !sameGithubRun(previous, run))
        throw new GithubExecutorError("security");
      target.set(run.id, run);
    };
    while (windows.length) {
      const [start, end] = windows.pop()!;
      const query = new URLSearchParams({
        event: "workflow_dispatch",
        branch,
        created: `${new Date(start * 1000).toISOString()}..${new Date(end * 1000).toISOString()}`,
        per_page: "100",
      });
      const windowRuns = new Map<number, GithubRun>();
      let total: number | undefined;
      for (let page = 1; ; page++) {
        if (signal?.aborted)
          throw new GithubExecutorError("recovery_incomplete");
        const paged = new URLSearchParams(query);
        paged.set("page", String(page));
        const { body, link } = await this.request(
          `${path}?${paged}`,
          await this.token(),
          "GET",
          undefined,
          undefined,
          signal,
        );
        if (signal?.aborted)
          throw new GithubExecutorError("recovery_incomplete");
        // A bad count, Link, sibling or time window invalidates this enumeration, not
        // the fact that GitHub returned an identifiable candidate on this very page.
        // These are only hints. The unchanged validation below gates every successful list.
        if (Array.isArray(body.workflow_runs)) onObserved?.(body.workflow_runs);
        if (
          !Array.isArray(body.workflow_runs) ||
          !Number.isSafeInteger(body.total_count) ||
          (body.total_count as number) < 0 ||
          body.workflow_runs.length > 100
        )
          throw new GithubExecutorError("security");
        const next = this.nextPage(link, path, query, page);
        if (total !== undefined && total !== body.total_count)
          throw new GithubExecutorError("recovery_incomplete");
        total = body.total_count as number;
        const before = windowRuns.size;
        for (const candidate of body.workflow_runs) {
          const run = candidate as GithubRun;
          const created = Date.parse(run?.created_at);
          if (
            !run ||
            !Number.isSafeInteger(run.id) ||
            run.id < 1 ||
            !Number.isFinite(created) ||
            created < start * 1000 ||
            created >= (end + 1) * 1000
          )
            throw new GithubExecutorError("security");
          add(observed, run);
          add(windowRuns, run);
        }
        if (windowRuns.size > total) throw new GithubExecutorError("security");
        // Filtered workflow queries expose at most 1000 records. Treat a
        // saturated count conservatively, including providers clamping counts.
        if (total >= 1000) {
          if (start === end)
            throw new GithubExecutorError("recovery_incomplete");
          saturated.push({ start, end, count: total });
          const middle = Math.floor((start + end) / 2);
          // Inclusive overlap preserves boundary records; global ID dedup
          // must still detect identity changes. Adjacent seconds become leaves.
          windows.push([middle === start ? end : middle, end], [start, middle]);
          break;
        }

        if (next === undefined && windowRuns.size === total) {
          for (const run of windowRuns.values()) add(found, run);
          break;
        }
        // Empty/repeated pages, count drift or a capped/incomplete result must
        // never produce a partial successful scan or an unbounded page loop.
        if (
          windowRuns.size === before ||
          windowRuns.size === total ||
          page >= 10
        )
          throw new GithubExecutorError("recovery_incomplete");
        // Some intermediaries omit Link: use the count and rebuild the URL.
      }
    }
    for (const id of observed.keys()) {
      if (!found.has(id)) throw new GithubExecutorError("recovery_incomplete");
    }
    // Reconcile parent counts too: subdivision must not hide count drift.
    // Exactly 1000 can be a clamped provider count; it is only a lower bound.
    for (const { start, end, count } of saturated) {
      const actual = [...found.values()].filter((run) => {
        const created = Date.parse(run.created_at);
        return created >= start * 1000 && created < (end + 1) * 1000;
      }).length;
      if (actual < count || (count > 1000 && actual !== count))
        throw new GithubExecutorError("recovery_incomplete");
    }
    return [...found.values()];
  }
  /** D4 lists once per maintenance cycle; missing bound ids are queried directly. */
  async pollRuns(etag?: string, signal?: AbortSignal) {
    const result = await this.request(
      `repos/${this.options.config.repo}/actions/workflows/${encodeURIComponent(basename(this.options.config.workflow))}/runs?per_page=100`,
      await this.token(),
      "GET",
      undefined,
      etag,
      signal,
    );
    if (result.unchanged) return { unchanged: true as const };
    if (!Array.isArray(result.body.workflow_runs))
      throw new GithubExecutorError("security");
    return {
      unchanged: false as const,
      runs: result.body.workflow_runs as GithubRun[],
      etag: result.etag,
    };
  }
  async jobs(id: number, signal?: AbortSignal): Promise<readonly GithubJob[]> {
    if (!Number.isSafeInteger(id) || id < 1)
      throw new GithubExecutorError("security");
    const { body, link } = await this.request(
      `repos/${this.options.config.repo}/actions/runs/${id}/attempts/1/jobs?per_page=100`,
      await this.token(),
      "GET",
      undefined,
      undefined,
      signal,
    );
    if (
      !Array.isArray(body.jobs) ||
      body.total_count !== body.jobs.length ||
      link?.includes('rel="next"')
    )
      throw new GithubExecutorError("security");
    return body.jobs as GithubJob[];
  }
  async cancel(id: number, signal?: AbortSignal): Promise<void> {
    if (!Number.isSafeInteger(id) || id < 1)
      throw new GithubExecutorError("security");
    await this.request(
      `repos/${this.options.config.repo}/actions/runs/${id}/cancel`,
      await this.token(),
      "POST",
      undefined,
      undefined,
      signal,
    );
  }
  async jobLog(
    id: number,
    open: OpenFailureLog,
    parent?: AbortSignal,
  ): Promise<void> {
    if (!Number.isSafeInteger(id) || id < 1)
      throw new GithubExecutorError("security");
    const limits = {
      responseMs: CHECKOUT_LIMITS.remoteCommandMs,
      idleMs: CHECKOUT_LIMITS.logIdleMs,
      totalMs: CHECKOUT_LIMITS.logDownloadMs,
      ...this.options.logLimits,
    };
    const started = Date.now();
    let received = 0;
    // Only transport stages are network failures; local log processing is not.
    let stage = "transport" as "transport" | "local";
    try {
      return await githubProgressDeadline(
        async (signal, progress) => {
          const token = await this.token();
          signal.throwIfAborted();
          this.rate.reserve();
          const init = {
            redirect: "manual" as const,
            signal,
          };
          let response = await this.#fetch(
            `https://api.github.com/repos/${this.options.config.repo}/actions/jobs/${id}/logs`,
            { ...init, headers: { Authorization: `Bearer ${token}` } },
          );
          signal.throwIfAborted();
          if (response.status === 403 || response.status === 429)
            this.rate.backoff(response.headers.get("retry-after"));
          if (response.status === 302) {
            let url: URL;
            try {
              url = new URL(response.headers.get("location") ?? "");
            } catch {
              throw new GithubLogError("http", "HTTP 302 跳转地址无效");
            }
            if (
              url.protocol !== "https:" ||
              url.username ||
              url.password ||
              url.port ||
              !(
                url.hostname.endsWith(".blob.core.windows.net") ||
                url.hostname.endsWith(".actions.githubusercontent.com")
              )
            )
              throw new GithubExecutorError("security");
            // Signed storage URLs never receive the App token and cannot redirect again.
            this.rate.reserve();
            response = await this.#fetch(url, {
              ...init,
              redirect: "error",
            });
          }
          signal.throwIfAborted();
          if (response.status === 403 || response.status === 429)
            this.rate.backoff(response.headers.get("retry-after"));
          if (response.status === 404) throw new GithubNotFoundError();
          if (response.status === 401) {
            const error = new GithubExecutorError("auth");
            error.diagnostic = "HTTP 401";
            throw error;
          }
          if (!response.ok)
            throw new GithubLogError("http", `HTTP ${response.status}`);
          if (!response.body)
            throw new GithubLogError(
              "http",
              `HTTP ${response.status} 无响应内容`,
            );
          const reader = response.body.getReader();
          stage = "local";
          const write = open(),
            decoder = new TextDecoder();
          // Headers arrived: from now on the window is renewed by body bytes.
          progress();
          try {
            while (true) {
              stage = "transport";
              const part = await reader.read();
              signal.throwIfAborted();
              if (part.done) break;
              received += part.value.length;
              stage = "local";
              write(decoder.decode(part.value, { stream: true }));
              // Renew after processing so slow local redaction of a large
              // chunk is not mistaken for a stalled download.
              progress();
            }
            if (!received) throw new GithubNotFoundError();
            stage = "local";
            write(decoder.decode());
          } finally {
            await reader.cancel();
          }
        },
        limits,
        parent,
      );
    } catch (error) {
      if (
        error instanceof GithubRetryLater ||
        error instanceof GithubExecutorError
      )
        throw error;
      const progress = `已接收 ${formatBytes(received)}，用时 ${Math.round((Date.now() - started) / 1000)} 秒`;
      if (error instanceof GithubProgressTimeout && !parent?.aborted) {
        const seconds = Math.round(error.ms / 1000);
        throw new GithubLogError(
          "timeout",
          `${
            error.limit === "response"
              ? `等待响应超过 ${seconds} 秒`
              : error.limit === "idle"
                ? `${seconds} 秒未收到新数据`
                : `超过下载总时限 ${seconds} 秒`
          }（${progress}）`,
          error.limit,
        );
      }
      if (parent?.aborted || stage === "local") {
        const failure = new GithubExecutorError("api");
        failure.diagnostic = parent?.aborted
          ? `日志下载已取消（${progress}）`
          : `日志处理失败：${errorChain(error)}`;
        throw failure;
      }
      throw new GithubLogError(
        "network",
        `${errorChain(error)}（${progress}）`,
      );
    }
  }
  private nextPage(
    link: string | null,
    path: string,
    query: URLSearchParams,
    page: number,
  ): number | undefined {
    if (!link) return undefined;
    let next: number | undefined;
    for (const part of link.split(",")) {
      const match =
        /^\s*<([^>]+)>\s*;\s*rel="?(next|prev|first|last)"?\s*$/u.exec(part);
      if (!match) throw new GithubExecutorError("security");
      if (match[2] !== "next") continue;
      let url: URL;
      try {
        url = new URL(match[1] as string);
      } catch {
        throw new GithubExecutorError("security");
      }
      const number = Number(url.searchParams.get("page"));
      if (
        next !== undefined ||
        url.origin !== "https://api.github.com" ||
        url.username ||
        url.password ||
        url.hash ||
        url.pathname !== `/${path}` ||
        url.searchParams.size !== query.size + 1 ||
        !Number.isSafeInteger(number) ||
        number !== page + 1 ||
        [...query].some(([key, value]) => url.searchParams.get(key) !== value)
      )
        throw new GithubExecutorError("security");
      next = number;
    }
    // Only the validated page number is used. Never send a credential to a
    // response-provided URL, even when the Link header looks well formed.
    return next;
  }
}
