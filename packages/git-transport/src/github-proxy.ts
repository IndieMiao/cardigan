import { fileURLToPath } from "node:url";

/**
 * C-1067: the host's proxy for GitHub traffic, configured once for every
 * project (merge-gate.yaml `github.proxy`). Only a plain HTTP CONNECT proxy
 * with an explicit port: no credentials (they would land in argv), no path,
 * query or fragment. Returns the normalized `http://host:port`.
 */
export function parseGithubProxy(value: unknown): string {
  const match =
    typeof value === "string"
      ? /^http:\/\/([A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?):([0-9]{1,5})\/?$/u.exec(
          value,
        )
      : null;
  const port = Number(match?.[2]);
  if (!match || !(port >= 1 && port <= 65535))
    throw new Error(
      "github.proxy 必须是 http://<主机>:<端口>，不带账号密码、路径或查询参数",
    );
  return `http://${(match[1] as string).toLowerCase()}:${port}`;
}

export function githubProxyEndpoint(proxy: string): {
  readonly host: string;
  readonly port: number;
} {
  const [host = "", port = ""] = parseGithubProxy(proxy)
    .slice("http://".length)
    .split(":");
  return { host, port: Number(port) };
}

/** GitHub's SSH endpoints; the merge push of any other remote stays direct. */
const GITHUB_SSH_HOSTS = new Set(["github.com", "ssh.github.com"]);

/** The host of an `ssh://` or scp-style remote, lower-cased; undefined otherwise. */
export function sshRemoteHost(remote: string): string | undefined {
  if (remote.startsWith("ssh://")) {
    try {
      return new URL(remote).hostname.toLowerCase() || undefined;
    } catch {
      return undefined;
    }
  }
  const scp = /^(?:[a-zA-Z0-9._-]+@)?([a-zA-Z0-9][a-zA-Z0-9.-]*):[^/:]/u.exec(
    remote,
  );
  return scp?.[1]?.toLowerCase();
}

export const isGithubSshRemote = (remote: string): boolean => {
  const host = sshRemoteHost(remote);
  return host !== undefined && GITHUB_SSH_HOSTS.has(host);
};

/** The bundled ssh ProxyCommand helper; `src/` ships with every release. */
export const SSH_PROXY_HELPER = fileURLToPath(
  new URL("../src/ssh-http-connect.mjs", import.meta.url),
);

const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

/**
 * An ssh `ProxyCommand` that tunnels through the HTTP proxy with the running
 * Node binary, so the host needs no nc/corkscrew. ssh expands `%h`/`%p`; any
 * literal `%` in the paths is escaped.
 */
export function sshProxyCommand(
  proxy: string,
  options: { readonly node?: string; readonly helper?: string } = {},
): string {
  const { host, port } = githubProxyEndpoint(proxy);
  return [
    options.node ?? process.execPath,
    options.helper ?? SSH_PROXY_HELPER,
    host,
    String(port),
  ]
    .map((part) => shellQuote(part).replaceAll("%", "%%"))
    .concat("%h", "%p")
    .join(" ");
}
