import { execFile } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, test } from "vitest";
import {
  type DeviceInitPlan,
  deviceInitPlan,
  deviceInitScript,
  workerPublicKey,
} from "./device-init.js";

const exec = promisify(execFile);
const blob = Buffer.concat([
  Buffer.from("\0\0\0\x0bssh-ed25519\0\0\0\x20", "latin1"),
  Buffer.alloc(32, 7),
]).toString("base64");
const KEY = `restrict ssh-ed25519 ${blob}`;
const plan = (over: Partial<DeviceInitPlan> = {}): DeviceInitPlan => ({
  version: 1,
  os: "linux",
  project: "demo",
  account: "cg_demo",
  uid: 2000,
  gid: 2000,
  home: "/home/cg_demo",
  work: "/srv/cardigan-workers/demo",
  public_key: KEY,
  ...over,
});
const config = (over: {
  os?: string;
  home?: string;
  root?: string;
  user?: string;
  uid?: number;
}) =>
  ({
    uid: over.uid ?? 2000,
    home: over.home ?? "/home/cg_demo",
    worker: {
      os: over.os ?? "linux",
      project_id: "demo",
      execution: {
        user: over.user ?? "cg_demo",
        gid: 2000,
        agentRoot: over.root ?? "/srv/cardigan-workers/demo",
      },
    },
  }) as unknown as Parameters<typeof deviceInitPlan>[0];

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "device-init-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

test("the host public key becomes one restricted Ed25519 line; anything else is refused", () => {
  writeFileSync(
    join(dir, "worker-key.pub"),
    `ssh-ed25519 ${blob} operator@private-host\n`,
  );
  expect(workerPublicKey(dir)).toBe(KEY);
  const refused = (content: string | null) => {
    rmSync(join(dir, "worker-key.pub"), { force: true });
    if (content !== null) writeFileSync(join(dir, "worker-key.pub"), content);
    expect(() => workerPublicKey(dir)).toThrow("worker_public_key_invalid");
  };
  refused(null);
  refused(`ssh-rsa ${blob}\n`);
  refused(`restrict ssh-ed25519 ${blob}\n`);
  refused(`ssh-ed25519 ${blob}\nssh-ed25519 ${blob}\n`);
  refused(`ssh-ed25519 ${Buffer.alloc(51, 1).toString("base64")}\n`);
  writeFileSync(join(dir, "real.pub"), `ssh-ed25519 ${blob}\n`);
  rmSync(join(dir, "worker-key.pub"));
  symlinkSync(join(dir, "real.pub"), join(dir, "worker-key.pub"));
  expect(() => workerPublicKey(dir)).toThrow("worker_public_key_invalid");
});

test("plans exist only for the fixed account, HOME and work-root layout", () => {
  expect(deviceInitPlan(config({}), KEY)).toEqual(plan());
  expect(
    deviceInitPlan(config({ root: "/home/cardigan-workers/demo" }), KEY).work,
  ).toBe("/home/cardigan-workers/demo");
  expect(
    deviceInitPlan(
      config({
        os: "darwin",
        home: "/Users/cg_demo",
        root: "/Users/cardigan-workers/demo",
      }),
      KEY,
    ),
  ).toEqual(
    plan({
      os: "darwin",
      home: "/Users/cg_demo",
      work: "/Users/cardigan-workers/demo",
    }),
  );
  for (const bad of [
    config({ home: "/root" }),
    config({ home: "/home/other" }),
    config({ root: "/etc/cardigan-workers/demo" }),
    config({ root: "/srv/cardigan-workers/other" }),
    config({ os: "darwin" }),
    config({ user: "root" }),
    config({ uid: 0 }),
  ])
    expect(() => deviceInitPlan(bad, KEY)).toThrow("device_init_unsupported");
  expect(() => deviceInitPlan(config({}), `${KEY} x`)).toThrow(
    "device_init_unsupported",
  );
});

