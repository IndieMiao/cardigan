import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  fsyncSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { isIP } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import {
  agentOperatorSshOptions,
  agentProcessCommand,
} from "@cardigan/runtime-herdr";
import { parse, parseDocument, stringify } from "yaml";
import { CpuProfileDirectory } from "./cpu-profile-files.js";
import {
  deviceInitScript,
  pairedSetupPlan,
  readWorkerPublicKey,
} from "./device-init.js";
import {
  parseRuntimeWorkers,
  type RuntimeWorker,
} from "./runtime-workers-config.js";
import {
  checkWorkerDraft,
  macosSocketPathsFit,
  onboardingDigest,
  onboardingFail,
  onboardingObject,
  parseWorkerOnboarding,
  readOnboardingYaml,
  readWorkerPrivateFile,
  type WorkerOnboardingConfig,
} from "./worker-onboarding-config.js";

/**
 * C-1059: adding a project to a machine that already serves other projects.
 * The machine entry, its endpoint and host keys are copied from
 * runtime-workers.yaml, so the new binding can only describe the same machine;
 * only the project's own account, IDs, paths and tunnel port are new.
 */

const RUNTIME = "runtime-workers.yaml";
const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
const ACCOUNT = /^cg_[a-z0-9_]{1,26}$/u;

/** What the device reports in use: numeric IDs, `cg_` names and the sibling accounts' UIDs. */
export interface PairedDeviceIds {
  readonly ids: readonly number[];
  readonly names: readonly string[];
  readonly accounts: Readonly<Record<string, number>>;
}
export type PairedIdQuery = (
  sibling: RuntimeWorker,
  siblings: readonly string[],
) => Promise<PairedDeviceIds>;

/** The machine's current entry and bindings in the live runtime-workers.yaml. */
export function pairedMachine(
  configRoot: string,
  dataDir: string,
  project: string,
  machine: string,
) {
  const live = readOnboardingYaml(join(configRoot, RUNTIME));
  const workers = live === undefined ? [] : parseRuntimeWorkers(live, dataDir);
  const here = workers.filter((w) => w.machine_id === machine);
  const siblings = here.filter((w) => w.project_id !== project);
  if (!siblings.length) return undefined;
  const raw = (onboardingObject(live).machines as Record<string, unknown>[])
    .map(onboardingObject)
    .find((m) => m.id === machine);
  if (!raw) return onboardingFail("worker_config_invalid");
  return { raw, siblings, bound: here.length !== siblings.length };
}

/** Drafts of this machine for other projects, not yet in runtime-workers.yaml. */
function machineDrafts(configRoot: string, dataDir: string, machine: string) {
  return readdirSync(configRoot)
    .filter(
      (name) => name.startsWith(`worker-${machine}-`) && name.endsWith(".yaml"),
    )
    .flatMap((name) => {
      // A broken draft reserves nothing here; the device and the merge still refuse collisions.
      try {
        const value = readOnboardingYaml(join(configRoot, name));
        if (value === undefined) return [];
        const config = parseWorkerOnboarding(value, dataDir);
        return config.worker.machine_id === machine ? [config] : [];
      } catch {
        return [];
      }
    });
}

const urlPort = (url: string) => {
  const parsed = new URL(url);
  return Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80));
};

/** `cg_<project>`: lower case, other characters as `_`, at most 26 after the prefix. */
export function pairedAccount(project: string) {
  const account = `cg_${project
    .toLowerCase()
    .replace(/[^a-z0-9_]/gu, "_")
    .slice(0, 26)}`;
  return ACCOUNT.test(account)
    ? account
    : onboardingFail("worker_account_invalid");
}

/**
 * C-1097: the hc session follows the new project like the alias does, never
 * the sibling's: `<project>-<machine>`. Only when that cannot be a session
 * name (too long, or a macOS socket path over 103 bytes) the project alone,
 * then a short digest of both, is used instead.
 */
