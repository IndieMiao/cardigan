import { join } from "node:path";
import { parse } from "yaml";
import {
  workerDirectoryCommand,
  workerReleaseRoot,
} from "./worker-directory-command.js";
import { workerJournalId } from "./worker-onboarding.js";
import {
  onboardingDigest,
  onboardingFail,
  parseWorkerOnboarding,
  readWorkerPrivateFile,
} from "./worker-onboarding-config.js";

/** C-846: the generated work root of the read-only-root (SteamOS) layout. */
const homeWorkRoot = (project: string) => `/home/cardigan-workers/${project}`;
/** C-846: the draft the wizard wrote for this binding, parsed, if any. */
function readDraft(root: string, project: string, machine: string) {
  workerJournalId(project, machine);
  const bytes = readWorkerPrivateFile(
    join(root, `worker-${machine}-${project}.yaml`),
  );
  if (!bytes) return undefined;
  try {
    return parse(bytes.toString("utf8")) as unknown;
  } catch {
    return onboardingFail("worker_config_invalid");
  }
}
const field = (value: unknown, key: string): unknown =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)[key]
    : undefined;
const first = (value: unknown): unknown =>
  Array.isArray(value) ? value[0] : undefined;
/**
 * C-846: the layout of the draft this binding already has. A draft written
 * with the read-only-root layout (a paired SteamOS device) keeps its work
 * root, helpers and commands under /home when the wizard is entered again,
 * instead of falling back to /srv.
 */
export function workerDraftLayout(
  root: string,
  project: string,
  machine: string,
): "home" | undefined {
  const raw = readDraft(root, project, machine);
  const m = first(field(field(raw, "runtime"), "machines"));
  const binding = first(field(m, "projects"));
  return field(m, "os") === "linux" &&
    field(binding, "root") === homeWorkRoot(project)
    ? "home"
    : undefined;
}
/**
 * C-846: the wizard form an existing draft was generated from, so a machine
 * whose draft is already written can continue without the form. Nothing when
 * there is no draft; `worker_config_conflict` when the file is not what the
 * wizard generates from these values (edited by hand, or another binding).
 */
export function workerDraftForm(
  root: string,
  dataDir: string,
  project: string,
  machine: string,
  label: string,
): Record<string, unknown> | undefined {
  const raw = readDraft(root, project, machine);
  if (raw === undefined) return undefined;
  const config = parseWorkerOnboarding(raw, dataDir);
  if (
    config.worker.machine_id !== machine ||
    config.worker.project_id !== project
  )
    return onboardingFail("worker_config_conflict");
  const m = first(field(field(raw, "runtime"), "machines"));
  const binding = first(field(m, "projects"));
  const linux = field(m, "os") === "linux";
  const form = {
    machine_id: machine,
    label,
    account: field(binding, "user"),
    uid: field(raw, "uid"),
    gid: field(binding, "gid"),
    os: linux ? "linux" : "macos",
    arch: field(m, "arch"),
    host: field(m, "host"),
    port: field(m, "port"),
    mcp_url: field(raw, "mcp_url"),
    ...(field(m, "jump") === undefined
      ? {}
      : {
          jump_host: field(field(m, "jump"), "host"),
          jump_port: field(field(m, "jump"), "port"),
          jump_user: field(field(m, "jump"), "user"),
        }),
    ...(linux && field(binding, "root") === homeWorkRoot(project)
      ? { layout: "home" }
      : {}),
  };
  let generated: ReturnType<typeof workerWizardForm>;
  try {
    generated = workerWizardForm(root, dataDir, project, form);
  } catch {
    return onboardingFail("worker_config_conflict");
  }
  if (generated.config.digest !== config.digest)
    return onboardingFail("worker_config_conflict");
  return form;
}

