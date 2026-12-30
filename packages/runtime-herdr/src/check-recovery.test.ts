import { execFileSync, spawnSync } from "node:child_process";
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import type { CheckRecoveryBinding } from "./check-recovery.js";
import { CHECK_RECOVERY_WORKER } from "./check-recovery-worker.js";

const roots: string[] = [];
afterEach(async () => {
  for (const path of roots.splice(0))
    await rm(path, { recursive: true, force: true });
});
const definitions = CHECK_RECOVERY_WORKER.slice(
  0,
  CHECK_RECOVERY_WORKER.indexOf("\ntry: main()"),
);
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "check-recovery-"));
  roots.push(root);
  const repo = join(root, "repos", "p"),
    container = join(root, "checks", "p", "attempt");
  await mkdir(repo, { recursive: true, mode: 0o700 });
  await mkdir(container, { recursive: true, mode: 0o700 });
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", repo, ...args], {
      encoding: "utf8",
      stdio: ["pipe", "pipe", "ignore"],
      env: {
        PATH: "/usr/bin:/bin",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
      },
    }).trim();
  git("init", "--bare");
  const tree = execFileSync(
    "git",
    ["-C", repo, "hash-object", "-w", "-t", "tree", "--stdin"],
    { input: "", encoding: "utf8" },
  ).trim();
  const sha = git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit-tree",
    tree,
    "-m",
    "fixture",
  );
  const worktree = join(container, "worktree");
  git("worktree", "add", "--detach", worktree, sha);
  const registry = (await readFile(join(worktree, ".git"), "utf8"))
    .trim()
    .slice("gitdir: ".length);
  const identity = async (path: string) => {
    const s = await lstat(path);
    return { device: String(s.dev), inode: String(s.ino), uid: s.uid };
  };
  const binding: CheckRecoveryBinding = {
    git_layout: "bare",
    registration_name: registry.split("/").at(-1) as string,
    container: await identity(container),
    worktree: await identity(worktree),
    repository: await identity(repo),
    registration: await identity(registry),
  };
  const lock = join(root, "merge-check.lock");
  await writeFile(lock, "", { mode: 0o444 });
  await chmod(lock, 0o444);
  const run = (
    options: {
      before?: string;
      atConfirm?: string;
      resume?: boolean;
      observeOnly?: boolean;
      realProtection?: boolean;
      clean?: boolean;
      adopted?: boolean;
    } = {},
  ) => {
    // Only the administrator-owned namespace is synthetic. Directory descriptors,
    // nofollow, Git registration and flock still use real temporary files.
    const code = `${options.realProtection ? definitions : definitions.replace("info.st_uid == os.getuid() or info.st_nlink", "info.st_uid != os.getuid() or info.st_nlink")}
${options.realProtection ? "" : "protected_root = lambda root: pin(root)"}
root = sys.argv[1]
mounts = lambda: ''
scan = lambda roots, objects: None
${options.before ?? ""}
original_input = sys.stdin
class Input:
    count = 0
    def readline(self, size):
        self.count += 1
        if self.count == 2:
            ${options.atConfirm ?? "pass"}
        return original_input.readline(size)
sys.stdin = Input()
try: main()
except Occupied as error: output('manual_attention', error.reason, error.processes)
except Exception: output('manual_attention', 'unverified')
`;
    const result = spawnSync("python3", ["-I", "-c", code, root], {
      input: `${JSON.stringify({ project: "p", attempt: "attempt", sha, binding: options.adopted ? null : binding, slots: 1, auth_key: "a".repeat(64), resume: options.resume ?? false, observeOnly: options.observeOnly ?? false, ...(options.clean ? { clean: true, alias_age: 1800 } : {}), ...(options.adopted ? { adopted: true } : {}) })}\nconfirm\n`,
      encoding: "utf8",
      timeout: 5000,
      env: { PATH: "/usr/bin:/bin" },
    });
    expect(result.status, result.stderr).toBe(0);
    const lines = result.stdout.trim().split("\n");
    return {
      ready: lines.some((line) => JSON.parse(line).phase === "absent"),
      ...JSON.parse(lines.at(-1) as string),
    };
  };
  return { root, repo, container, worktree, registry, binding, sha, git, run };
}

