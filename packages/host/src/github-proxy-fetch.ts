import type { IncomingMessage } from "node:http";
import { Agent, request as httpsRequest } from "node:https";
import { Readable } from "node:stream";
import { parseGithubProxy } from "@cardigan/git-transport";

/** Statuses whose Response must not carry a body. */
const NULL_BODY = new Set([101, 103, 204, 205, 304]);
const REDIRECT = new Set([301, 302, 303, 307, 308]);

/**
 * C-1067: a `fetch` for GitHub API requests that tunnels every HTTPS request
 * through the host's GitHub proxy (HTTP CONNECT), without changing the
 * process-wide dispatcher: other traffic of the server stays as it is.
 *
 * Covers what the GitHub clients use: method, headers, string or byte body,
 * `signal`, and `redirect` (`error`/`manual`/`follow`). Only `https:` URLs.
 */
export function githubProxyFetch(
  proxy: string,
  options: { readonly ca?: string | Buffer } = {},
): typeof fetch {
  const agent = new Agent({
    keepAlive: true,
    proxyEnv: { HTTPS_PROXY: parseGithubProxy(proxy) },
    ...(options.ca ? { ca: options.ca } : {}),
  });
  const send = async (
    request: Request,
    redirects: number,
  ): Promise<Response> => {
    const url = new URL(request.url);
    if (url.protocol !== "https:")
      throw new TypeError("fetch failed: only https through the GitHub proxy");
    request.signal.throwIfAborted();
    const body =
      request.body === null
        ? undefined
        : Buffer.from(await request.arrayBuffer());
    const headers: Record<string, string> = {
      accept: "*/*",
      "user-agent": "node",
    };
    request.headers.forEach((value, key) => {
      headers[key] = value;
    });
    if (body !== undefined) headers["content-length"] = String(body.length);
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const outgoing = httpsRequest(url, {
        method: request.method,
        headers,
        agent,
        signal: request.signal,
      });
      outgoing.once("response", resolve);
      outgoing.once("error", (cause) =>
        reject(
          request.signal.aborted
            ? request.signal.reason
            : new TypeError("fetch failed", { cause }),
        ),
      );
      outgoing.end(body);
    });
    const status = response.statusCode ?? 0;
    const location = response.headers.location;
    if (REDIRECT.has(status) && location !== undefined) {
      if (request.redirect === "error") {
        response.resume();
        throw new TypeError("fetch failed: unexpected redirect");
      }
      if (request.redirect === "follow") {
        response.resume();
        if (redirects >= 20) throw new TypeError("fetch failed: redirect loop");
        const target = new URL(location, url);
        const get =
          status === 303 || ((status === 301 || status === 302) && body);
        // Like fetch: credentials never follow a redirect to another origin.
        const headers = new Headers(request.headers);
        if (target.origin !== url.origin)
          for (const name of ["authorization", "cookie", "proxy-authorization"])
            headers.delete(name);
        return send(
          new Request(target, {
            method: get ? "GET" : request.method,
            headers,
            redirect: "follow",
            signal: request.signal,
            ...(get || body === undefined ? {} : { body }),
          }),
          redirects + 1,
        );
      }
    }
    const responseHeaders = new Headers();
    for (let i = 0; i + 1 < response.rawHeaders.length; i += 2)
      responseHeaders.append(
        response.rawHeaders[i] as string,
        response.rawHeaders[i + 1] as string,
      );
    if (NULL_BODY.has(status) || request.method === "HEAD") {
      response.resume();
      return new Response(null, {
        status,
        statusText: response.statusMessage ?? "",
        headers: responseHeaders,
      });
    }
    return new Response(Readable.toWeb(response) as ReadableStream, {
      status,
      statusText: response.statusMessage ?? "",
      headers: responseHeaders,
    });
  };
  return (input, init) => send(new Request(input, init), 0);
}