export function pairedSession(
  project: string,
  machine: string,
  home: string,
  mac: boolean,
) {
  const clean = (s: string) => s.replace(/[^A-Za-z0-9_-]/gu, "_");
  return (
    [
      `${clean(project)}-${clean(machine)}`,
      clean(project),
      `cg-${onboardingDigest([project, machine]).slice(0, 6)}`,
    ].find(
      (session) =>
        /^[A-Za-z0-9_-]{1,48}$/u.test(session) &&
        (!mac || macosSocketPathsFit(home, session)),
    ) ?? onboardingFail("worker_macos_socket_path_too_long")
  );
}

/**
 * The draft for `project` on an already configured `machine`: everything of
 * the machine entry as it is, the first sibling binding's settings, and new
 * values only where they must differ per project. Nothing is written.
 */
export function derivePairedDraft(options: {
  readonly configRoot: string;
  readonly dataDir: string;
  readonly project: string;
  readonly machine: string;
  readonly device: PairedDeviceIds;
}) {
  const { configRoot, dataDir, project, machine, device } = options;
  const found = pairedMachine(configRoot, dataDir, project, machine);
  if (!found) return onboardingFail("worker_machine_unpaired");
  // Already bound without its draft: never derive a second identity.
  if (found.bound) return onboardingFail("worker_config_conflict");
  const { raw: machineRaw, siblings } = found;
  const { projects, ...entry } = machineRaw;
  const template = onboardingObject((projects as unknown[])[0]);
  const first = siblings[0] as RuntimeWorker;
  const mac = first.os === "darwin";
  const account = pairedAccount(project);
  const drafts = machineDrafts(configRoot, dataDir, machine).filter(
    (d) => d.worker.project_id !== project,
  );
  const users = [
    ...siblings.map((w) => w.execution.user),
    ...drafts.map((d) => d.worker.execution.user),
  ];
  if (users.includes(account) || device.names.includes(account))
    return onboardingFail("worker_account_taken");

  // One number for both UID and GID, above every sibling's, free on the device.
  const reserved = new Set<number>([
    ...device.ids,
    ...drafts.flatMap((d) => [d.uid, d.worker.execution.gid ?? 0]),
    ...siblings.map((w) => w.execution.gid ?? 0),
  ]);
  let id =
    Math.max(
      1000,
      ...Object.values(device.accounts),
      ...siblings.map((w) => w.execution.gid ?? 0),
      ...drafts.map((d) => d.uid),
    ) + 1;
  while (reserved.has(id)) id++;
  if (id > 2147483647) return onboardingFail("worker_ids_unavailable");

  const home = `${mac ? "/Users" : "/home"}/${account}`;
  const session = pairedSession(project, machine, home, mac);
  // Never share an hc session with another binding or draft of this machine.
  if (
    [
      ...siblings.map((w) => w.session),
      ...drafts.map((d) => d.worker.session),
    ].includes(session)
  )
    return onboardingFail("worker_session_taken");
  const oldHome = `${mac ? "/Users" : "/home"}/${first.execution.user}`;
  const layout = mac
    ? "/Users/cardigan-workers"
    : first.execution.agentRoot.startsWith("/home/cardigan-workers/")
      ? "/home/cardigan-workers"
      : "/srv/cardigan-workers";
  const work = `${layout}/${project}`;
  // Paths under the sibling's HOME become the same paths under the new HOME.
  const rehome = (p: string) =>
    p === oldHome || p.startsWith(`${oldHome}/`)
      ? `${home}${p.slice(oldHome.length)}`
      : p;
  const path = String(template.path).split(":").map(rehome).join(":");

  let mcpUrl = String(template.mcp_url);
  if (template.mcp_tunnel !== undefined) {
    // Every binding through the relay listens on its own loopback port.
    const ports = [
      ...siblings.map((w) => urlPort(w.execution.mcp?.url ?? "")),
      ...drafts.map((d) => urlPort(d.mcp_url)),
    ];
    const port = Math.max(...ports) + 1;
    if (port > 65535) return onboardingFail("worker_tunnel_port_unavailable");
    const url = new URL(mcpUrl);
    url.port = String(port);
    mcpUrl = url.toString();
  }
  const keep = (key: string) =>
    template[key] === undefined ? {} : { [key]: template[key] };
  const binding = {
    project_id: project,
    user: account,
    gid: id,
    alias: `cg-${onboardingDigest([project, machine]).slice(0, 20)}`,
    session,
    root: work,
    path,
    generation: "initial",
    mcp_url: mcpUrl,
    // Cardigan's own Node 24, like PATH; the project may change PATH later.
    ...(typeof template.helper_node === "string"
      ? { helper_node: rehome(template.helper_node) }
      : {}),
    ...keep("mcp_tunnel"),
    ...keep("mcp_timeout_ms"),
    ...keep("publication"),
    ...keep("preparation_cooldown"),
    ...keep("preparation_evidence_ttl_ms"),
    ...keep("python"),
    file_helper: `${work}/libexec/worker-files.py`,
    git_helper: `${work}/libexec/worker-git.py`,
    ...(mac ? { retired_launchd_label: `dev.cardigan.${project}` } : {}),
  };
  const raw = {
    version: 1,
    uid: id,
    home,
    mcp_url: mcpUrl,
    ...(mac
      ? {
          launchd: {
            label: `dev.cardigan.${project}`,
            hc_path: `${home}/.local/bin/hc`,
          },
        }
      : {}),
    runtime: { version: 1, machines: [{ ...entry, projects: [binding] }] },
  };
  const config = parseWorkerOnboarding(raw, dataDir);
  // The same machine identity and a merge that keeps every other binding valid.
  checkWorkerDraft(
    config,
    readOnboardingYaml(join(configRoot, RUNTIME)),
    dataDir,
    "applied",
  );
  return {
    raw,
    config,
    siblings: siblings.map((w) => w.execution.user ?? ""),
  };
}