test("a completed ordinary cleanup is confirmed on its first patrol without a resume journal", async () => {
  const f = await fixture();
  const sibling = join(f.root, "checks", "p", "other");
  f.git("worktree", "add", "--detach", sibling, f.sha);
  f.git("worktree", "remove", f.worktree);
  await rm(f.container, { recursive: true });
  expect(f.run()).toMatchObject({ ready: true, status: "cleaned" });
  expect(f.git("worktree", "list", "--porcelain")).toContain(sibling);
  expect(f.run()).toMatchObject({ status: "cleaned" });
});

test.each([0o644, 0o464, 0o446])(
  "write bits reject recovery at the lock stage; removing them preserves the absence contract (%o)",
  async (mode) => {
    const f = await fixture();
    const lock = join(f.root, "merge-check.lock");
    const original = await lstat(lock);
    await chmod(lock, mode);
    expect(f.run()).toMatchObject({
      ready: false,
      status: "manual_attention",
      reason: "unverified",
      stage: "lock",
      processes: [],
    });

    // Change only the fixture's mode, keeping the same inode and resources.
    // The fixture virtualizes administrator ownership, not the mode check.
    await chmod(lock, 0o444);
    expect(f.run()).toMatchObject({
      ready: false,
      status: "manual_attention",
      reason: "exclusion_unproven",
      stage: "exclusion",
    });
    expect((await lstat(f.worktree)).isDirectory()).toBe(true);
    expect((await lstat(f.registry)).isDirectory()).toBe(true);

    // Only the normal cleanup fixture removes resources, never the worker.
    f.git("worktree", "remove", f.worktree);
    await rm(f.container, { recursive: true });
    expect(f.run()).toMatchObject({
      ready: true,
      status: "cleaned",
      reason: "complete",
      stage: "absence",
    });
    expect(await lstat(lock)).toMatchObject({
      dev: original.dev,
      ino: original.ino,
      uid: original.uid,
      size: 0,
      nlink: 1,
    });
  },
);

test.each([
  [
    "symlink",
    "os.rename(root + '/merge-check.lock', root + '/original-lock'); os.symlink(root + '/original-lock', root + '/merge-check.lock')",
  ],
  [
    "multiple hardlinks",
    "os.link(root + '/merge-check.lock', root + '/second-link')",
  ],
  [
    "nonempty file",
    "os.chmod(root + '/merge-check.lock', 0o600)\nwith open(root + '/merge-check.lock', 'w') as file: file.write('unexpected')\nos.chmod(root + '/merge-check.lock', 0o444)",
  ],
  [
    "directory",
    "os.unlink(root + '/merge-check.lock'); os.mkdir(root + '/merge-check.lock', 0o444)",
  ],
  [
    "ACL",
    "original_xattrs = os.listxattr\nos.listxattr = lambda fd: ['system.posix_acl_access'] if stat.S_ISREG(os.fstat(fd).st_mode) else original_xattrs(fd)",
  ],
  [
    "unreadable ACL",
    "original_xattrs = os.listxattr\ndef unavailable_xattrs(fd):\n    if stat.S_ISREG(os.fstat(fd).st_mode): raise PermissionError()\n    return original_xattrs(fd)\nos.listxattr = unavailable_xattrs",
  ],
])("readonly lock with %s still refuses recovery", async (_fault, before) => {
  const f = await fixture();
  await writeFile(join(f.worktree, "payload"), "keep");
  expect(f.run({ before })).toMatchObject({
    ready: false,
    status: "manual_attention",
    reason: "unverified",
    stage: "lock",
    processes: [],
  });
  expect(await readFile(join(f.worktree, "payload"), "utf8")).toBe("keep");
  expect((await lstat(f.registry)).isDirectory()).toBe(true);
});

test.each(["container", "registration"])(
  "an initially missing %s does not authorize removal of the remaining resource",
  async (part) => {
    const f = await fixture();
    await rm(part === "container" ? f.container : f.registry, {
      recursive: true,
    });
    expect(f.run()).toMatchObject({
      ready: false,
      status: "manual_attention",
      reason: "unverified",
    });
    expect(
      (
        await lstat(part === "container" ? f.registry : f.container)
      ).isDirectory(),
    ).toBe(true);
  },
);

test("production path refuses an account-owned lock namespace", async () => {
  const f = await fixture();
  expect(f.run({ realProtection: true })).toMatchObject({
    ready: false,
    status: "manual_attention",
  });
  expect((await lstat(f.worktree)).isDirectory()).toBe(true);
});