const HARNESS = `import contextlib, importlib.util, io, json, os, sys
path, root, scenario = sys.argv[1], sys.argv[2], json.loads(sys.argv[3])
spec = importlib.util.spec_from_file_location('device_init', path)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
if 'plan' in scenario:
    mod.PLAN = scenario['plan']
mod.PREFIX = root
if 'free' in scenario:
    # Free bytes per path as the script asks for them; others have plenty.
    mod.free_bytes = lambda path: scenario['free'].get(path[len(root):] or '/', 1 << 50)
else:
    mod.MIN_FREE = mod.CONFIG_FREE = 1
taken, log, owners = scenario.get('taken', {}), [], {}
for seeded, value in scenario.get('seed', {}).items():
    owners[os.lstat(root + seeded).st_ino] = value
mod.is_root = lambda: True
mod.current_os = lambda: scenario.get('os', 'linux')
def chown(fd, uid, gid):
    owners[os.fstat(fd).st_ino] = [uid, gid]
mod.chown = chown
# C-1059: owners as recorded (real files default to the test user, never root).
mod.owner = lambda fd: tuple(owners.get(os.fstat(fd).st_ino, [os.getuid() or 4242, os.getgid() or 4242]))
ticks = [0]
drift = scenario.get('drift')
def sleep(seconds):
    ticks[0] += seconds
    if drift and ticks[0] >= drift['at'] and not drift.get('done'):
        drift['done'] = True
        for path in drift['paths']:
            owners[os.lstat(root + path).st_ino] = drift['owner']
mod.sleep = sleep
mod.now = lambda: ticks[0]
mod.sibling_uid = lambda name: scenario.get('sibling_uids', {}).get(name)
acl = {os.lstat(root + p).st_ino for p in scenario.get('acl', [])}
mod.acl_safe = lambda fd: os.fstat(fd).st_ino not in acl
mod.entry_owner = lambda d, name: tuple(owners.get(os.stat(name, dir_fd=d, follow_symlinks=False).st_ino, [4242, 4242]))
mod.group_gid = lambda name: scenario.get('group_gid', 2000)
mod.group_list = lambda name, gid: scenario.get('groups', [gid])
def slice_limits(uid):
    log.append(['slice_limits', uid])
    return scenario.get('limits', {}).get(str(uid))
mod.slice_limits = slice_limits
def slice_tasks(uid):
    log.append(['slice_tasks', uid])
    return scenario.get('tasks', {}).get(str(uid))
mod.slice_tasks = slice_tasks
def run(argv):
    log.append(['run'] + [a[len(root):] if a.startswith(root) else a for a in argv])
    if scenario.get('fail') == os.path.basename(argv[0]):
        raise mod.Failed('%s 退出码 1' % os.path.basename(argv[0]))
    return ''
mod.run = run
mod.tool = lambda name: '/usr/sbin/' + name
mod.user_taken = lambda name=None, uid=None: name in taken.get('names', []) or uid in taken.get('ids', [])
mod.group_taken = lambda name=None, gid=None: name in taken.get('groups', []) or gid in taken.get('ids', [])
mod.directory_records = lambda kind, attribute: taken.get('records', [])
mod.account_record = lambda name: tuple(scenario['record'])
mod.mount_of = lambda system, path: scenario.get('mount', '/')
listing = list(scenario.get('listing', ['denied']))
def sudo_listing(account):
    log.append(['sudo_listing', account])
    # The last answer repeats once the scripted ones are used up.
    return listing.pop(0) if len(listing) > 1 else listing[0]
mod.sudo_listing = sudo_listing
def install_layout(system, project, files):
    log.append(['install_layout', system, project, sorted(files)])
    if scenario.get('fail') == 'installer':
        raise mod.Failed('安装器退出码 1')
    if scenario.get('layout'):
        # What the installer's --apply creates: libexec and worker-primitives.py.
        gid, libexec = mod.PLAN['gid'], root + mod.PLAN['work'] + '/libexec'
        if not os.path.exists(libexec):
            os.mkdir(libexec, 0o750)
            owners[os.lstat(libexec).st_ino] = [0, gid]
        primitives = libexec + '/worker-primitives.py'
        if not os.path.exists(primitives):
            with open(primitives, 'wb') as out:
                out.write(files['worker-primitives.py'])
            os.chmod(primitives, 0o750)
            owners[os.lstat(primitives).st_ino] = [0, gid]
mod.install_layout = install_layout
out, err = io.StringIO(), io.StringIO()
with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
    code = mod.main(scenario.get('argv', []))
tree = {}
for base, dirs, files in os.walk(root):
    for name in dirs + files:
        full = os.path.join(base, name)
        info = os.lstat(full)
        link = os.path.islink(full)
        tree[full[len(root):]] = {
            'mode': oct(info.st_mode & 0o7777),
            'owner': owners.get(info.st_ino),
            'text': open(full).read() if os.path.isfile(full) and not link else None,
            **({'link': os.readlink(full)} if link else {}),
        }
print(json.dumps({'code': code, 'log': log, 'tree': tree, 'out': out.getvalue(), 'err': err.getvalue()}))`;

interface Outcome {
  code: number;
  log: unknown[][];
  tree: Record<
    string,
    {
      mode: string;
      owner: [number, number] | null;
      text: string | null;
      link?: string;
    }
  >;
  out: string;
  err: string;
}
async function scenario(
  script: string,
  s: Record<string, unknown> = {},
  root = mkdtempSync(join(dir, "fs-")),
): Promise<Outcome> {
  const file = join(dir, "device-init.py");
  writeFileSync(file, script);
  const darwin = s.os === "darwin";
  for (const d of darwin
    ? ["Users", "Library", "private/etc/sudoers.d"]
    : ["home", "srv", "etc/sudoers.d"])
    mkdirSync(join(root, d), { recursive: true });
  const { stdout } = await exec(
    "python3",
    [
      "-IB",
      "-c",
      HARNESS,
      file,
      root,
      JSON.stringify({
        record: darwin
          ? [2000, 2000, "/Users/cg_demo"]
          : [2000, 2000, "/home/cg_demo"],
        ...s,
      }),
    ],
    { timeout: 20_000 },
  );
  return JSON.parse(stdout) as Outcome;
}
const before = (o: Outcome) =>
  Object.keys(o.tree).filter(
    (p) =>
      !/^\/(home|srv|etc|etc\/sudoers\.d|Users|Library|private|private\/etc|private\/etc\/sudoers\.d)$/u.test(
        p,
      ),
  );