/** UI supplies data, not YAML, commands, executable paths or a dispatch switch. */
export function workerWizardForm(
  root: string,
  dataDir: string,
  project: string,
  form: Record<string, unknown>,
) {
  const {
    machine_id: machine,
    label,
    account,
    uid,
    gid,
    os,
    arch,
    host,
    port = 22,
    mcp_url,
    layout,
    jump_host,
    jump_port = 22,
    jump_user,
  } = form;
  if (
    Object.keys(form).some(
      (k) =>
        ![
          "machine_id",
          "label",
          "account",
          "uid",
          "gid",
          "os",
          "arch",
          "host",
          "port",
          "mcp_url",
          "layout",
          "jump_host",
          "jump_port",
          "jump_user",
        ].includes(k),
    ) ||
    // C-1025: a relay is all or nothing; its key files are fixed below.
    (jump_host === undefined) !== (jump_user === undefined) ||
    (jump_host === undefined && form.jump_port !== undefined) ||
    (jump_host !== undefined &&
      (typeof jump_host !== "string" ||
        typeof jump_user !== "string" ||
        typeof jump_port !== "number")) ||
    typeof machine !== "string" ||
    typeof label !== "string" ||
    !label.trim() ||
    label.length > 80 ||
    /\p{C}/u.test(label) ||
    typeof account !== "string" ||
    !/^cg_[a-z0-9_]{1,26}$/u.test(account) ||
    ![uid, gid].every(
      (v) =>
        typeof v === "number" &&
        Number.isSafeInteger(v) &&
        v >= 501 &&
        v <= 2147483647,
    ) ||
    (os !== "linux" && os !== "macos" && os !== "darwin") ||
    // C-706: a read-only root (SteamOS) keeps the work root under /home.
    (layout !== undefined && (layout !== "home" || os !== "linux"))
  )
    return onboardingFail("worker_form_invalid");
  workerJournalId(project, machine);
  const mac = os !== "linux",
    home = `${mac ? "/Users" : "/home"}/${account}`,
    work = mac
      ? `/Users/cardigan-workers/${project}`
      : layout === "home"
        ? homeWorkRoot(project)
        : `/srv/cardigan-workers/${project}`;
  const alias = `cg-${onboardingDigest([project, machine]).slice(0, 20)}`;
  const raw = {
    version: 1,
    uid,
    home,
    mcp_url,
    ...(mac
      ? {
          launchd: {
            label: `dev.cardigan.${project}`,
            hc_path: `${home}/.local/bin/hc`,
          },
        }
      : {}),
    runtime: {
      version: 1,
      machines: [
        {
          id: machine,
          os: mac ? "darwin" : "linux",
          arch,
          host,
          port,
          identity_file: join(root, "worker-key"),
          known_hosts_file: join(root, "worker-known-hosts"),
          host_key_alias: machine,
          ...(jump_host === undefined
            ? {}
            : {
                jump: {
                  host: jump_host,
                  port: jump_port,
                  user: jump_user,
                  identity_file: join(root, "worker-jump-key"),
                  known_hosts_file: join(root, "worker-jump-known-hosts"),
                  host_key_alias: `${machine}-jump`,
                },
              }),
          projects: [
            {
              project_id: project,
              user: account,
              gid,
              alias,
              session: "cg",
              root: work,
              path: `${home}/.local/bin:${mac ? "/opt/homebrew/bin" : "/usr/local/bin"}:/usr/bin:/bin:/usr/sbin:/sbin`,
              generation: "initial",
              mcp_url,
              publication: {
                header_max_bytes: 65536,
                file_max_bytes: 1048576,
                batch_max_bytes: 8388608,
                timeout_ms: 30000,
              },
              python: mac ? "/opt/homebrew/bin/python3" : "/usr/bin/python3",
              file_helper: `${work}/libexec/worker-files.py`,
              git_helper: `${work}/libexec/worker-git.py`,
              ...(mac
                ? { retired_launchd_label: `dev.cardigan.${project}` }
                : {}),
            },
          ],
        },
      ],
    },
  };
  const config = parseWorkerOnboarding(raw, dataDir);
  return {
    label,
    raw,
    config,
    commands: targetCommands(
      mac,
      account,
      Number(uid),
      Number(gid),
      home,
      work,
      project,
    ),
  };
}
// Only generated fixed paths, validated dedicated account names and integers reach these templates.
function targetCommands(
  mac: boolean,
  user: string,
  uid: number,
  gid: number,
  home: string,
  work: string,
  project: string,
) {
  const release = workerReleaseRoot(mac, work);
  return {
    account: mac
      ? [
          `users=$(dscl /Search -list /Users UniqueID)`,
          `groups=$(dscl /Search -list /Groups PrimaryGroupID)`,
          `test -n "$users" && test -n "$groups"`,
          `printf '%s\\n' "$users" | awk '$1 == "${user}" || $2 == ${uid} { exit 1 }'`,
          `printf '%s\\n' "$groups" | awk '$1 == "${user}" || $2 == ${gid} { exit 1 }'`,
          `sudo dscl . -create /Groups/${user} PrimaryGroupID ${gid}`,
          `sudo dscl . -create /Users/${user} UniqueID ${uid}`,
          `sudo dscl . -create /Users/${user} PrimaryGroupID ${gid}`,
          `sudo dscl . -create /Users/${user} NFSHomeDirectory ${home}`,
          `sudo dscl . -create /Users/${user} UserShell /bin/sh`,
        ].join(" && ")
      : `sudo groupadd --gid ${gid} ${user} && sudo useradd --uid ${uid} --gid ${gid} --home-dir ${home} --no-create-home --shell /bin/sh ${user}`,
    directories: workerDirectoryCommand(mac, project, user, work),
    // C-595: the attachment tools sit beside the helpers. Always (re)install them so an
    // existing copy with the right bytes but a writable mode or owner is corrected.
    helpers: [
      ...["worker-files.py", "worker-git.py"].map(
        (file) =>
          `sudo test ! -L ${work}/libexec/${file} && (sudo cmp -s ${release}/deploy/${file} ${work}/libexec/${file} || (sudo test ! -e ${work}/libexec/${file} && sudo install -o root -g ${user} -m 0750 ${release}/deploy/${file} ${work}/libexec/${file}))`,
      ),
      `sudo test ! -L ${work}/libexec/agent-tools && sudo install -d -o root -g ${user} -m 0750 ${work}/libexec/agent-tools`,
      ...[
        "agent-tools/download-attachment.mjs",
        "agent-tools/upload-evidence.mjs",
      ].map(
        (file) =>
          `sudo test ! -L ${work}/libexec/${file} && sudo install -o root -g ${user} -m 0750 ${release}/deploy/${file} ${work}/libexec/${file}`,
      ),
    ].join(" && "),
    tools: mac
      ? `codesign --verify --deep --strict -R '=anchor apple generic and identifier "dev.herdr.core" and certificate leaf[subject.OU] = "2W9652Q7QR"' '/Applications/Herdr Core.app' && sudo ln -s '/Applications/Herdr Core.app/Contents/MacOS/herdr-core' ${home}/.local/bin/hc && sudo ln -s '/Applications/Herdr Core.app/Contents/MacOS/herdr-core' ${home}/.local/bin/herdr-core`
      : `sudo /usr/bin/python3 -I - <<'PY'\nimport os, pathlib, platform, runpy\nbinary = runpy.run_path('${release}/deploy/install-agent.py')['payload'](None, platform.machine())\nfor name in ('hc', 'herdr-core'):\n    path = pathlib.Path('${home}/.local/bin') / name\n    if path.exists():\n        if path.is_symlink() or path.read_bytes() != binary: raise SystemExit('installed binary conflict')\n        continue\n    with path.open('xb') as f:\n        os.fchmod(f.fileno(), 0o600)\n        f.write(binary)\n        os.fchown(f.fileno(), 0, ${gid})\n        os.fchmod(f.fileno(), 0o750)\nPY`,
  };
}
