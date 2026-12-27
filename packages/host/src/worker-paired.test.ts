import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, expect, test } from "vitest";
import { parse, stringify } from "yaml";
import { parseRuntimeWorkers } from "./runtime-workers-config.js";
import { parseWorkerOnboarding } from "./worker-onboarding-config.js";
import {
  appendWorkerBinding,
  derivePairedDraft,
  type PairedDeviceIds,
  pairedAccount,
  pairedSession,
  pairedSetupCommand,
  parsePairedIds,
  reservePairedDraft,
  writePairedDraft,
  writePairedSetupScript,
} from "./worker-paired.js";

const dataDir = "/private/controller-data";
let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "worker-paired-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const publication = {
  header_max_bytes: 65536,
  file_max_bytes: 1048576,
  batch_max_bytes: 8388608,
  timeout_ms: 30000,
};
function binding(project: string, gid: number, over = {}) {
  const user = `cg_${project}`;
  return {
    project_id: project,
    user,
    gid,
    alias: `cg-${project}`,
    session: "cg",
    root: `/srv/cardigan-workers/${project}`,
    path: `/home/${user}/.local/bin:/usr/local/bin:/usr/bin:/bin`,
    env: { ANDROID_HOME: `/home/${user}/Android/Sdk` },
    generation: "g7",
    allow_remote_launch: true,
    mcp_url: "https://control.example.ts.net/mcp",
    publication,
    python: "/usr/bin/python3",
    file_helper: `/srv/cardigan-workers/${project}/libexec/worker-files.py`,
    git_helper: `/srv/cardigan-workers/${project}/libexec/worker-git.py`,
    ...over,
  };
}
function machine(id: string, projects: unknown[], over = {}) {
  return {
    id,
    os: "linux",
    arch: "x64",
    host: `${id}.example.ts.net`,
    port: 22,
    identity_file: join(root, "worker-key"),
    known_hosts_file: join(root, "worker-known-hosts"),
    host_key_alias: id,
    projects,
    ...over,
  };
}
const RUNTIME = () => join(root, "runtime-workers.yaml");
function live(machines: unknown[]) {
  const text = `# operator notes stay\n${stringify({ version: 1, machines })}`;
  writeFileSync(RUNTIME(), text, { mode: 0o600 });
  return text;
}
const device = (over: Partial<PairedDeviceIds> = {}): PairedDeviceIds => ({
  ids: [0, 1, 2201, 2202],
  names: ["cg_sensen"],
  accounts: { cg_sensen: 2201 },
  ...over,
});
const jump = {
  host: "relay.example.ts.net",
  port: 22,
  user: "cardigan-relay",
  identity_file: join("/private", "worker-jump-key"),
  known_hosts_file: join("/private", "worker-jump-known-hosts"),
  host_key_alias: "mini-2-jump",
};

test("the account name follows the project; anything else is refused", () => {
  expect(pairedAccount("kestrel")).toBe("cg_kestrel");
  expect(pairedAccount("Friends-Eye.2")).toBe("cg_friends_eye_2");
  expect(pairedAccount("x".repeat(40))).toBe(`cg_${"x".repeat(26)}`);
});

test("a Linux draft copies the machine entry and the sibling's settings; only per-project values are new", () => {
  live([
    machine("deck", [binding("sensen", 2201)]),
    machine("other", [binding("other", 4000)]),
  ]);
  const { raw, config, siblings } = derivePairedDraft({
    configRoot: root,
    dataDir,
    project: "friends-eye",
    machine: "deck",
    device: device(),
  });
  expect(siblings).toEqual(["cg_sensen"]);
  // 2202 is in use on the device: the next free number for both UID and GID.
  expect(raw.uid).toBe(2203);
  expect(raw.home).toBe("/home/cg_friends_eye");
  const m = raw.runtime.machines[0] as Record<string, unknown>;
  const { projects, ...entry } = m;
  const { projects: _p, ...original } = machine("deck", []);
  expect(entry).toEqual(original);
  expect((projects as unknown[])[0]).toEqual({
    project_id: "friends-eye",
    user: "cg_friends_eye",
    gid: 2203,
    alias: expect.stringMatching(/^cg-[a-f0-9]{20}$/u),
    // C-1097: the new project's own session, not the sibling's `cg`.
    session: "friends-eye-deck",
    root: "/srv/cardigan-workers/friends-eye",
    path: "/home/cg_friends_eye/.local/bin:/usr/local/bin:/usr/bin:/bin",
    generation: "initial",
    mcp_url: "https://control.example.ts.net/mcp",
    publication,
    python: "/usr/bin/python3",
    file_helper: "/srv/cardigan-workers/friends-eye/libexec/worker-files.py",
    git_helper: "/srv/cardigan-workers/friends-eye/libexec/worker-git.py",
  });
  // Neither the sibling's environment nor its dispatch switch is copied.
  expect(config.worker.allow_remote_launch).toBe(false);
  expect(config.worker.execution.env).toBeUndefined();
});