/** Write the derived draft beside the other private drafts; never replace one. */
export function writePairedDraft(
  configRoot: string,
  config: WorkerOnboardingConfig,
  raw: unknown,
) {
  const dir = new CpuProfileDirectory(configRoot);
  try {
    const name = `worker-${config.worker.machine_id}-${config.worker.project_id}.yaml`;
    dir.publish(name, Buffer.from(stringify(raw)));
    return name;
  } finally {
    dir.close();
  }
}

/** Take the configuration directory's lock, retrying while another writer holds it. */
async function withConfigLock<T>(
  configRoot: string,
  options: { readonly attempts?: number; readonly retryMs?: number },
  work: (dir: CpuProfileDirectory, verify: () => void) => Promise<T>,
): Promise<T> {
  const dir = new CpuProfileDirectory(configRoot);
  try {
    const lock = dir.lock(true);
    try {
      for (let i = 0; !lock.acquire(); i++) {
        if (i >= (options.attempts ?? 150)) onboardingFail("worker_busy");
        await delay(options.retryMs ?? 200);
      }
      return await work(dir, lock.verify);
    } finally {
      lock.close();
    }
  } finally {
    dir.close();
  }
}

/**
 * Derive and write the draft under the configuration lock, so two `worker
 * add` runs for the same machine never pick the same UID/GID or tunnel port:
 * the second one sees the first one's draft.
 */
export async function reservePairedDraft(
  options: Parameters<typeof derivePairedDraft>[0] & {
    readonly attempts?: number;
    readonly retryMs?: number;
  },
) {
  return withConfigLock(options.configRoot, options, async () => {
    const derived = derivePairedDraft(options);
    writePairedDraft(options.configRoot, derived.config, derived.raw);
    return derived;
  });
}

