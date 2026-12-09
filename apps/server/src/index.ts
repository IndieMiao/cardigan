import { stdoutLogger } from "@cardigan/mcp-server";
import { Store } from "@cardigan/store";
import {
  DEFAULT_SHUTDOWN_GRACE_MS,
  resolveServerConfig,
  type ServerEnv,
} from "./config.js";
import { configDir, createHostWiring } from "./host.js";
import {
  installShutdownHandlers,
  SHUTDOWN_EXIT_MARGIN_MS,
  type ShutdownTimer,
  type SignalHost,
  systemShutdownTimer,
} from "./lifecycle.js";
import { listenerMcpUrl } from "./mcp-url.js";
import { type CardiganServer, startCardiganServer } from "./server.js";
import { resolveWebConfig } from "./web/config.js";
import { workbenchWarmReadyMsFromEnv } from "./web/read-pool.js";

export interface RunServerOptions {
  readonly role?: "web" | "background";
  readonly env?: ServerEnv;
  readonly log?: (line: string) => void;
}

export interface ShutdownOptions {
  readonly server: Pick<CardiganServer, "close">;
  readonly store: Pick<Store, "close">;
  readonly write: (line: string) => void;
  /** Request grace period; the process exits at most a margin later. */
  readonly graceMs: number;
  readonly signals?: SignalHost;
  readonly timer?: ShutdownTimer;
  /** Ends the process when the close is cut off; defaults to `process.exit`. */
  readonly exit?: (code: number) => void;
}

/**
 * Wait for SIGTERM/SIGINT, close the server and resolve with the exit code.
 *
 * The process lifetime is bounded, not just `server.close()`: in-flight
 * requests get `graceMs`, and `SHUTDOWN_EXIT_MARGIN_MS` later the process
 * exits no matter what is still alive — a phase loop stuck in its tick, or a
 * timer a cut-off request left behind after the listeners closed. The deadline
 * is never cancelled; its timer does not keep the process alive, so a clean
 * shutdown simply ends before it fires. When the close itself did not finish,
 * the store is left open — the loops may still be using it, SQLite recovers on
 * the next start, and the existing startup rules mark a cut-off merge check
 * interrupted and queue it again.
 */
export function awaitShutdown(options: ShutdownOptions): Promise<number> {
  const { server, store, write } = options;
  const timer = options.timer ?? systemShutdownTimer;
  const exit = options.exit ?? ((code: number) => process.exit(code));
  return new Promise<number>((resolve) => {
    installShutdownHandlers(options.signals ?? process, (signal) => {
      write(JSON.stringify({ shutting_down: signal }));
      let code: number | undefined;
      const finish = (value: number): void => {
        if (code !== undefined) return;
        code = value;
        resolve(value);
      };
      timer(options.graceMs + SHUTDOWN_EXIT_MARGIN_MS, () => {
        const closed = code !== undefined;
        write(
          JSON.stringify({
            shutdown_forced: signal,
            ...(closed ? { after_close: true } : {}),
          }),
        );
        finish(1);
        exit(code ?? 1);
      });
      let closing: Promise<void>;
      try {
        closing = server.close();
      } catch (error) {
        closing = Promise.reject(error);
      }
      closing.then(
        () => {
          if (code !== undefined) return;
          store.close();
          finish(0);
        },
        (error: unknown) => {
          if (code !== undefined) return;
          write(JSON.stringify({ shutdown_failed: String(error) }));
          store.close();
          finish(1);
        },
      );
    });
  });
}

/**
 * Start the server, print its address, and shut down cleanly on SIGTERM.
 *
 * Resolves with the exit code once a signal arrives, so the caller (bin) decides
 * when the process ends.
 */