test("C-1097: each project added to a machine gets its own session, never the first project's", () => {
  // The first project's binding was named after itself and the machine.
  live([
    machine("cardigan-ci", [
      binding("sensen", 2201, { session: "sensen-cardigan-ci" }),
    ]),
  ]);
  const derive = (project: string) =>
    derivePairedDraft({
      configRoot: root,
      dataDir,
      project,
      machine: "cardigan-ci",
      device: device(),
    });
  const sessions = ["fnk-app", "fuenke", "fnk-collab"].map((project) => {
    const d = derive(project);
    writePairedDraft(root, d.config, d.raw);
    return d.config.worker.session;
  });
  expect(sessions).toEqual([
    "fnk-app-cardigan-ci",
    "fuenke-cardigan-ci",
    "fnk-collab-cardigan-ci",
  ]);
  expect(new Set([...sessions, "sensen-cardigan-ci"]).size).toBe(4);
});

test("C-1097: a derived session already used by a binding or a draft of the machine is refused", () => {
  // An operator named an existing binding what the new project would get.
  live([
    machine("deck", [
      binding("sensen", 2201, { session: "kestrel-deck" }),
      binding("alpha", 2202),
    ]),
  ]);
  const derive = (project: string, m = "deck") =>
    derivePairedDraft({
      configRoot: root,
      dataDir,
      project,
      machine: m,
      device: device(),
    });
  expect(() => derive("kestrel")).toThrow("worker_session_taken");
  // Nothing was written for the refused project.
  expect(existsSync(join(root, "worker-deck-kestrel.yaml"))).toBe(false);
  // A draft not yet merged reserves its session too.
  rmSync(RUNTIME());
  live([machine("deck", [binding("sensen", 2201)])]);
  const first = derive("kestrel");
  writePairedDraft(root, first.config, first.raw);
  const draft = join(root, "worker-deck-kestrel.yaml");
  const raw = parse(readFileSync(draft, "utf8"));
  raw.runtime.machines[0].projects[0].session = "friends-eye-deck";
  rmSync(draft);
  writeFileSync(draft, stringify(raw), { mode: 0o600 });
  expect(() => derive("friends-eye")).toThrow("worker_session_taken");
  // Existing bindings keep their (shared) sessions; nothing rewrites them.
  expect(
    parseRuntimeWorkers(parse(readFileSync(RUNTIME(), "utf8")), dataDir).map(
      (w) => w.session,
    ),
  ).toEqual(["cg"]);
});

test("C-1097: session names stay valid; macOS falls back to shorter names that fit the socket path", () => {
  expect(
    pairedSession("Friends.Eye", "deck", "/home/cg_friends_eye", false),
  ).toBe("Friends_Eye-deck");
  // Over 48 characters: the project alone.
  const long = "p".repeat(30);
  expect(pairedSession(long, "m".repeat(30), "/home/x", false)).toBe(long);
  expect(pairedSession("p".repeat(60), "m", "/home/x", false)).toMatch(
    /^cg-[a-f0-9]{6}$/u,
  );
  // macOS: hc's holder socket under HOME must stay within 103 bytes.
  expect(pairedSession("kestrel", "mini", "/Users/cg_kestrel", true)).toBe(
    "kestrel-mini",
  );
  const home = `/Users/cg_${"f".repeat(20)}`;
  expect(pairedSession("f".repeat(20), "mac-mini", home, true)).toMatch(
    /^cg-[a-f0-9]{6}$/u,
  );
  expect(() =>
    pairedSession("k", "m", `/Users/${"x".repeat(80)}`, true),
  ).toThrow("worker_macos_socket_path_too_long");
});