// Read-only; runs as a sibling project's dedicated account over its own pinned SSH.
const ID_QUERY = `import grp, json, pwd, subprocess, sys
names = json.loads(sys.argv[1])
ids, taken = set(), set()
for p in pwd.getpwall():
    ids.add(p.pw_uid); taken.add(p.pw_name)
for g in grp.getgrall():
    ids.add(g.gr_gid); taken.add(g.gr_name)
if sys.platform == 'darwin':
    for kind, attribute in (('/Users', 'UniqueID'), ('/Groups', 'PrimaryGroupID')):
        out = subprocess.run(['/usr/bin/dscl', '.', '-list', kind, attribute], stdin=subprocess.DEVNULL,
                             capture_output=True, timeout=20, check=True).stdout.decode()
        for line in out.splitlines():
            parts = line.split()
            if parts:
                taken.add(parts[0]); ids.update(int(x) for x in parts[1:] if x.isdigit())
accounts = {}
for name in names:
    try:
        accounts[name] = pwd.getpwnam(name).pw_uid
    except KeyError:
        pass
print(json.dumps({'ids': sorted(i for i in ids if 0 < i < 2 ** 31),
                  'names': sorted(t for t in taken if t.startswith('cg_')), 'accounts': accounts}))
`;

/** The IDs in use on the device, asked through the first sibling binding. */
export const queryPairedIds: PairedIdQuery = async (sibling, siblings) => {
  const e = sibling.execution;
  const command = await agentProcessCommand(e, [
    e.fileHelper?.python ?? "/usr/bin/python3",
    "-I",
    "-B",
    "-c",
    ID_QUERY,
    JSON.stringify(siblings),
  ]);
  const output = await new Promise<string>((resolve, reject) => {
    const child = spawn(command.file, command.args, {
      env: { PATH: "/usr/bin:/bin" },
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 30_000,
      killSignal: "SIGKILL",
    });
    let text = "";
    child.stdout.on("data", (data: Buffer) => {
      text += data.toString("utf8");
      if (text.length > 65536) child.kill("SIGKILL");
    });
    child.once("error", reject);
    child.once("close", (code) =>
      code === 0 && text.length <= 65536 ? resolve(text) : reject(new Error()),
    );
  }).catch(() => onboardingFail("worker_ids_unavailable"));
  return parsePairedIds(output);
};

export function parsePairedIds(output: string): PairedDeviceIds {
  let v: Record<string, unknown>, accounts: Record<string, unknown>;
  try {
    v = onboardingObject(JSON.parse(output));
    accounts = onboardingObject(v.accounts);
  } catch {
    return onboardingFail("worker_ids_unavailable");
  }
  const id = (n: unknown) =>
    typeof n === "number" && Number.isSafeInteger(n) && n > 0;
  if (
    !Array.isArray(v.ids) ||
    !v.ids.every(id) ||
    !Array.isArray(v.names) ||
    !v.names.every((n) => typeof n === "string") ||
    !Object.values(accounts).every(id)
  )
    return onboardingFail("worker_ids_unavailable");
  return {
    ids: v.ids as number[],
    names: v.names as string[],
    accounts: accounts as Record<string, number>,
  };
}

/**
 * The version 2 setup script, in a new private temporary directory. It holds
 * no credential: the plan, the control host's public key and release files.
 */
export function writePairedSetupScript(
  config: WorkerOnboardingConfig,
  siblings: readonly string[],
) {
  const key = readWorkerPublicKey(
    `${config.worker.execution.identityFile}.pub`,
  );
  const script = deviceInitScript(pairedSetupPlan(config, key, siblings));
  const dir = mkdtempSync(join(tmpdir(), "cardigan-setup-"));
  const file = join(dir, `cardigan-setup-${config.worker.project_id}.py`);
  writeFileSync(file, script, { mode: 0o600, flag: "wx" });
  return {
    file,
    sha256: createHash("sha256").update(script).digest("hex"),
  };
}

const ADMIN = /^[A-Za-z_][A-Za-z0-9_.-]{0,31}$/u;

/**
 * One line for the control host's terminal: copy the script with the
 * operator's own account on the device, then run it once with sudo. The
 * worker's (and relay's) host keys stay pinned as Cardigan pins them.
 */
