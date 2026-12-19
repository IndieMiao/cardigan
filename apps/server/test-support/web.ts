import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Store } from "@cardigan/store";
import {
  resolveWebConfig,
  type WebConfigOverrides,
  type WebEnv,
} from "../src/web/config.js";
import {
  type RunningWebServer,
  startWebServer,
  type WebServerOptions,
} from "../src/web/server.js";

/**
 * Test support for the Workbench listener.
 *
 * Every harness gets its own in-memory store and its own static directory, so
 * tests never share a port, a cookie or a build.
 */

export interface WebHarness {
  readonly store: Store;
  readonly server: RunningWebServer;
  readonly port: number;
  readonly staticDir: string;
  /** Where attachment blobs live; separate from the static build directory. */
  readonly dataDir: string;
  /** `Host` header value a browser would send. */
  readonly hostHeader: string;
  /** Log in with `password` and return the cookie header value. */
  login(password: string): Promise<string>;
  close(): Promise<void>;
}

export interface HarnessOptions {
  readonly feishuSettingsPath?: string;
  /** Integration fixtures with independent processes must share the real write lock. */
  readonly diskStore?: boolean;
  /** C-644: run heavy reads in read workers on the disk store (needs `diskStore`). */
  readonly workbenchReads?: Omit<
    NonNullable<WebServerOptions["workbenchReads"]>,
    "dbPath"
  >;
  readonly launchSettings?: WebServerOptions["launchSettings"];
  readonly roleLaunchConfig?: WebServerOptions["roleLaunchConfig"];
  readonly executionDiagnostics?: WebServerOptions["executionDiagnostics"];
  readonly assignmentOps?: WebServerOptions["assignmentOps"];
  /** C-703: serve an existing store (left open on close) instead of a new one. */
  readonly store?: Store;
  readonly mergeGate?: WebServerOptions["mergeGate"];
  readonly projectNewLauncher?: WebServerOptions["projectNewLauncher"];
  readonly clock?: WebServerOptions["clock"];
  readonly contextUsage?: WebServerOptions["contextUsage"];
  readonly processRole?: WebServerOptions["processRole"];
  readonly log?: (event: Readonly<Record<string, unknown>>) => void;
  readonly env?: WebEnv;
  readonly overrides?: WebConfigOverrides;
  readonly password?: string;
  /** C-986: let members other than the owner sign in. */
  readonly allowMembers?: boolean;
  readonly staticFiles?: Readonly<Record<string, string>>;
  readonly stream?: {
    readonly pollMs?: number;
    readonly heartbeatMs?: number;
    readonly sessionCheckMs?: number;
  };
}

const DEFAULT_FILES: Readonly<Record<string, string>> = {
  "index.html":
    '<!doctype html><html><head><title>Cardigan</title></head><body><div id="root"></div><script type="module" src="/assets/app.js"></script></body></html>',
  "assets/app.js": "console.log('cardigan');",
  "assets/app.css": "body { color: #111; }",
};

export async function webHarness(
  options: HarnessOptions = {},
): Promise<WebHarness> {
  const staticDir = mkdtempSync(join(tmpdir(), "cardigan-web-"));
  const files = options.staticFiles ?? DEFAULT_FILES;
  for (const [path, content] of Object.entries(files)) {
    const file = join(staticDir, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  const dataDir = mkdtempSync(join(tmpdir(), "cardigan-web-data-"));
  const store =
    options.store ??
    Store.open(options.diskStore ? { dataDir } : { dbPath: ":memory:" });
  if (options.password !== undefined) {
    store.setWebPassword(options.password);
  }
  const server = await startWebServer({
    ...(options.feishuSettingsPath
      ? { feishuSettingsPath: options.feishuSettingsPath }
      : {}),
    ...(options.launchSettings
      ? { launchSettings: options.launchSettings }
      : {}),
    roleLaunchConfig:
      options.roleLaunchConfig ??
      (() => ({ profiles: { fixture: { harness: "codex" } }, providers: {} })),
    launchProfiles: () => ["fixture"],
    log: options.log ?? (() => undefined),
    store,
    dataDir,
    ...(options.allowMembers ? { allowMembers: true } : {}),
    ...(options.mergeGate ? { mergeGate: options.mergeGate } : {}),
    ...(options.projectNewLauncher
      ? { projectNewLauncher: options.projectNewLauncher }
      : {}),
    ...(options.clock ? { clock: options.clock } : {}),
    ...(options.workbenchReads && options.diskStore
      ? {
          workbenchReads: {
            dbPath: join(dataDir, "cardigan.db"),
            ...options.workbenchReads,
          },
        }
      : {}),
    ...(options.contextUsage ? { contextUsage: options.contextUsage } : {}),
    ...(options.processRole ? { processRole: options.processRole } : {}),
    ...(options.executionDiagnostics
      ? { executionDiagnostics: options.executionDiagnostics }
      : {}),
    ...(options.assignmentOps ? { assignmentOps: options.assignmentOps } : {}),
    config: resolveWebConfig(options.env, {
      port: 0,
      staticDir,
      ...options.overrides,
    }),
    ...(options.stream === undefined ? {} : { stream: options.stream }),
  });
  return {
    store,
    server,
    port: server.port,
    staticDir,
    dataDir,
    hostHeader: `127.0.0.1:${server.port}`,
    login: async (password: string) => {
      const res = await call(port(server), "/api/login", {
        method: "POST",
        body: JSON.stringify({ password }),
        headers: {
          "content-type": "application/json",
          origin: `http://127.0.0.1:${server.port}`,
        },
      });
      if (res.status !== 200) {
        throw new Error(`login failed with ${res.status}`);
      }
      return String(res.headers["set-cookie"]).split(";")[0] ?? "";
    },
    close: async () => {
      await server.close();
      if (options.store === undefined) store.close();
      rmSync(staticDir, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

const port = (server: RunningWebServer): number => server.port;

export interface TestResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly body: string;
  readonly bytes: Buffer;
  readonly json: unknown;
}

export interface CallOptions {
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
  /** Cookie header value, i.e. the session cookie to present. */
  readonly cookie?: string;
}

/** Plain HTTP call: `fetch` would not let a test set an arbitrary Host header. */
export function call(
  port: number,
  path: string,
  options: CallOptions = {},
): Promise<TestResponse> {
  const method = options.method ?? "GET";
  const headers: Record<string, string> = { ...options.headers };
  if (options.cookie !== undefined) {
    headers.cookie = options.cookie;
  }
  const body = options.body;
  if (body !== undefined) {
    headers["content-length"] = String(Buffer.byteLength(body));
  }
  return new Promise<TestResponse>((resolve, reject) => {
    const req = httpRequest(
      { host: "127.0.0.1", port, path, method, headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const bytes = Buffer.concat(chunks),
            text = bytes.toString("utf8");
          let json: unknown;
          try {
            json = JSON.parse(text);
          } catch {
            json = undefined;
          }
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: text,
            bytes,
            json,
          });
        });
      },
    );
    req.on("error", reject);
    req.end(body ?? undefined);
  });
}