export async function runServer(
  options: RunServerOptions = {},
): Promise<number> {
  const env = options.env ?? process.env;
  const write =
    options.log ?? ((line: string) => process.stdout.write(`${line}\n`));
  const config = resolveServerConfig(env);
  // Resolved before the store is opened: a non-loopback Workbench address is a
  // startup error, not a listener that comes up in the wrong place (§3.1).
  const webConfig = resolveWebConfig(env);
  const warmReadyMs = workbenchWarmReadyMsFromEnv(env);
  // Each role owns a connection to the same WAL database.
  const store = Store.open({ dataDir: config.dataDir });
  const ready = Promise.withResolvers<void>();
  let server: CardiganServer | undefined;
  let refresh: () => Promise<unknown>;
  try {
    const host = await createHostWiring({
      env,
      // Agents reach the MCP endpoint this server actually listens on, unless
      // the operator set CARDIGAN_MCP_URL explicitly (C-211).
      url: listenerMcpUrl(env, config, () => server?.url),
      store,
      dataDir: config.dataDir,
      ...(config.mcpSessionCheck ? { verifyMcpSession: true } : {}),
      ...(config.execution === undefined
        ? {}
        : { execution: config.execution }),
    });
    refresh = host.refreshLaunch;
    server = await startCardiganServer({
      role: options.role ?? "web",
      backgroundReady: ready.promise,
      onBackgroundOwner: host.publishWhileBackgroundOwner,
      config,
      env,
      store,
      log: stdoutLogger,
      // Workspace Git in agent-ssh mode runs as the agent account (§12.6);
      // the Git assembly is built by startCardiganServer from the same
      // resolved execution it uses for the rest of startup.
      captureAgent: (command, args, timeout) =>
        host.runtime.captureAgent(command, args, timeout),
      web: {
        config: webConfig,
        launchSettings: {
          dir: configDir(env),
          effective: host.selectableLaunchConfig,
          adopt: host.adoptLaunch,
        },
      },
      dispatcher: {
        runtime: host.runtime,
        get upstream() {
          return host.upstream;
        },
        upstreamOutage: {
          launch: () => host.upstream,
          probe: host.probeUpstream,
        },
        snapshot: host.snapshot,
        startRun: host.startRun,
        recoverLaunches: host.recoverLaunches,
        beforeWake: host.beforeWake,
        standing: host.standing,
        onError: (error) =>
          write(
            JSON.stringify({
              dispatch_error:
                error instanceof Error ? error.message : String(error),
            }),
          ),
      },
    });
  } catch (error) {
    store.close();
    throw error;
  }

  // A supervisor may send SIGTERM as soon as it reads ready. Install the
  // handlers before publishing it, even if stdout wakes the parent immediately.
  let polling: Promise<unknown> | undefined;
  const timer = setInterval(() => {
    polling ??= refresh()
      .catch(() => write("启动配置重载告警未能记录"))
      .finally(() => {
        polling = undefined;
      });
  }, config.launchReloadIntervalMs).unref();
  const running = server;
  const shutdown = awaitShutdown({
    server: {
      close: async () => {
        clearInterval(timer);
        await Promise.all([running.close(), polling]);
      },
    },
    store,
    write,
    graceMs: config.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS,
  });
  // C-944: report ready only once the read workers hold every project's read
  // state, so the first card list after a deployment is not a cold build. The
  // listeners already serve meanwhile (a read waits, it does not fail), and
  // the wait is bounded so a slow warm never fails the deployment.
  await readsWarmed(server.web, warmReadyMs, shutdown);
  write(
    JSON.stringify({
      ready: true,
      deployment_fence: 2,
      role: options.role ?? "web",
      url: server.url,
      ...(server.web === undefined ? {} : { web_url: server.web.url }),
    }),
  );

  ready.resolve();
  return shutdown;
}

/** Resolves on the first of: warm finished, `limitMs` passed, shutdown. */
export async function readsWarmed(
  web: Pick<NonNullable<CardiganServer["web"]>, "readsWarmed"> | undefined,
  limitMs: number,
  shutdown?: Promise<unknown>,
): Promise<void> {
  if (!web || limitMs <= 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      web.readsWarmed(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, limitMs);
      }),
      ...(shutdown ? [shutdown] : []),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export {
  resolveServerConfig,
  type ServerConfig,
  type ServerEnv,
} from "./config.js";
export { Dispatcher, type DispatcherOptions } from "./dispatch.js";
export {
  acknowledgeInbox,
  routeProjectEvents,
  routeStreamEvents,
  type StandingResolver,
} from "./dispatch-inbox.js";
export {
  type DispatchLoop,
  type DispatchLoopOptions,
  startDispatchLoop,
} from "./dispatch-loop.js";
export {
  type RuntimeEventSource,
  RuntimeMonitor,
  type RuntimeMonitorOptions,
} from "./dispatch-monitor.js";
export {
  configDir,
  createHostWiring,
  type HostEnv,
  type HostWiring,
  loadLaunchFiles,
} from "./host.js";
export {
  installShutdownHandlers,
  SHUTDOWN_EXIT_MARGIN_MS,
  SHUTDOWN_SIGNALS,
  type ShutdownTimer,
  systemShutdownTimer,
} from "./lifecycle.js";
export { type CardiganServer, startCardiganServer } from "./server.js";
export {
  allowedHosts,
  DEFAULT_WEB_PORT,
  resolveWebConfig,
  type WebConfig,
  type WebEnv,
} from "./web/config.js";
export {
  type RunningWebServer,
  startWebServer,
  type WebServerOptions,
} from "./web/server.js";