test("C-1097: the helper node is copied like PATH, moved to the new HOME when it lives in the sibling's", () => {
  live([
    machine("deck", [
      binding("sensen", 2201, { helper_node: "/opt/node-24/bin/node" }),
      binding("alpha", 2202),
    ]),
  ]);
  const derive = (project: string) =>
    derivePairedDraft({
      configRoot: root,
      dataDir,
      project,
      machine: "deck",
      device: device(),
    });
  expect(derive("kestrel").config.worker.execution.helperNode).toBe(
    "/opt/node-24/bin/node",
  );
  rmSync(RUNTIME());
  live([
    machine("deck", [
      binding("sensen", 2201, {
        helper_node: "/home/cg_sensen/.local/node-24/bin/node",
      }),
    ]),
  ]);
  expect(derive("kestrel").config.worker.execution.helperNode).toBe(
    "/home/cg_kestrel/.local/node-24/bin/node",
  );
  rmSync(RUNTIME());
  live([machine("deck", [binding("sensen", 2201)])]);
  expect(derive("kestrel").config.worker.execution.helperNode).toBeUndefined();
});

test("a read-only-root layout stays under /home; a macOS draft gets its launchd fields", () => {
  live([
    machine("deck", [
      binding("sensen", 2201, {
        root: "/home/cardigan-workers/sensen",
        file_helper: "/home/cardigan-workers/sensen/libexec/worker-files.py",
        git_helper: "/home/cardigan-workers/sensen/libexec/worker-git.py",
      }),
    ]),
  ]);
  const deck = derivePairedDraft({
    configRoot: root,
    dataDir,
    project: "kestrel",
    machine: "deck",
    device: device(),
  });
  expect(deck.config.worker.execution.agentRoot).toBe(
    "/home/cardigan-workers/kestrel",
  );

  rmSync(RUNTIME());
  live([
    machine(
      "mini",
      [
        binding("sensen", 2201, {
          root: "/Users/cardigan-workers/sensen",
          path: "/Users/cg_sensen/.local/bin:/opt/homebrew/bin:/usr/bin:/bin",
          python: "/opt/homebrew/bin/python3",
          file_helper: "/Users/cardigan-workers/sensen/libexec/worker-files.py",
          git_helper: "/Users/cardigan-workers/sensen/libexec/worker-git.py",
          env: undefined,
        }),
      ],
      { os: "darwin", arch: "arm64" },
    ),
  ]);
  const mac = derivePairedDraft({
    configRoot: root,
    dataDir,
    project: "kestrel",
    machine: "mini",
    device: device(),
  });
  expect(mac.raw).toMatchObject({
    home: "/Users/cg_kestrel",
    launchd: {
      label: "dev.cardigan.kestrel",
      hc_path: "/Users/cg_kestrel/.local/bin/hc",
    },
  });
  expect(mac.config.worker.execution).toMatchObject({
    agentRoot: "/Users/cardigan-workers/kestrel",
    path: "/Users/cg_kestrel/.local/bin:/opt/homebrew/bin:/usr/bin:/bin",
    macosCore: { retiredLaunchdLabel: "dev.cardigan.kestrel" },
  });
});

test("through a relay each new binding gets the next free tunnel port, counting drafts not yet merged", () => {
  const tunnelled = (project: string, gid: number, port: number) =>
    binding(project, gid, {
      mcp_url: `https://control.example.ts.net:${port}/mcp`,
      mcp_tunnel: {},
    });
  live([machine("mini-2", [tunnelled("sensen", 2201, 18443)], { jump })]);
  const kestrel = derivePairedDraft({
    configRoot: root,
    dataDir,
    project: "kestrel",
    machine: "mini-2",
    device: device(),
  });
  expect(kestrel.config.mcp_url).toBe(
    "https://control.example.ts.net:18444/mcp",
  );
  expect(kestrel.config.worker.execution.mcp?.tunnel).toEqual({
    host: "control.example.ts.net",
    port: 443,
  });
  writePairedDraft(root, kestrel.config, kestrel.raw);
  // A second project on the same machine, before the first is merged.
  const friends = derivePairedDraft({
    configRoot: root,
    dataDir,
    project: "friends-eye",
    machine: "mini-2",
    device: device(),
  });
  expect(friends.config.mcp_url).toBe(
    "https://control.example.ts.net:18445/mcp",
  );
  // ...and its own UID/GID above the draft's.
  expect(friends.raw.uid).toBe(kestrel.raw.uid + 1);
});

