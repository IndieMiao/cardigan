import type { ChromiumSearch } from "./chromium-search.js";

/**
 * C-1066: where `browser.webkit` looks: the Run account's Playwright cache,
 * newest revision first. A WebKit that prints a version is not proof: under
 * the worker's SSH login on macOS (no graphical session) it starts and never
 * answers, while the same files work from a desktop login. So each
 * installation is started the way Playwright starts it and must answer and
 * open a page, through the same worker SSH entry as every capability probe.
 */
export function webkitSearch(os: string): ChromiumSearch {
  const cache =
    os === "darwin" ? "Library/Caches/ms-playwright" : ".cache/ms-playwright";
  return {
    kind: "webkit",
    patterns: ["webkit-*/pw_run.sh"],
    scopes: [{ kind: "cache", value: cache, label: `$HOME/${cache}` }],
  };
}

/** Fixed text kept when an installation was found but did not pass the smoke. */
export const WEBKIT_UNUSABLE_REASON =
  "已找到 WebKit，但按 Agent 的启动方式启动后没有响应";

// Runs inside the account-scoped capability helper, before the browser search.
export const WEBKIT_SMOKE_SCRIPT = `
import fcntl, re, select

def revision(file):
    match = re.fullmatch(r'[a-z_]+-([0-9]{1,6})', os.path.basename(os.path.dirname(file)))
    return int(match[1]) if match else -1

def webkit_smoke(launcher, env, deadline):
    # Playwright's own launch: the inspector pipe on fds 3 (in) and 4 (out),
    # one NUL-terminated JSON message per command.
    rev = revision(launcher)
    if rev < 0: return None
    to_browser, from_browser = os.pipe(), os.pipe()
    def inspector_pipe():
        ends = [fcntl.fcntl(fd, fcntl.F_DUPFD, 5) for fd in (to_browser[0], from_browser[1])]
        os.dup2(ends[0], 3)
        os.dup2(ends[1], 4)
        for fd in ends: os.close(fd)
    try:
        p = subprocess.Popen([launcher, '--inspector-pipe', '--headless', '--no-startup-window'],
                             stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                             env=env, cwd=env['HOME'], start_new_session=True, close_fds=False,
                             preexec_fn=inspector_pipe)
    except (OSError, subprocess.SubprocessError):
        for fd in (*to_browser, *from_browser): os.close(fd)
        return None
    os.close(to_browser[0])
    os.close(from_browser[1])
    pending = bytearray()
    def send(id, method, params):
        message = dict(id=id, method=method, **(dict(params=params) if params else {}))
        os.write(to_browser[1], json.dumps(message).encode() + b'\\0')
    def call(id, method, **params):
        send(id, method, params)
        while True:
            end = pending.find(b'\\0')
            if end >= 0:
                message = json.loads(bytes(pending[:end]))
                del pending[:end + 1]
                if isinstance(message, dict) and message.get('id') == id:
                    result = message.get('result')
                    if not isinstance(result, dict): raise ValueError()
                    return result
                continue
            remaining = deadline - time.monotonic()
            if remaining <= 0 or not select.select([from_browser[0]], [], [], remaining)[0]:
                raise TimeoutError()
            chunk = os.read(from_browser[0], 65536)
            if not chunk: raise EOFError()
            pending.extend(chunk)
            if len(pending) > 1048576: raise ValueError()
    try:
        call(1, 'Playwright.enable')
        context = call(2, 'Playwright.createContext').get('browserContextId')
        if not isinstance(context, str): return None
        if not isinstance(call(3, 'Playwright.createPage', browserContextId=context).get('pageProxyId'), str):
            return None
        try:
            send(4, 'Playwright.close', {})
            p.wait(timeout=max(0.001, min(1, deadline - time.monotonic())))
        except (OSError, subprocess.TimeoutExpired):
            pass
        return str(rev)
    except (OSError, EOFError, TimeoutError, ValueError):
        return None
    finally:
        # macOS answers EPERM for a group left with only its exited leader.
        try: os.killpg(p.pid, signal.SIGKILL)
        except OSError: pass
        os.close(to_browser[1])
        os.close(from_browser[0])
        p.wait()
`;