test.each(["container", "registration"] as const)(
  "refuses a replaced %s even when it has the same name",
  async (key) => {
    const f = await fixture();
    const path = key === "container" ? f.container : f.registry;
    await rename(path, `${path}-old`);
    await mkdir(path, { mode: 0o700 });
    expect(f.run()).toMatchObject({ ready: false, status: "manual_attention" });
    expect((await lstat(`${path}-old`)).isDirectory()).toBe(true);
  },
);

test("rejects symlink ancestors and never follows an internal link outside the attempt", async () => {
  const f = await fixture();
  const outside = join(f.root, "keep");
  await writeFile(outside, "keep");
  await symlink(outside, join(f.worktree, "link"));
  expect(f.run()).toMatchObject({
    status: "manual_attention",
    reason: "exclusion_unproven",
  });
  expect(await readFile(outside, "utf8")).toBe("keep");
  const g = await fixture();
  await rename(g.container, `${g.container}-old`);
  await symlink(`${g.container}-old`, g.container);
  expect(g.run()).toMatchObject({ ready: false, status: "manual_attention" });
});

test.each([
  "os.mkdir(root + '/checks/p/attempt')",
  "os.symlink(root + '/elsewhere', root + '/checks/p/attempt')",
])(
  "rechecks an absent target after host confirmation: %s",
  async (atConfirm) => {
    const f = await fixture();
    f.git("worktree", "remove", f.worktree);
    await rm(f.container, { recursive: true });
    expect(f.run({ atConfirm })).toMatchObject({
      ready: true,
      status: "manual_attention",
    });
    expect(await lstat(f.container)).toBeDefined();
  },
);

test.each(["directory", "symlink", "transient"])(
  "detects a %s reappearing after its final check while inspecting the Git registration",
  async (kind) => {
    const f = await fixture();
    f.git("worktree", "remove", f.worktree);
    await rm(f.container, { recursive: true });
    const mutation =
      kind === "symlink"
        ? "os.symlink(root + '/elsewhere', root + '/checks/p/attempt')"
        : "os.mkdir(root + '/checks/p/attempt')";
    const result = f.run({
      before: `
original_pin = pin
registration_reads = 0
def racing_pin(path, owner=None):
    global registration_reads
    if path == root + '/repos/p/worktrees/' + '${f.binding.registration_name}':
        registration_reads += 1
        if registration_reads == 2:
            ${mutation}
            ${kind === "transient" ? "os.rmdir(root + '/checks/p/attempt')" : "pass"}
    return original_pin(path, owner)
pin = racing_pin
`,
    });
    expect(result).toMatchObject({
      ready: true,
      status: "manual_attention",
      reason: "unverified",
    });
    if (kind !== "transient") {
      const info = await lstat(f.container);
      expect(
        kind === "symlink" ? info.isSymbolicLink() : info.isDirectory(),
      ).toBe(true);
      // A subsequent invocation still sees the resource and leaves it intact.
      expect(f.run()).toMatchObject({ status: "manual_attention" });
      expect(await lstat(f.container)).toBeDefined();
    }
  },
);

test("a foreign Git backlink or mount is never deletion authority", async () => {
  const f = await fixture();
  await writeFile(join(f.registry, "gitdir"), `${f.root}/elsewhere/.git\n`);
  expect(f.run()).toMatchObject({ ready: false, status: "manual_attention" });
  const g = await fixture();
  expect(
    g.run({
      before:
        "mounts = lambda: '1 0 0:0 / ' + sys.argv[1] + '/checks/p/attempt rw - tmpfs tmpfs rw'",
    }),
  ).toMatchObject({ ready: false, status: "manual_attention" });
});

test("a held inspection slot refuses recovery", async () => {
  const f = await fixture();
  expect(
    f.run({
      before: `
holder = os.open(sys.argv[1] + '/merge-check.lock', os.O_RDONLY)
fcntl.flock(holder, fcntl.LOCK_EX | fcntl.LOCK_NB)`,
    }),
  ).toMatchObject({ ready: false, status: "busy" });
});