export function pairedSetupCommand(
  config: WorkerOnboardingConfig,
  file: string,
  admin?: string,
) {
  if (admin !== undefined && !ADMIN.test(admin))
    return onboardingFail("worker_admin_invalid");
  const e = config.worker.execution;
  const options = agentOperatorSshOptions(e).map(quote).join(" ");
  const host = e.host ?? "localhost";
  const user = admin ?? "<管理员>";
  const remote = `cardigan-setup-${config.worker.project_id}.py`;
  const python = e.fileHelper?.python ?? "/usr/bin/python3";
  const scpHost = isIP(host) === 6 ? `[${host}]` : host;
  return [
    `scp ${options} -P ${e.port ?? 22} ${quote(file)} ${quote(`${user}@${scpHost}:${remote}`)}`,
    `ssh -t ${options} -p ${e.port ?? 22} ${quote(`${user}@${host}`)} sudo ${quote(python)} -IB ${quote(remote)}`,
  ].join(" && ");
}

/**
 * C-1059: add one checked binding to runtime-workers.yaml. Writers take the
 * configuration directory's lock (the Workbench wizard uses the same one),
 * the file is replaced atomically, and only the new entry is added: every
 * other machine and binding must parse exactly as before. A binding that is
 * already there unchanged is left alone.
 */
export async function appendWorkerBinding(
  configRoot: string,
  dataDir: string,
  config: WorkerOnboardingConfig,
  options: {
    readonly attempts?: number;
    readonly retryMs?: number;
    /** Test seam: runs while the lock is held, after reading. */
    readonly holding?: () => Promise<void>;
  } = {},
): Promise<"appended" | "present"> {
  return withConfigLock(configRoot, options, async (dir, verify) => {
    const file = join(configRoot, RUNTIME);
    const original = readWorkerPrivateFile(file);
    const text = original?.toString("utf8");
    const parsed = text === undefined ? undefined : parse(text);
    const before =
      parsed === undefined ? [] : parseRuntimeWorkers(parsed, dataDir);
    const { machine_id: machine, project_id: project } = config.worker;
    const target = (w: RuntimeWorker) =>
      w.machine_id === machine && w.project_id === project;
    await options.holding?.();
    if (before.some(target)) {
      checkWorkerDraft(config, parsed, dataDir, "bound");
      return "present";
    }
    checkWorkerDraft(config, parsed, dataDir, "applied");
    const doc = parseDocument(text ?? "version: 1\nmachines: []\n");
    const machines = (
      (parsed as { machines?: { id: string }[] } | undefined)?.machines ?? []
    ).map((m) => m.id);
    const incoming =
      config.runtime.machines[0] ?? onboardingFail("worker_config_invalid");
    const index = machines.indexOf(machine);
    if (index === -1) doc.addIn(["machines"], incoming);
    else
      doc.addIn(
        ["machines", index, "projects"],
        (incoming.projects as unknown[])[0],
      );
    const bytes = Buffer.from(doc.toString());
    const merged = parseRuntimeWorkers(parse(bytes.toString("utf8")), dataDir);
    if (
      !isDeepStrictEqual(merged.filter(target), [config.worker]) ||
      !isDeepStrictEqual(
        merged.filter((w) => !target(w)),
        before.filter((w) => !target(w)),
      )
    )
      return onboardingFail("worker_config_conflict");
    const staged = `stage-${randomUUID()}`;
    dir.publish(staged, bytes);
    try {
      verify();
      // A writer outside the lock (an editor) must not be overwritten.
      const now = readWorkerPrivateFile(file);
      if (
        (now === undefined) !== (original === undefined) ||
        (now && original && !now.equals(original))
      )
        onboardingFail("worker_config_changed");
      renameSync(dir.at(staged), dir.at(RUNTIME));
      fsyncSync(dir.fd);
    } catch (error) {
      try {
        unlinkSync(dir.at(staged));
      } catch {
        /* already renamed */
      }
      throw error;
    }
    return "appended";
  });
}