test("an unpaired machine, a taken account, an existing binding or a bad device answer are refused", () => {
  live([machine("deck", [binding("sensen", 2201), binding("alpha", 2202)])]);
  const derive = (project: string, m = "deck", d = device()) =>
    derivePairedDraft({
      configRoot: root,
      dataDir,
      project,
      machine: m,
      device: d,
    });
  expect(() => derive("kestrel", "elsewhere")).toThrow(
    "worker_machine_unpaired",
  );
  expect(() => derive("sensen")).toThrow("worker_config_conflict");
  expect(() =>
    derive("kestrel", "deck", device({ names: ["cg_kestrel"] })),
  ).toThrow("worker_account_taken");
  expect(
    parsePairedIds('{"ids":[1,2],"names":["cg_a"],"accounts":{"cg_a":2}}'),
  ).toEqual({ ids: [1, 2], names: ["cg_a"], accounts: { cg_a: 2 } });
  for (const bad of ["", "[]", '{"ids":[-1],"names":[],"accounts":{}}'])
    expect(() => parsePairedIds(bad)).toThrow("worker_ids_unavailable");
});

test("the draft is written once, private, and never replaced", () => {
  live([machine("deck", [binding("sensen", 2201)])]);
  const d = derivePairedDraft({
    configRoot: root,
    dataDir,
    project: "kestrel",
    machine: "deck",
    device: device(),
  });
  const name = writePairedDraft(root, d.config, d.raw);
  expect(name).toBe("worker-deck-kestrel.yaml");
  expect(statSync(join(root, name)).mode & 0o777).toBe(0o600);
  expect(
    parseWorkerOnboarding(
      parse(readFileSync(join(root, name), "utf8")),
      dataDir,
    ).digest,
  ).toBe(d.config.digest);
  expect(() => writePairedDraft(root, d.config, d.raw)).toThrow();
});