test.each([
  "cwd",
  "fd",
  "renamed",
  "permission",
  "pid_reuse",
  "new_pid",
  "wchan",
  "clear",
])(
  "synthetic process evidence fails closed for %s without reading address-space files",
  (fault) => {
    const script = `${definitions}
import builtins, io, types
fault = sys.argv[1]
reads = []
stat_count = 0
list_count = 0
def listing(path):
    global list_count
    reads.append(path)
    if path == '/proc':
        list_count += 1
        return ['71', '72'] if fault == 'new_pid' and list_count > 1 else ['71']
    if path == '/proc/71/task': return ['71']
    if path == '/proc/71/task/71/fd': return ['3']
    raise AssertionError('unexpected read')
def opening(path, *args):
    global stat_count
    reads.append(path)
    if path == '/proc/71/task/71/wchan':
        if fault == 'wchan': raise PermissionError()
        return io.StringIO('exit_mm')
    if path == '/proc/71/task/71/stat':
        stat_count += 1
        start = '200' if fault == 'pid_reuse' and stat_count > 1 else '100'
        return io.StringIO('71 (fixture) D ' + '0 ' * 18 + start)
    raise AssertionError('forbidden process read')
def link(path):
    reads.append(path)
    if fault == 'permission': raise PermissionError()
    if (fault == 'cwd' and path.endswith('/cwd')) or (fault == 'fd' and path.endswith('/3')): return '/controlled/worktree/file'
    return '/elsewhere'
def metadata(path):
    return types.SimpleNamespace(st_dev=1, st_ino=10 if fault == 'renamed' else 99)
os.listdir, os.readlink, os.stat, builtins.open = listing, link, metadata, opening
try:
    scan(['/controlled'], {(1, 10)})
    result = dict(status='clear')
except Occupied as error: result = dict(status='occupied', processes=error.processes)
except Exception: result = dict(status='unknown')
print(json.dumps(dict(result=result, reads=reads)))
`;
    const result = spawnSync("python3", ["-I", "-c", script, fault], {
      encoding: "utf8",
      timeout: 5000,
    });
    expect(result.status, result.stderr).toBe(0);
    const actual = JSON.parse(result.stdout);
    expect(actual.result.status).toBe(fault === "clear" ? "clear" : "occupied");
    expect(
      actual.reads.every((p: string) =>
        /^\/proc(?:\/71\/task(?:\/71\/(?:stat|wchan|cwd|fd(?:\/3)?))?)?$/u.test(
          p,
        ),
      ),
    ).toBe(true);
    if (["cwd", "fd", "renamed"].includes(fault))
      expect(actual.result.processes).toEqual([
        { pid: 71, state: "D", wchan: "exit_mm" },
      ]);
  },
);

test.each([false, true])(
  "even a legacy resume=%s cannot authorize deletion",
  async (resume) => {
    const f = await fixture();
    await writeFile(join(f.worktree, "payload"), "keep");
    const result = f.run({
      resume,
      before: `
def forbidden(*args, **kwargs): raise AssertionError('mutation attempted')
os.unlink = os.rmdir = os.rename = forbidden
`,
    });
    expect(result).toMatchObject({
      ready: false,
      status: "manual_attention",
      reason: "exclusion_unproven",
    });
    expect(await readFile(join(f.worktree, "payload"), "utf8")).toBe("keep");
    expect(f.git("worktree", "list", "--porcelain")).toContain(f.worktree);
  },
);

test("a previous partial deletion is preserved without pretending it can safely resume", async () => {
  const f = await fixture();
  await rm(join(f.worktree, ".git"));
  expect(f.run({ resume: true })).toMatchObject({
    ready: false,
    status: "manual_attention",
  });
  expect((await lstat(f.registry)).isDirectory()).toBe(true);
});

test("presence patrol skips inventory and process scanning, preserves identity checks and never confirms absence", async () => {
  const f = await fixture();
  const before =
    "inventory = lambda *args: (_ for _ in ()).throw(Exception('must not scan'))\nscan = inventory";
  const first = f.run({ observeOnly: true, before });
  expect(first).toMatchObject({
    ready: false,
    stage: "presence",
    status: "manual_attention",
  });
  expect(first.evidence).toMatch(/^[a-f0-9]{64}$/u);
  expect(f.run({ observeOnly: true, before }).evidence).toBe(first.evidence);
  await rm(f.container, { recursive: true });
  const missing = f.run({ observeOnly: true, before });
  expect(missing).toMatchObject({ ready: false, stage: "presence" });
  expect(missing.evidence).not.toBe(first.evidence);
  f.binding.repository.inode = "999999999";
  expect(f.run({ observeOnly: true })).toMatchObject({
    ready: false,
    status: "manual_attention",
    stage: "repository_identity",
  });
});