test("the generated script carries only the plan and the release installer, and lists its fixed actions", async () => {
  const script = deviceInitScript(plan());
  expect(script).not.toContain("# @plan");
  expect(script).not.toContain("# @files");
  const embedded =
    /^FILES = json\.loads\(base64\.b64decode\("([A-Za-z0-9+/=]+)"\)/mu.exec(
      script,
    )?.[1];
  const files = JSON.parse(
    Buffer.from(embedded ?? "", "base64").toString(),
  ) as Record<string, string>;
  for (const name of [
    "install-macos-worker.py",
    "install-linux-worker.py",
    "worker-primitives.py",
  ])
    expect(Buffer.from(files[name] ?? "", "base64")).toEqual(
      readFileSync(new URL(`../../../deploy/${name}`, import.meta.url)),
    );
  expect(Object.keys(files)).toHaveLength(3);
  const listed = await scenario(script, { argv: ["--list"] });
  expect(listed.code).toBe(0);
  expect(listed.out.trim().split("\n")).toHaveLength(8);
  expect(listed.out).toContain("cg_demo（UID 2000）");
  expect(listed.out).toContain("listpw=never");
  expect(listed.out).toContain("不修改 /etc/sudoers");
  expect(before(listed)).toEqual([]);
});

test("a Linux run creates exactly the listed account, directories, key, markers and binding", async () => {
  const o = await scenario(deviceInitScript(plan()));
  expect(o.code, o.err).toBe(0);
  expect(o.log).toEqual([
    ["run", "/usr/sbin/groupadd", "--gid", "2000", "cg_demo"],
    [
      "run",
      "/usr/sbin/useradd",
      "--uid",
      "2000",
      "--gid",
      "2000",
      "--home-dir",
      "/home/cg_demo",
      "--no-create-home",
      "--shell",
      "/bin/sh",
      "cg_demo",
    ],
    [
      "install_layout",
      "linux",
      "demo",
      [
        "install-linux-worker.py",
        "install-macos-worker.py",
        "worker-primitives.py",
      ],
    ],
    ["sudo_listing", "cg_demo"],
  ]);
  const entry = (mode: string, owner: [number, number]) =>
    expect.objectContaining({ mode, owner });
  expect(o.tree).toEqual({
    "/home": expect.anything(),
    "/srv": expect.anything(),
    "/etc": expect.anything(),
    "/etc/sudoers.d": expect.anything(),
    "/home/cg_demo": entry("0o750", [0, 2000]),
    "/home/cg_demo/.ssh": entry("0o750", [0, 2000]),
    "/home/cg_demo/.ssh/authorized_keys": {
      mode: "0o640",
      owner: [0, 2000],
      text: `${KEY}\n`,
    },
    "/home/cg_demo/.local": entry("0o750", [0, 2000]),
    "/home/cg_demo/.local/bin": entry("0o750", [0, 2000]),
    "/home/cg_demo/.local/state": entry("0o700", [2000, 2000]),
    "/home/cg_demo/.local/share": entry("0o700", [2000, 2000]),
    "/home/cg_demo/.config": entry("0o700", [2000, 2000]),
    "/home/cg_demo/.cache": entry("0o700", [2000, 2000]),
    "/home/cg_demo/.cardigan-project": {
      mode: "0o644",
      owner: [0, 0],
      text: '{"project": "demo", "uid": 2000}',
    },
    "/srv/cardigan-workers": entry("0o755", [0, 0]),
    "/srv/cardigan-workers/demo": entry("0o750", [0, 2000]),
    "/srv/cardigan-workers/demo/.cardigan-worker": entry("0o600", [0, 0]),
    "/etc/cardigan": entry("0o700", [0, 0]),
    "/etc/cardigan/worker-demo.json": entry("0o600", [0, 0]),
  });
  expect(
    JSON.parse(
      o.tree["/srv/cardigan-workers/demo/.cardigan-worker"]?.text ?? "",
    ),
  ).toEqual({ project: "demo", uid: 2000, home: "/home/cg_demo" });
  expect(
    JSON.parse(o.tree["/etc/cardigan/worker-demo.json"]?.text ?? ""),
  ).toEqual({
    account: "cg_demo",
    uid: 2000,
    project: "demo",
    root: "/srv/cardigan-workers/demo",
    mount: "/",
    volume: expect.stringMatching(/^\d+$/u),
    minimum_free_bytes: { root: 1, work: 1 },
    timeout_ms: 15000,
  });
  expect(o.out).toContain("初始化完成");
});

test("the sudo listing default is added only when the account is asked for a password", async () => {
  const o = await scenario(deviceInitScript(plan()), {
    listing: ["password", "denied"],
  });
  expect(o.code, o.err).toBe(0);
  expect(o.log.slice(-3)).toEqual([
    ["sudo_listing", "cg_demo"],
    [
      "run",
      "/usr/sbin/visudo",
      "-cf",
      "/etc/sudoers.d/cardigan-worker-cg_demo.new",
    ],
    ["sudo_listing", "cg_demo"],
  ]);
  expect(o.tree["/etc/sudoers.d/cardigan-worker-cg_demo"]).toEqual({
    mode: "0o440",
    owner: [0, 0],
    text: "Defaults:cg_demo listpw=never\n",
  });
  expect(o.tree["/etc/sudoers.d/cardigan-worker-cg_demo.new"]).toBeUndefined();

  // Anything but a clear refusal afterwards fails; nothing is undone silently.
  const still = await scenario(deviceInitScript(plan()), {
    listing: ["password", "other"],
  });
  expect(still.code).toBe(1);
  expect(still.err).toContain("没有得到明确拒绝");
  expect(still.err).toContain(
    "sudo rm -r -- /etc/sudoers.d/cardigan-worker-cg_demo",
  );
  const granted = await scenario(deviceInitScript(plan()), {
    listing: ["other"],
  });
  expect(granted.code).toBe(1);
  expect(
    granted.tree["/etc/sudoers.d/cardigan-worker-cg_demo"],
  ).toBeUndefined();
});

test.each([
  [{ taken: { names: ["cg_demo"] } }, "账号 cg_demo 已存在"],
  [{ taken: { ids: [2000] } }, "UID 2000 已被占用"],
  [{ taken: { groups: ["cg_demo"] } }, "组 cg_demo 已存在"],
  [{ dirs: ["/home/cg_demo"] }, "/home/cg_demo 已存在"],
  [
    { dirs: ["/srv/cardigan-workers/demo"] },
    "/srv/cardigan-workers/demo 已存在",
  ],
  [{ dirs: ["/srv/cardigan-workers"] }, "不是 root 持有的 0755 目录"],
  [
    { dirs: ["/etc/cardigan"] },
    "/etc/cardigan 已存在但不是 root 持有的 0700 目录",
  ],
  [
    { files: ["/etc/sudoers.d/cardigan-worker-cg_demo"] },
    "cardigan-worker-cg_demo 已存在",
  ],
])("a conflict (%j) stops before any change", async (s, message) => {
  const {
    dirs = [],
    files = [],
    ...rest
  } = s as {
    dirs?: string[];
    files?: string[];
  };
  const root = mkdtempSync(join(dir, "fs-"));
  for (const d of dirs) mkdirSync(join(root, d), { recursive: true });
  for (const f of files) {
    mkdirSync(join(root, f, ".."), { recursive: true });
    writeFileSync(join(root, f), "{}");
  }
  const o = await scenario(deviceInitScript(plan()), rest, root);
  expect(o.code).toBe(3);
  expect(o.err).toContain(message);
  expect(o.err).toContain("未做任何改动");
  expect(o.log).toEqual([]);
  expect(Object.values(o.tree).filter((e) => e.owner !== null)).toEqual([]);
});

test("a failure after changes reports what exists and how to remove it, without undoing", async () => {
  const o = await scenario(deviceInitScript(plan()), { fail: "installer" });
  expect(o.code).toBe(1);
  expect(o.err).toContain("初始化失败：安装器退出码 1");
  const hints = o.err.split("\n").filter((l) => l.startsWith("  sudo"));
  expect(hints).toEqual([
    "  sudo rm -r -- /etc/cardigan",
    "  sudo rm -r -- /srv/cardigan-workers",
    "  sudo rm -r -- /home/cg_demo",
    "  sudo userdel cg_demo",
    "  sudo groupdel cg_demo",
  ]);
  expect(o.tree["/home/cg_demo/.ssh/authorized_keys"]).toBeDefined();
});

test("macOS uses dscl and the macOS paths; a read-only-root Linux plan uses /home", async () => {
  const mac = await scenario(
    deviceInitScript(
      plan({
        os: "darwin",
        home: "/Users/cg_demo",
        work: "/Users/cardigan-workers/demo",
      }),
    ),
    { os: "darwin" },
  );
  expect(mac.code, mac.err).toBe(0);
  expect(mac.log.filter((l) => l[0] === "run")).toEqual([
    ["run", "/usr/bin/dscl", ".", "-create", "/Groups/cg_demo"],
    [
      "run",
      "/usr/bin/dscl",
      ".",
      "-create",
      "/Groups/cg_demo",
      "PrimaryGroupID",
      "2000",
    ],
    ["run", "/usr/bin/dscl", ".", "-create", "/Users/cg_demo"],
    [
      "run",
      "/usr/bin/dscl",
      ".",
      "-create",
      "/Users/cg_demo",
      "UniqueID",
      "2000",
    ],
    [
      "run",
      "/usr/bin/dscl",
      ".",
      "-create",
      "/Users/cg_demo",
      "PrimaryGroupID",
      "2000",
    ],
    [
      "run",
      "/usr/bin/dscl",
      ".",
      "-create",
      "/Users/cg_demo",
      "NFSHomeDirectory",
      "/Users/cg_demo",
    ],
    [
      "run",
      "/usr/bin/dscl",
      ".",
      "-create",
      "/Users/cg_demo",
      "UserShell",
      "/bin/sh",
    ],
  ]);
  expect(mac.tree["/Library/Cardigan/worker-demo.json"]).toBeDefined();
  expect(mac.tree["/Users/cardigan-workers/demo"]).toBeDefined();
  const record = await scenario(
    deviceInitScript(
      plan({
        os: "darwin",
        home: "/Users/cg_demo",
        work: "/Users/cardigan-workers/demo",
      }),
    ),
    { os: "darwin", taken: { records: [["cg_other", "2000"]] } },
  );
  expect(record.code).toBe(3);

  const deck = await scenario(
    deviceInitScript(plan({ work: "/home/cardigan-workers/demo" })),
  );
  expect(deck.code, deck.err).toBe(0);
  expect(deck.tree["/home/cardigan-workers"]).toMatchObject({
    mode: "0o755",
    owner: [0, 0],
  });
  expect(deck.tree["/srv/cardigan-workers"]).toBeUndefined();
});

test("C-839: free space is required where it writes: 1 GiB for the work root and HOME, little for /etc; a read-only / is not checked", async () => {
  const MiB = 1024 ** 2;
  const GiB = 1024 ** 3;
  // Steam Deck as measured: / is the read-only image, /etc an overlay.
  const steamos = { "/": 867 * MiB, "/etc": 120 * MiB, "/home": 833 * GiB };
  const script = deviceInitScript(
    plan({ work: "/home/cardigan-workers/demo" }),
  );
  const deck = await scenario(script, { mount: "/home", free: steamos });
  expect(deck.code, deck.err).toBe(0);
  expect(
    JSON.parse(deck.tree["/etc/cardigan/worker-demo.json"]?.text ?? ""),
  ).toMatchObject({
    mount: "/home",
    minimum_free_bytes: { root: 16 * MiB, work: GiB },
  });

  const full = await scenario(script, {
    mount: "/home",
    free: { ...steamos, "/home": 900 * MiB },
  });
  expect(full.code).toBe(3);
  expect(full.err).toContain("/home 可用空间不足 1 GiB");
  expect(full.err).not.toContain("/etc");
  expect(before(full)).toEqual([]);

  const etc = await scenario(script, {
    mount: "/home",
    free: { ...steamos, "/etc": 8 * MiB, "/etc/sudoers.d": 8 * MiB },
  });
  expect(etc.code).toBe(3);
  expect(etc.err).toContain("/etc 可用空间不足 16 MiB");
  expect(etc.err).toContain("/etc/sudoers.d 可用空间不足 16 MiB");
  expect(etc.err).not.toContain("/home");
  expect(before(etc)).toEqual([]);

  // A work root on its own volume is checked there, HOME on its own.
  const srv = await scenario(deviceInitScript(plan()), {
    mount: "/srv",
    free: { "/": 2 * GiB, "/srv": 100 * MiB, "/home": 100 * MiB },
  });
  expect(srv.code).toBe(3);
  expect(srv.err).toContain("/srv 可用空间不足 1 GiB");
  expect(srv.err).toContain("/home 可用空间不足 1 GiB");
  expect(srv.err).not.toContain("  - / ");
});

test("an altered plan cannot widen the scope", async () => {
  for (const bad of [
    { ...plan(), home: "/root" },
    { ...plan(), work: "/etc/demo" },
    { ...plan(), account: "root" },
    { ...plan(), uid: 0 },
    { ...plan(), public_key: `${KEY} extra` },
    { ...plan(), public_key: `command="sh" ${KEY.slice(9)}` },
    { ...plan(), extra: 1 },
    { ...plan(), os: "windows" },
  ]) {
    const o = await scenario(deviceInitScript(plan()), { plan: bad });
    expect(o.code, JSON.stringify(bad)).toBe(2);
    expect(o.err).toContain("初始化脚本内容无效");
    expect(o.log).toEqual([]);
  }
  const mismatch = await scenario(deviceInitScript(plan()), { os: "darwin" });
  expect(mismatch.code).toBe(2);
});

test("run for real without root it refuses, and a script file deletes itself", async () => {
  const file = join(dir, "init.py");
  writeFileSync(file, deviceInitScript(plan()));
  const listed = await exec("python3", ["-IB", file, "--list"]);
  expect(listed.stdout).toContain("cg_demo");
  expect(existsSync(file)).toBe(true);
  const refused = await exec("python3", ["-IB", file]).then(
    () => 0,
    (e: { code: number; stderr: string }) => e,
  );
  if (process.getuid?.() !== 0) {
    expect(refused).toMatchObject({ code: 2 });
    expect(existsSync(file)).toBe(false);
  }
  // From standard input nothing is written in the first place.
  const piped = execFile("python3", ["-IB", "-", "--list"]);
  piped.stdin?.end(deviceInitScript(plan()));
  const code = await new Promise((ok) => piped.on("close", ok));
  expect(code).toBe(0);
});

// C-1059: version 2, for a machine that already serves other projects.
const paired = (over: Partial<DeviceInitPlan> = {}): DeviceInitPlan => ({
  ...plan(),
  version: 2,
  siblings: ["cg_sensen"],
  listen_port: null,
  ...over,
});
const release = (name: string) =>
  readFileSync(new URL(`../../../deploy/${name}`, import.meta.url), "utf8");
const SIX_CORES = { cpu_percent: 600, memory_bytes: 10737418240, tasks: 4096 };
/** systemd's user-.slice.d/10-defaults.conf TasksMax=33% on a 37236-thread machine. */
const UNCONFIGURED_TASKS = 12288;
/** A sibling account whose ~/.local/bin is root-held, as the first project's setup left it. */
function sibling(root: string, base = "/home") {
  const bin = `${base}/cg_sensen/.local/bin`;
  mkdirSync(join(root, bin), { recursive: true });
  symlinkSync("/opt/node/bin/node", join(root, bin, "node"));
  symlinkSync("/opt/node/bin/pnpm", join(root, bin, "pnpm"));
  // C-1059#3: the agent harness the sibling runs, outside its HOME.
  symlinkSync(
    "/home/cardigan-tools/claude/claude-2.1.318",
    join(root, bin, "claude"),
  );
  // Inside the sibling's own HOME: never linked into another account.
  symlinkSync(`${base}/cg_sensen/.local/share/x`, join(root, bin, "own"));
  writeFileSync(join(root, bin, "hc"), "hc-binary", { mode: 0o750 });
  writeFileSync(join(root, bin, "mine"), "account-written", { mode: 0o750 });
  const seed: Record<string, [number, number]> = {};
  for (const p of [
    `${base}/cg_sensen`,
    `${base}/cg_sensen/.local`,
    bin,
    `${bin}/hc`,
  ])
    seed[p] = [0, 1500];
  return seed;
}

test("C-1059: the paired script carries the control host's helpers and agent tools and lists its steps", async () => {
  const script = deviceInitScript(paired());
  const embedded =
    /^FILES = json\.loads\(base64\.b64decode\("([A-Za-z0-9+/=]+)"\)/mu.exec(
      script,
    )?.[1];
  const files = JSON.parse(
    Buffer.from(embedded ?? "", "base64").toString(),
  ) as Record<string, string>;
  expect(Object.keys(files).sort()).toEqual([
    "agent-tools/download-attachment.mjs",
    "agent-tools/upload-evidence.mjs",
    "install-linux-worker.py",
    "install-macos-worker.py",
    "worker-files.py",
    "worker-git.py",
    "worker-primitives.py",
  ]);
  for (const name of Object.keys(files))
    expect(Buffer.from(files[name] ?? "", "base64").toString()).toBe(
      release(name),
    );
  const listed = await scenario(script, { argv: ["--list"] });
  expect(listed.code, listed.err).toBe(0);
  expect(listed.out).toContain("同机账号 cg_sensen 的 user slice");
  expect(listed.out).toContain("改回 root:cg_demo 0750");
  expect(listed.out).toContain("listpw=never");
  expect(before(listed)).toEqual([]);
});

test("C-1059: a paired Linux run installs current helpers and agent tools, copies the sibling's limits and links its tools", async () => {
  const root = mkdtempSync(join(dir, "fs-"));
  mkdirSync(join(root, "etc/systemd/system"), { recursive: true });
  const o = await scenario(
    deviceInitScript(paired()),
    {
      layout: true,
      seed: sibling(root),
      sibling_uids: { cg_sensen: 1500 },
      limits: { "1500": SIX_CORES },
      tasks: { "2000": UNCONFIGURED_TASKS },
    },
    root,
  );
  expect(o.code, o.err).toBe(0);
  const lib = "/srv/cardigan-workers/demo/libexec";
  for (const [path, name] of [
    [`${lib}/worker-files.py`, "worker-files.py"],
    [`${lib}/worker-git.py`, "worker-git.py"],
    [
      `${lib}/agent-tools/download-attachment.mjs`,
      "agent-tools/download-attachment.mjs",
    ],
    [
      `${lib}/agent-tools/upload-evidence.mjs`,
      "agent-tools/upload-evidence.mjs",
    ],
  ] as const)
    expect(o.tree[path], path).toEqual({
      mode: "0o750",
      owner: [0, 2000],
      text: release(name),
    });
  expect(o.tree[`${lib}/agent-tools`]).toMatchObject({
    mode: "0o750",
    owner: [0, 2000],
  });
  // The sibling's limits, not the documented 1 core / 4G / 256.
  expect(o.log).toContainEqual(["slice_limits", 2000]);
  expect(o.log).toContainEqual(["slice_limits", 1500]);
  expect(o.log).toContainEqual(["run", "/usr/sbin/systemctl", "daemon-reload"]);
  expect(
    o.tree["/etc/systemd/system/user-2000.slice.d/50-cardigan-worker.conf"],
  ).toEqual({
    mode: "0o644",
    owner: [0, 0],
    text: "# cardigan worker add: limits of cg_sensen\n[Slice]\nCPUQuota=600%\nMemoryMax=10737418240\nTasksMax=4096\n",
  });
  expect(o.out).toContain("照同机账号 cg_sensen");
  // Root-held tools only; nothing pointing into the sibling's HOME.
  const bin = "/home/cg_demo/.local/bin";
  expect(o.tree[`${bin}/node`]?.link).toBe("/opt/node/bin/node");
  expect(o.tree[`${bin}/pnpm`]?.link).toBe("/opt/node/bin/pnpm");
  expect(o.tree[`${bin}/claude`]?.link).toBe(
    "/home/cardigan-tools/claude/claude-2.1.318",
  );
  expect(o.out).toContain("已从 cg_sensen 链接工具：claude、hc、node、pnpm");
  expect(o.tree[`${bin}/hc`]).toEqual({
    mode: "0o750",
    owner: [0, 2000],
    text: "hc-binary",
  });
  expect(o.tree[`${bin}/own`]).toBeUndefined();
  expect(o.tree[`${bin}/mine`]).toBeUndefined();
  expect(o.tree["/home/cg_demo/.ssh/authorized_keys"]?.text).toBe(`${KEY}\n`);
});

test("C-1062: a sibling's TasksMax that is only systemd's default is not copied; the documented 256 applies", async () => {
  const run = async (tasks: Record<string, unknown>) => {
    const root = mkdtempSync(join(dir, "fs-"));
    mkdirSync(join(root, "etc/systemd/system"), { recursive: true });
    const o = await scenario(
      deviceInitScript(paired()),
      {
        layout: true,
        seed: sibling(root),
        sibling_uids: { cg_sensen: 1500 },
        limits: { "1500": { ...SIX_CORES, tasks: UNCONFIGURED_TASKS } },
        tasks,
      },
      root,
    );
    expect(o.code, o.err).toBe(0);
    expect(o.log).toContainEqual(["slice_tasks", 2000]);
    return o;
  };
  // Same TasksMax as the new account's still unconfigured slice: systemd's 33% default.
  const same = await run({ "2000": UNCONFIGURED_TASKS });
  expect(
    same.tree["/etc/systemd/system/user-2000.slice.d/50-cardigan-worker.conf"]
      ?.text,
  ).toBe(
    "# cardigan worker add: limits of cg_sensen, documented TasksMax\n[Slice]\nCPUQuota=600%\nMemoryMax=10737418240\nTasksMax=256\n",
  );
  expect(same.out).toContain(
    "TasksMax=256（照同机账号 cg_sensen；它的 TasksMax 没有配置过（同 systemd 默认值或无法比对），任务数用文档默认值）",
  );
  // The default cannot be read: nothing shows the sibling's value was configured.
  const unread = await run({});
  expect(
    unread.tree["/etc/systemd/system/user-2000.slice.d/50-cardigan-worker.conf"]
      ?.text,
  ).toContain("TasksMax=256\n");
  // Unlimited by default: any finite sibling value was configured, and is copied.
  const open = await run({ "2000": "infinity" });
  expect(
    open.tree["/etc/systemd/system/user-2000.slice.d/50-cardigan-worker.conf"]
      ?.text,
  ).toBe(
    `# cardigan worker add: limits of cg_sensen\n[Slice]\nCPUQuota=600%\nMemoryMax=10737418240\nTasksMax=${UNCONFIGURED_TASKS}\n`,
  );
});

test("C-1059: without a sibling's limits the documented defaults apply; a tunnel adds only its loopback listen", async () => {
  const root = mkdtempSync(join(dir, "fs-"));
  mkdirSync(join(root, "etc/systemd/system"), { recursive: true });
  const o = await scenario(
    deviceInitScript(paired({ siblings: [], listen_port: 18444 })),
    { layout: true },
    root,
  );
  expect(o.code, o.err).toBe(0);
  expect(
    o.tree["/etc/systemd/system/user-2000.slice.d/50-cardigan-worker.conf"]
      ?.text,
  ).toBe(
    "# cardigan worker add: documented defaults\n[Slice]\nCPUQuota=100%\nMemoryMax=4294967296\nTasksMax=256\n",
  );
  expect(o.out).toContain("用文档默认值");
  expect(o.tree["/home/cg_demo/.ssh/authorized_keys"]?.text).toBe(
    `restrict,port-forwarding,permitlisten="127.0.0.1:18444" ssh-ed25519 ${blob}\n`,
  );
  // Limits already in effect are left alone.
  const kept = await scenario(
    deviceInitScript(paired({ siblings: [] })),
    { layout: true, limits: { "2000": SIX_CORES } },
    mkdtempSync(join(dir, "fs-")),
  );
  expect(kept.code, kept.err).toBe(0);
  expect(kept.out).toContain("已有资源上限，未改动");
  expect(kept.log).not.toContainEqual([
    "run",
    "/usr/sbin/systemctl",
    "daemon-reload",
  ]);
});

test("C-1059: systemctl's view of a slice is read as all three finite limits or nothing", async () => {
  const parse = async (text: string, fn = "parse_limits") => {
    const { stdout } = await exec("python3", [
      "-IB",
      "-c",
      `import importlib.util, json, sys
spec = importlib.util.spec_from_file_location('d', sys.argv[1])
mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)
print(json.dumps(getattr(mod, sys.argv[3])(sys.argv[2])))`,
      new URL("../../../deploy/device-init.py", import.meta.url).pathname,
      text,
      fn,
    ]);
    return JSON.parse(stdout) as unknown;
  };
  expect(
    await parse("CPUQuotaPerSecUSec=6s\nMemoryMax=10737418240\nTasksMax=4096"),
  ).toEqual(SIX_CORES);
  expect(
    await parse("CPUQuotaPerSecUSec=1.500000s\nMemoryMax=1024\nTasksMax=8"),
  ).toEqual({ cpu_percent: 150, memory_bytes: 1024, tasks: 8 });
  expect(
    await parse("CPUQuotaPerSecUSec=500ms\nMemoryMax=1024\nTasksMax=8"),
  ).toEqual({ cpu_percent: 50, memory_bytes: 1024, tasks: 8 });
  for (const partial of [
    "CPUQuotaPerSecUSec=infinity\nMemoryMax=1024\nTasksMax=8",
    "CPUQuotaPerSecUSec=1s\nMemoryMax=infinity\nTasksMax=8",
    "CPUQuotaPerSecUSec=1s\nMemoryMax=1024\nTasksMax=infinity",
    "",
  ])
    expect(await parse(partial)).toBeNull();
  // C-1062: the unconfigured slice's TasksMax, to tell systemd's default from a configured one.
  expect(await parse("TasksMax=12288", "parse_tasks")).toBe(12288);
  expect(await parse("TasksMax=infinity", "parse_tasks")).toBe("infinity");
  for (const unreadable of [
    "",
    "TasksMax=0",
    "TasksMax=33%",
    "TasksMax=[not set]",
  ])
    expect(await parse(unreadable, "parse_tasks")).toBeNull();
});

/** Owners recorded by a first run, to carry into a second run on the same tree. */
const owners = (o: Outcome) =>
  Object.fromEntries(
    Object.entries(o.tree).flatMap(([path, e]) =>
      e.owner ? [[path, e.owner]] : [],
    ),
  );

test("C-1059: a rerun repairs HOME drift, stale helpers and the sudo listing, and changes nothing else", async () => {
  const root = mkdtempSync(join(dir, "fs-"));
  mkdirSync(join(root, "etc/systemd/system"), { recursive: true });
  const first = await scenario(
    deviceInitScript(paired({ siblings: [] })),
    { layout: true },
    root,
  );
  expect(first.code, first.err).toBe(0);
  // Older bytes from a release left on the device, and HOME handed to the account.
  const lib = join(root, "srv/cardigan-workers/demo/libexec");
  writeFileSync(join(lib, "worker-git.py"), "old");
  writeFileSync(join(lib, "worker-primitives.py"), "old");
  rmSync(join(lib, "agent-tools/upload-evidence.mjs"));
  const {
    "/srv/cardigan-workers/demo/libexec/agent-tools/upload-evidence.mjs": _gone,
    ...kept
  } = owners(first);
  const seed = {
    ...kept,
    "/home/cg_demo": [2000, 2000],
    "/home/cg_demo/.local/bin": [2000, 20],
  };
  const again = await scenario(
    deviceInitScript(paired({ siblings: [] })),
    {
      layout: true,
      seed,
      taken: { names: ["cg_demo"], ids: [2000] },
      // The rerun asks once before any change, then again to set the listing.
      listing: ["password", "password", "denied"],
      limits: { "2000": SIX_CORES },
    },
    root,
  );
  expect(again.code, again.err).toBe(0);
  expect(again.tree["/home/cg_demo"]).toMatchObject({
    mode: "0o750",
    owner: [0, 2000],
  });
  expect(again.tree["/home/cg_demo/.local/bin"]).toMatchObject({
    mode: "0o750",
    owner: [0, 2000],
  });
  expect(again.out).toContain(
    "已把 /home/cg_demo、/home/cg_demo/.local/bin 改回 root:cg_demo 0750",
  );
  const libexec = "/srv/cardigan-workers/demo/libexec";
  expect(again.tree[`${libexec}/worker-git.py`]).toEqual({
    mode: "0o750",
    owner: [0, 2000],
    text: release("worker-git.py"),
  });
  expect(again.tree[`${libexec}/worker-primitives.py`]).toEqual({
    mode: "0o750",
    owner: [0, 2000],
    text: release("worker-primitives.py"),
  });
  expect(again.tree[`${libexec}/agent-tools/upload-evidence.mjs`]?.text).toBe(
    release("agent-tools/upload-evidence.mjs"),
  );
  expect(again.out).toContain("已替换过期的 worker-primitives.py");
  expect(again.out).toContain("worker-git.py");
  expect(again.out).not.toContain("worker-files.py");
  // sudo listing asked for a password on this rerun: only then the drop-in.
  expect(again.tree["/etc/sudoers.d/cardigan-worker-cg_demo"]).toEqual({
    mode: "0o440",
    owner: [0, 0],
    text: "Defaults:cg_demo listpw=never\n",
  });
  expect(again.log.filter((l) => l[0] === "run")).toEqual([
    [
      "run",
      "/usr/sbin/visudo",
      "-cf",
      "/etc/sudoers.d/cardigan-worker-cg_demo.new",
    ],
  ]);
  expect(again.out).toContain("核对完成");
  // Nothing new beyond the sudoers drop-in.
  expect(Object.keys(again.tree).filter((p) => !(p in first.tree))).toEqual([
    "/etc/sudoers.d/cardigan-worker-cg_demo",
  ]);
});

test("C-1059: a rerun on anything but the exact planned account changes nothing", async () => {
  const root = mkdtempSync(join(dir, "fs-"));
  mkdirSync(join(root, "etc/systemd/system"), { recursive: true });
  const first = await scenario(
    deviceInitScript(paired({ siblings: [] })),
    { layout: true },
    root,
  );
  expect(first.code, first.err).toBe(0);
  const taken = { names: ["cg_demo"], ids: [2000] };
  const other = await scenario(
    deviceInitScript(paired({ siblings: [] })),
    { seed: owners(first), taken, record: [2001, 2000, "/home/cg_demo"] },
    root,
  );
  expect(other.code).toBe(3);
  expect(other.err).toContain("不接管已有账号");
  // A marker the account wrote itself (not root-held) is not ours.
  const { "/home/cg_demo/.cardigan-project": _marker, ...rest } = owners(first);
  const forged = await scenario(
    deviceInitScript(paired({ siblings: [] })),
    { seed: rest, taken },
    root,
  );
  expect(forged.code).toBe(3);
  expect(forged.err).toContain(".cardigan-project 与计划不符");
  // A different key line is never overwritten.
  const tunnel = await scenario(
    deviceInitScript(paired({ siblings: [], listen_port: 18445 })),
    { seed: owners(first), taken },
    root,
  );
  expect(tunnel.code).toBe(3);
  expect(tunnel.err).toContain("authorized_keys 与计划不符");
  for (const o of [other, forged, tunnel]) {
    expect(o.log.filter((l) => l[0] !== "sudo_listing")).toEqual([]);
    expect(o.err).toContain("未做任何改动");
  }
  // HOME owned by a third account is refused, not taken over.
  const foreign = await scenario(
    deviceInitScript(paired({ siblings: [] })),
    {
      layout: true,
      seed: { ...owners(first), "/home/cg_demo": [3000, 2000] },
      taken,
    },
    root,
  );
  expect(foreign.code).toBe(1);
  expect(foreign.err).toContain("/home/cg_demo 属于其它账号");
});

test("C-1059: on macOS a new account waits for the first SSH login and gives HOME back to root", async () => {
  const mac = paired({
    os: "darwin",
    home: "/Users/cg_demo",
    work: "/Users/cardigan-workers/demo",
    siblings: [],
  });
  const o = await scenario(deviceInitScript(mac), {
    os: "darwin",
    layout: true,
    drift: { at: 6, paths: ["/Users/cg_demo"], owner: [2000, 2000] },
  });
  expect(o.code, o.err).toBe(0);
  expect(o.out).toContain("等待控制主机第一次 SSH 登录");
  expect(o.out).toContain("已把 /Users/cg_demo 改回 root:cg_demo 0750");
  expect(o.tree["/Users/cg_demo"]).toMatchObject({
    mode: "0o750",
    owner: [0, 2000],
  });
  // No user slice on macOS.
  expect(o.log.some((l) => l[0] === "slice_limits")).toBe(false);
  expect(o.tree["/Library/Cardigan/worker-demo.json"]).toBeDefined();

  const quiet = await scenario(deviceInitScript(mac), {
    os: "darwin",
    layout: true,
  });
  expect(quiet.code, quiet.err).toBe(0);
  expect(quiet.out).toContain("没有等到第一次登录");
});

test("C-1059: version 2 plans name only other dedicated accounts and a valid tunnel port", async () => {
  for (const bad of [
    { ...paired(), siblings: ["root"] },
    { ...paired(), siblings: ["cg_demo"] },
    { ...paired(), siblings: ["cg_a", "cg_a"] },
    { ...paired(), listen_port: 80 },
    { ...paired(), listen_port: "18443" },
    { ...plan(), siblings: [] },
  ]) {
    const o = await scenario(deviceInitScript(paired()), { plan: bad });
    expect(o.code, JSON.stringify(bad)).toBe(2);
    expect(o.log).toEqual([]);
  }
});

test("C-1059: HOME drift is repaired only when nothing was planted while the account owned it", async () => {
  const root = mkdtempSync(join(dir, "fs-"));
  mkdirSync(join(root, "etc/systemd/system"), { recursive: true });
  const first = await scenario(
    deviceInitScript(paired({ siblings: [] })),
    { layout: true },
    root,
  );
  expect(first.code, first.err).toBe(0);
  const taken = { names: ["cg_demo"], ids: [2000] };
  const drift = { ...owners(first), "/home/cg_demo": [2000, 2000] };
  const rerun = (extra: Record<string, unknown>) =>
    scenario(
      deviceInitScript(paired({ siblings: [] })),
      {
        layout: true,
        taken,
        ...extra,
        seed: { ...drift, ...(extra.seed as object) },
      },
      root,
    );
  const unchanged = (o: Outcome, message: string) => {
    expect(o.code).not.toBe(0);
    expect(o.err).toContain(message);
    expect(o.log.filter((l) => l[0] !== "sudo_listing")).toEqual([]);
  };
  // An authorized_keys the account wrote itself, with the right line.
  unchanged(
    await rerun({
      seed: { "/home/cg_demo/.ssh/authorized_keys": [2000, 2000] },
    }),
    "authorized_keys 与计划不符",
  );
  // An ACL left on a directory it owned.
  unchanged(await rerun({ acl: ["/home/cg_demo"] }), "/home/cg_demo 带有 ACL");
  unchanged(
    await rerun({ acl: ["/home/cg_demo/.local/bin"] }),
    "/home/cg_demo/.local/bin 带有 ACL",
  );
  // A tool the account put into its bin while it owned .local/bin.
  writeFileSync(join(root, "home/cg_demo/.local/bin/node"), "fake", {
    mode: 0o750,
  });
  unchanged(
    await rerun({ seed: { "/home/cg_demo/.local/bin": [2000, 2000] } }),
    ".local/bin/node 不是 root 持有的工具",
  );
  rmSync(join(root, "home/cg_demo/.local/bin/node"));
  // Nothing planted: repaired.
  const fixed = await rerun({});
  expect(fixed.code, fixed.err).toBe(0);
  expect(fixed.tree["/home/cg_demo"]).toMatchObject({ owner: [0, 2000] });
});

test("C-1059: a rerun stops before any change when the account gained a group or sudo", async () => {
  const root = mkdtempSync(join(dir, "fs-"));
  mkdirSync(join(root, "etc/systemd/system"), { recursive: true });
  const first = await scenario(
    deviceInitScript(paired({ siblings: [] })),
    { layout: true },
    root,
  );
  expect(first.code, first.err).toBe(0);
  const base = {
    layout: true,
    taken: { names: ["cg_demo"], ids: [2000] },
    seed: { ...owners(first), "/home/cg_demo": [2000, 2000] },
  };
  for (const [extra, message] of [
    [{ groups: [2000, 27] }, "加入了其它组（27）"],
    [{ group_gid: 2001 }, "组 cg_demo 不存在或 GID 与计划不符"],
    [{ listing: ["other"] }, "没有得到明确拒绝"],
  ] as const) {
    const o = await scenario(
      deviceInitScript(paired({ siblings: [] })),
      { ...base, ...extra },
      root,
    );
    expect(o.code).toBe(3);
    expect(o.err).toContain(message);
    expect(o.err).toContain("未做任何改动");
    // HOME stays as it was found.
    expect(o.tree["/home/cg_demo"]?.owner).toEqual([2000, 2000]);
  }
  // macOS adds built-in groups to every account; only wheel and admin count.
  const mac = paired({
    os: "darwin",
    home: "/Users/cg_demo",
    work: "/Users/cardigan-workers/demo",
    siblings: [],
  });
  const macRoot = mkdtempSync(join(dir, "fs-"));
  const created = await scenario(
    deviceInitScript(mac),
    { os: "darwin", layout: true },
    macRoot,
  );
  expect(created.code, created.err).toBe(0);
  const macBase = {
    os: "darwin",
    layout: true,
    taken: { names: ["cg_demo"], ids: [2000] },
    seed: owners(created),
  };
  const implicit = await scenario(
    deviceInitScript(mac),
    { ...macBase, groups: [2000, 12, 61, 701] },
    macRoot,
  );
  expect(implicit.code, implicit.err).toBe(0);
  const admin = await scenario(
    deviceInitScript(mac),
    { ...macBase, groups: [2000, 12, 80] },
    macRoot,
  );
  expect(admin.code).toBe(3);
  expect(admin.err).toContain("加入了其它组（80）");
});