test("the setup command keeps both host keys pinned and names only the operator's own account", () => {
  live([machine("mini-2", [binding("sensen", 2201)], { jump })]);
  const d = derivePairedDraft({
    configRoot: root,
    dataDir,
    project: "kestrel",
    machine: "mini-2",
    device: device(),
  });
  const line = pairedSetupCommand(d.config, "/tmp/x/setup.py", "admin");
  expect(line).toContain("'StrictHostKeyChecking=yes'");
  expect(line).toContain(
    `'UserKnownHostsFile=${join(root, "worker-known-hosts")}'`,
  );
  expect(line).toContain("'HostKeyAlias=mini-2'");
  expect(line).toContain("ProxyCommand=");
  expect(line).toContain("HostKeyAlias=mini-2-jump");
  expect(line).toContain(
    "'admin@mini-2.example.ts.net:cardigan-setup-kestrel.py'",
  );
  expect(line).toMatch(
    /&& ssh -t .* 'admin@mini-2\.example\.ts\.net' sudo '\/usr\/bin\/python3' -IB 'cardigan-setup-kestrel\.py'$/u,
  );
  // The operator's own key and agent on the worker leg, never Cardigan's worker key.
  expect(line).not.toContain(`'-i' '${join(root, "worker-key")}'`);
  expect(line).not.toMatch(/^scp '-o' 'BatchMode/u);
  expect(pairedSetupCommand(d.config, "/tmp/x/setup.py")).toContain(
    "<管理员>@",
  );
  expect(() => pairedSetupCommand(d.config, "/x", "a;b")).toThrow(
    "worker_admin_invalid",
  );
});

test("the setup script is a version 2 plan for the machine's own key and siblings", () => {
  live([
    machine(
      "mini-2",
      [
        binding("sensen", 2201, {
          mcp_url: "https://control.example.ts.net:18443/mcp",
          mcp_tunnel: {},
        }),
      ],
      { jump },
    ),
  ]);
  const blob = Buffer.concat([
    Buffer.from("\0\0\0\x0bssh-ed25519\0\0\0\x20", "latin1"),
    Buffer.alloc(32, 9),
  ]).toString("base64");
  writeFileSync(join(root, "worker-key.pub"), `ssh-ed25519 ${blob} host\n`, {
    mode: 0o600,
  });
  const d = derivePairedDraft({
    configRoot: root,
    dataDir,
    project: "kestrel",
    machine: "mini-2",
    device: device(),
  });
  const { file } = writePairedSetupScript(d.config, d.siblings);
  try {
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const script = readFileSync(file, "utf8");
    const plan = JSON.parse(
      Buffer.from(
        /^PLAN = json\.loads\(base64\.b64decode\("([A-Za-z0-9+/=]+)"\)/mu.exec(
          script,
        )?.[1] ?? "",
        "base64",
      ).toString(),
    );
    expect(plan).toEqual({
      version: 2,
      os: "linux",
      project: "kestrel",
      account: "cg_kestrel",
      uid: 2203,
      gid: 2203,
      home: "/home/cg_kestrel",
      work: "/srv/cardigan-workers/kestrel",
      public_key: `restrict ssh-ed25519 ${blob}`,
      siblings: ["cg_sensen"],
      listen_port: 18444,
    });
  } finally {
    rmSync(join(file, ".."), { recursive: true, force: true });
  }
});

function pairedConfig(project: string, m: string, gid: number) {
  return parseWorkerOnboarding(
    {
      version: 1,
      uid: gid,
      home: `/home/cg_${project}`,
      mcp_url: "https://control.example.ts.net/mcp",
      runtime: {
        version: 1,
        machines: [
          machine(m, [
            binding(project, gid, {
              alias: `cg-${project}-${m}`,
              allow_remote_launch: undefined,
              env: undefined,
              generation: "initial",
            }),
          ]),
        ],
      },
    },
    dataDir,
  );
}

test("appending adds only the new binding, keeps the rest of the file, and is idempotent", async () => {
  const text = live([
    machine("deck", [binding("sensen", 2201)]),
    machine("ci", [binding("alpha", 2300)]),
  ]);
  const before = parseRuntimeWorkers(parse(text), dataDir);
  const kestrel = pairedConfig("kestrel", "deck", 2202);
  expect(await appendWorkerBinding(root, dataDir, kestrel)).toBe("appended");
  const after = readFileSync(RUNTIME(), "utf8");
  expect(after.startsWith("# operator notes stay\n")).toBe(true);
  const workers = parseRuntimeWorkers(parse(after), dataDir);
  expect(workers.filter((w) => w.project_id !== "kestrel")).toEqual(before);
  expect(workers.find((w) => w.project_id === "kestrel")).toEqual(
    kestrel.worker,
  );
  expect(statSync(RUNTIME()).mode & 0o777).toBe(0o600);
  expect(await appendWorkerBinding(root, dataDir, kestrel)).toBe("present");
  expect(readFileSync(RUNTIME(), "utf8")).toBe(after);
  // A different binding under the same name is a conflict, never an overwrite.
  const changed = pairedConfig("kestrel", "deck", 2209);
  await expect(appendWorkerBinding(root, dataDir, changed)).rejects.toThrow(
    "worker_config_conflict",
  );
  expect(readFileSync(RUNTIME(), "utf8")).toBe(after);
});

test("two machines appended at the same time both land and nothing else changes", async () => {
  const text = live([
    machine("deck", [binding("sensen", 2201)]),
    machine("ci", [binding("alpha", 2300)]),
  ]);
  const before = parseRuntimeWorkers(parse(text), dataDir);
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered: () => void = () => {};
  const inside = new Promise<void>((resolve) => {
    entered = resolve;
  });
  // The first writer holds the lock after reading; the second must wait for it.
  const first = appendWorkerBinding(
    root,
    dataDir,
    pairedConfig("kestrel", "deck", 2202),
    {
      holding: async () => {
        entered();
        await held;
      },
    },
  );
  await inside;
  const second = appendWorkerBinding(
    root,
    dataDir,
    pairedConfig("kestrel", "ci", 2301),
    { retryMs: 5 },
  );
  const third = appendWorkerBinding(
    root,
    dataDir,
    pairedConfig("friends-eye", "ci", 2302),
    { retryMs: 5 },
  );
  await new Promise((resolve) => setTimeout(resolve, 50));
  release();
  expect(await Promise.all([first, second, third])).toEqual([
    "appended",
    "appended",
    "appended",
  ]);
  const workers = parseRuntimeWorkers(
    parse(readFileSync(RUNTIME(), "utf8")),
    dataDir,
  );
  expect(workers.map((w) => `${w.machine_id}/${w.project_id}`).sort()).toEqual([
    "ci/alpha",
    "ci/friends-eye",
    "ci/kestrel",
    "deck/kestrel",
    "deck/sensen",
  ]);
  for (const w of before)
    expect(
      workers.find(
        (x) => x.machine_id === w.machine_id && x.project_id === w.project_id,
      ),
    ).toEqual(w);
});

test("a writer outside the lock is never overwritten; a held lock gives up after its attempts", async () => {
  live([machine("deck", [binding("sensen", 2201)])]);
  await expect(
    appendWorkerBinding(root, dataDir, pairedConfig("kestrel", "deck", 2202), {
      holding: async () => {
        // An editor saves while the command holds the lock.
        live([
          machine("deck", [binding("sensen", 2201)]),
          machine("x", [binding("x", 9)]),
        ]);
      },
    }),
  ).rejects.toThrow("worker_config_changed");
  expect(readFileSync(RUNTIME(), "utf8")).toContain("x.example.ts.net");

  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered: () => void = () => {};
  const inside = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const holder = appendWorkerBinding(
    root,
    dataDir,
    pairedConfig("kestrel", "deck", 2202),
    {
      holding: async () => {
        entered();
        await held;
      },
    },
  );
  await inside;
  await expect(
    appendWorkerBinding(root, dataDir, pairedConfig("other", "deck", 2203), {
      attempts: 2,
      retryMs: 1,
    }),
  ).rejects.toThrow("worker_busy");
  release();
  expect(await holder).toBe("appended");
});

test("drafts for one machine are reserved under the configuration lock and see each other", async () => {
  live([machine("deck", [binding("sensen", 2201)])]);
  const reserve = (project: string, extra = {}) =>
    reservePairedDraft({
      configRoot: root,
      dataDir,
      project,
      machine: "deck",
      device: device(),
      ...extra,
    });
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered: () => void = () => {};
  const inside = new Promise<void>((resolve) => {
    entered = resolve;
  });
  // Another writer (a runtime-workers.yaml append) holds the lock.
  const holder = appendWorkerBinding(
    root,
    dataDir,
    pairedConfig("other", "deck", 2290),
    {
      holding: async () => {
        entered();
        await held;
      },
    },
  );
  await inside;
  await expect(reserve("kestrel", { attempts: 1, retryMs: 1 })).rejects.toThrow(
    "worker_busy",
  );
  const waiting = reserve("kestrel", { retryMs: 5 });
  release();
  await holder;
  const [first, second] = [await waiting, await reserve("friends-eye")];
  expect(second.raw.uid).toBeGreaterThan(first.raw.uid);
  expect(readFileSync(join(root, "worker-deck-kestrel.yaml"), "utf8")).toBe(
    stringify(first.raw),
  );
});

test("C-1062: two projects reserved at the same time on one tunnelled machine get different UIDs and tunnel ports", async () => {
  live([
    machine(
      "mini-2",
      [
        binding("sensen", 2201, {
          mcp_url: "https://control.example.ts.net:18443/mcp",
          mcp_tunnel: {},
        }),
      ],
      { jump },
    ),
  ]);
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered: () => void = () => {};
  const inside = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const holder = appendWorkerBinding(
    root,
    dataDir,
    pairedConfig("other", "elsewhere", 2290),
    {
      holding: async () => {
        entered();
        await held;
      },
    },
  );
  await inside;
  // Both start while the lock is held, so both wait for it and race for it.
  const both = Promise.all(
    ["kestrel", "friends-eye"].map((project) =>
      reservePairedDraft({
        configRoot: root,
        dataDir,
        project,
        machine: "mini-2",
        device: device(),
        retryMs: 2,
      }),
    ),
  );
  await delay(20);
  // Nothing is derived or written while another writer holds the lock.
  for (const project of ["kestrel", "friends-eye"])
    expect(existsSync(join(root, `worker-mini-2-${project}.yaml`))).toBe(false);
  release();
  await holder;
  const [kestrel, friends] = await both;
  expect(kestrel.raw.uid).not.toBe(friends.raw.uid);
  expect(new Set([kestrel.raw.uid, friends.raw.uid])).toEqual(
    new Set([2203, 2204]),
  );
  const ports = [kestrel, friends].map((d) => new URL(d.config.mcp_url).port);
  expect(new Set(ports)).toEqual(new Set(["18444", "18445"]));
  for (const [project, d] of [
    ["kestrel", kestrel],
    ["friends-eye", friends],
  ] as const)
    expect(
      readFileSync(join(root, `worker-mini-2-${project}.yaml`), "utf8"),
    ).toBe(stringify(d.raw));
});