async function alias(
  root: string,
  name: string,
  container?: string,
  ageSeconds = 0,
) {
  const path = join(root, "s", name);
  await mkdir(path, { recursive: true, mode: 0o700 });
  if (container) {
    await mkdir(join(path, "u"), { mode: 0o700 });
    await symlink(join(container, "runtime"), join(path, "u", "r"));
    await symlink(join(container, "tmp"), join(path, "u", "t"));
  }
  if (ageSeconds) {
    const at = Date.now() / 1000 - ageSeconds;
    await utimes(path, at, at);
  }
  return path;
}
const exists = (path: string) =>
  lstat(path).then(
    () => true,
    () => false,
  );

test("C-1114: a clean request removes the attempt's worktree, container, registration and alias only", async () => {
  const f = await fixture();
  const sibling = join(f.root, "checks", "p", "other");
  f.git("worktree", "add", "--detach", join(sibling, "worktree"), f.sha);
  for (const dir of ["runtime", "tmp"])
    await mkdir(join(f.container, dir), { mode: 0o700 });
  await writeFile(join(f.worktree, "payload"), "residue");
  await writeFile(join(f.container, "tmp", "cache"), "residue");
  await writeFile(join(f.container, "manual-attention.json"), "{}\n");
  const own = await alias(f.root, "aown", f.container);
  const other = await alias(f.root, "aother", sibling);
  const fresh = await alias(f.root, "afresh");
  const stale = await alias(f.root, "astale", undefined, 3600);
  const result = f.run({ clean: true });
  expect(result).toMatchObject({
    ready: true,
    status: "cleaned",
    reason: "complete",
    stage: "absence",
    removed: true,
    processes: [],
  });
  for (const path of [f.container, f.registry, own, stale])
    expect(await exists(path)).toBe(false);
  for (const path of [sibling, join(sibling, "worktree", ".git"), other, fresh])
    expect(await exists(path)).toBe(true);
  const listed = f.git("worktree", "list", "--porcelain");
  expect(listed).toContain(join(sibling, "worktree"));
  expect(listed).not.toContain(f.worktree);
  expect(f.git("rev-parse", "--verify", f.sha)).toBe(f.sha);
  // The next patrol only confirms absence; its evidence matches the removal.
  const patrol = f.run({ observeOnly: true });
  expect(patrol.evidence).toBe(result.evidence);
  expect(f.run({ clean: true })).toMatchObject({ status: "cleaned" });
  expect(f.run({ clean: true })).not.toHaveProperty("removed");
});

test("C-1114: live processes block removal and keep every resource", async () => {
  const f = await fixture();
  const own = await alias(f.root, "aown", f.container);
  await writeFile(join(f.worktree, "payload"), "keep");
  const result = f.run({
    clean: true,
    before:
      "def scan(roots, objects): raise Occupied([dict(pid=71, state='S', wchan='do_wait')])",
  });
  expect(result).toMatchObject({
    ready: false,
    status: "manual_attention",
    reason: "occupied",
    stage: "processes",
    processes: [{ pid: 71, state: "S", wchan: "do_wait" }],
  });
  expect(await readFile(join(f.worktree, "payload"), "utf8")).toBe("keep");
  for (const path of [f.registry, own]) expect(await exists(path)).toBe(true);
});

test("C-1114: a process appearing before a later root stops the removal there", async () => {
  const f = await fixture();
  const result = f.run({
    clean: true,
    before: `
scans = 0
def scan(roots, objects):
    global scans
    scans += 1
    if scans == 3: raise Occupied([dict(pid=72, state='R', wchan='unknown')])
`,
  });
  expect(result).toMatchObject({
    status: "manual_attention",
    reason: "occupied",
  });
  // The worktree went first; its registration is retained for the retry.
  expect(await exists(f.worktree)).toBe(false);
  expect(await exists(f.registry)).toBe(true);
  expect(f.run({ clean: true })).toMatchObject({
    status: "cleaned",
    removed: true,
  });
  expect(await exists(f.registry)).toBe(false);
});

test("C-1114: an entry created after the inventory stops the removal and survives", async () => {
  const f = await fixture();
  const result = f.run({
    clean: true,
    before: `
original_remove_tree = remove_tree
def remove_tree(fd, device, objects, last=()):
    if os.path.exists(root + '/checks/p/attempt/worktree') and not os.path.exists(root + '/checks/p/attempt/worktree/late'):
        with open(root + '/checks/p/attempt/worktree/late', 'w') as file: file.write('late')
    return original_remove_tree(fd, device, objects, last)
`,
  });
  expect(result).toMatchObject({
    status: "manual_attention",
    reason: "unverified",
    stage: "removal",
  });
  expect(await readFile(join(f.worktree, "late"), "utf8")).toBe("late");
  expect(await exists(f.registry)).toBe(true);
});

