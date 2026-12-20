/** Only these host-defined labels, never candidate paths or stdout, enter health snapshots. */
export interface ChromiumSearch {
  /** `webkit` (C-1066): each candidate must pass a launch smoke, not only print a version. */
  readonly kind: "chromium" | "webkit";
  readonly patterns: readonly string[];
  readonly scopes: readonly {
    /** `app`: a macOS bundle whose version is read from its Info.plist, never started. */
    kind: "registry" | "path" | "app" | "cache";
    value: string;
    label: string;
  }[];
}
export type CapabilityCommand = readonly string[] | ChromiumSearch;
export const VERSION_PATTERN = String.raw`(?:^|[^a-zA-Z0-9_.])v?([0-9]{1,6}(?:\.[0-9]{1,6}){1,3})(?![0-9])`;

/** The system Google Chrome on macOS, the last place the browser search looks. */
export const MACOS_SYSTEM_CHROME = "/Applications/Google Chrome.app";

/**
 * Where `browser.chromium` looks, in order. Linux keeps the C-519 order:
 * launch.yaml's `browser.browsers_path`, PATH, the account's Playwright cache.
 *
 * C-933: on macOS the system Google Chrome copies its whole app (about
 * 1.5 GB) into the account's temporary folders on every start and leaves the
 * copy when it is killed. Playwright's own browsers (Chromium, Chrome for
 * Testing, chrome-headless-shell) therefore come first there: the configured
 * registry, then the account's cache, then PATH, and the system Chrome only
 * last. Its version is read from its Info.plist; the probe never starts it.
 */
export function chromiumSearch(os: string, root?: string): ChromiumSearch {
  const mac = os === "darwin";
  const cache = mac ? "Library/Caches/ms-playwright" : ".cache/ms-playwright";
  const registry = root
    ? [
        {
          kind: "registry" as const,
          value: root,
          label: "launch.yaml:browser.browsers_path",
        },
      ]
    : [];
  const path = ["chromium", "chromium-browser", "google-chrome"].map(
    (value) => ({ kind: "path" as const, value, label: `PATH:${value}` }),
  );
  const cached = {
    kind: "cache" as const,
    value: cache,
    label: `$HOME/${cache}`,
  };
  return {
    kind: "chromium",
    patterns: mac
      ? [
          "chromium-*/chrome-mac*/Chromium.app/Contents/MacOS/Chromium",
          "chromium-*/chrome-mac*/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
          "chromium_headless_shell-*/chrome-headless-shell-mac*/chrome-headless-shell",
          "chromium_headless_shell-*/chrome-mac*/headless_shell",
        ]
      : [
          "chromium-*/chrome-linux*/chrome",
          "chromium_headless_shell-*/chrome-headless-shell-linux*/chrome-headless-shell",
          "chromium_headless_shell-*/chrome-linux*/headless_shell",
        ],
    scopes: mac
      ? [
          ...registry,
          cached,
          ...path,
          {
            kind: "app",
            value: MACOS_SYSTEM_CHROME,
            // Same label as before C-933: it names the system Chrome.
            label: `${MACOS_SYSTEM_CHROME}/Contents/MacOS/Google Chrome`,
          },
        ]
      : [...registry, ...path, cached],
  };
}

// Runs inside the existing account-scoped Python helper alongside run_command().
export const CHROMIUM_SEARCH_SCRIPT = `
import glob, plistlib, re, shutil

def app_version(bundle):
    # C-933: never start the app; its Info.plist names the executable and version.
    try:
        with open(os.path.join(bundle, 'Contents', 'Info.plist'), 'rb') as f:
            info = plistlib.loads(f.read(1048576))
    except Exception:
        return None
    if not isinstance(info, dict): return None
    exe, version = info.get('CFBundleExecutable'), info.get('CFBundleShortVersionString')
    if not isinstance(exe, str) or not exe or '/' in exe or exe in ('.', '..') or not isinstance(version, str):
        return None
    file = os.path.join(bundle, 'Contents', 'MacOS', exe)
    return version if os.path.isfile(file) and os.access(file, os.X_OK) else None

def candidates(scope, patterns, env, newest_first):
    kind, value = scope['kind'], scope['value']
    if kind == 'path':
        yield shutil.which(value, path=env['PATH'])
    else:
        root = os.path.join(env['HOME'], value) if kind == 'cache' else value
        for pattern in patterns:
            found = glob.iglob(os.path.join(glob.escape(root), pattern))
            yield from sorted(found, key=revision, reverse=True) if newest_first else found

def search_browser(plan, env, deadline):
    scopes, webkit = plan['scopes'], plan['kind'] == 'webkit'
    attempted, incomplete, unusable = 0, False, False
    budget = (deadline - time.monotonic()) / len(scopes)
    for scope in scopes:
        now = time.monotonic()
        if now >= deadline: break
        # Slow candidates in a registry cannot consume the time reserved for PATH/cache.
        scope_end = now + (deadline - now) / (len(scopes) - attempted)
        attempted += 1
        if scope['kind'] == 'app':
            match = re.search(r'${VERSION_PATTERN}', app_version(scope['value']) or '')
            if match: return dict(ok=True, output=match[1])
            continue
        for file in candidates(scope, plan['patterns'], env, webkit):
            now = time.monotonic()
            if now >= scope_end:
                incomplete = True
                break
            if not file or not os.path.isfile(file) or not os.access(file, os.X_OK): continue
            if webkit:
                rev = revision(file)
                if rev < 0: continue
                # A WebKit that hangs does so for the whole account: the newest one
                # gets the scope, less a margin to stop it before the helper's alarm.
                if scope_end - now <= 0.5:
                    incomplete = True
                    break
                version = webkit_smoke(file, rev, env, scope_end - 0.5)
                if version: return dict(ok=True, output=version)
                unusable = True
                continue
            # Keep a share for the next installation in this same scope as well.
            candidate_end = now + min(budget, (scope_end - now) / 2)
            try:
                banner = run_command([file, '--version'], env, candidate_end)
            except (OSError, TimeoutError, ValueError):
                incomplete = True
                continue
            match = re.search(r'${VERSION_PATTERN}', banner or '')
            if match: return dict(ok=True, output=match[1])
    result = dict(ok=False, output='', attempted=attempted, incomplete=incomplete or attempted != len(scopes))
    if unusable: result['unusable'] = True
    return result
`;