test("C-1114: links inside the attempt are removed by name; their targets and other hard links stay", async () => {
  const f = await fixture();
  const outside = join(f.root, "keep");
  await writeFile(outside, "keep");
  await symlink(outside, join(f.worktree, "link"));
  const store = join(f.root, "store-file");
  await writeFile(store, "package");
  await link(store, join(f.worktree, "package.js"));
  // Without a cleaning request the shared link still refuses the inventory.
  expect(f.run()).toMatchObject({
    status: "manual_attention",
    stage: "inventory",
  });
  expect(f.run({ clean: true })).toMatchObject({
    status: "cleaned",
    removed: true,
  });
  expect(await readFile(outside, "utf8")).toBe("keep");
  expect(await readFile(store, "utf8")).toBe("package");
  expect(await exists(f.container)).toBe(false);
});

test.each(["container", "registration", "worktree"] as const)(
  "C-1114: a retry resumes after a partial removal (only the %s is gone)",
  async (gone) => {
    const f = await fixture();
    if (gone === "registration") await rm(f.registry, { recursive: true });
    else if (gone === "worktree") await rm(f.worktree, { recursive: true });
    else {
      await rm(f.container, { recursive: true });
    }
    expect(f.run({ clean: true })).toMatchObject({
      ready: true,
      status: "cleaned",
      removed: true,
    });
    for (const path of [f.container, f.registry])
      expect(await exists(path)).toBe(false);
  },
);

test("C-1114: an empty attempt container left by an interrupted cleanup is removed", async () => {
  const f = await fixture();
  f.git("worktree", "remove", f.worktree);
  const own = await alias(f.root, "aempty", undefined, 3600);
  expect(await exists(f.container)).toBe(true);
  expect(f.run({ clean: true })).toMatchObject({
    status: "cleaned",
    removed: true,
  });
  for (const path of [f.container, own]) expect(await exists(path)).toBe(false);
});

test("C-1114: a replaced instance or a foreign backlink is never removed, even when cleaning", async () => {
  const f = await fixture();
  await rename(f.worktree, `${f.worktree}-old`);
  await mkdir(f.worktree, { mode: 0o700 });
  expect(f.run({ clean: true })).toMatchObject({
    status: "manual_attention",
    stage: "target_identity",
  });
  expect(await exists(f.registry)).toBe(true);
  const g = await fixture();
  await writeFile(join(g.registry, "gitdir"), `${g.root}/elsewhere/.git\n`);
  expect(g.run({ clean: true })).toMatchObject({
    status: "manual_attention",
    stage: "registration",
  });
  expect(await exists(g.worktree)).toBe(true);
  const h = await fixture();
  await writeFile(join(h.registry, "HEAD"), `${"b".repeat(40)}\n`);
  expect(h.run({ clean: true })).toMatchObject({ stage: "registration" });
  expect(await exists(h.worktree)).toBe(true);
});

test("C-1114: an adopted attempt is identified by its backlinks, never by the host", async () => {
  const f = await fixture();
  const sibling = join(f.root, "checks", "p", "other", "worktree");
  f.git("worktree", "add", "--detach", sibling, f.sha);
  expect(f.run({ adopted: true, observeOnly: true })).toMatchObject({
    stage: "presence",
  });
  expect(f.run({ adopted: true })).toMatchObject({
    status: "manual_attention",
    stage: "request",
  });
  expect(f.run({ adopted: true, clean: true })).toMatchObject({
    status: "cleaned",
    removed: true,
  });
  expect(await exists(f.registry)).toBe(false);
  expect(await exists(sibling)).toBe(true);
  expect(f.git("worktree", "list", "--porcelain")).toContain(sibling);

  // Worktree directory already gone: the registration is found by its gitdir.
  const g = await fixture();
  await rm(g.container, { recursive: true });
  expect(g.run({ adopted: true, clean: true })).toMatchObject({
    status: "cleaned",
    removed: true,
  });
  expect(await exists(g.registry)).toBe(false);

  // A worktree whose .git points outside the base repository is refused.
  const h = await fixture();
  await writeFile(join(h.worktree, ".git"), `gitdir: ${h.root}/elsewhere\n`);
  expect(h.run({ adopted: true, clean: true })).toMatchObject({
    status: "manual_attention",
    stage: "repository_identity",
  });
  expect(await exists(h.worktree)).toBe(true);
  expect(await exists(h.registry)).toBe(true);
});
