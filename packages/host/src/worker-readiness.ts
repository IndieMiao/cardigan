import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  agentProcessCommand,
  type ExecutionConfig,
  isHcVersionCompatible,
} from "@cardigan/runtime-herdr";

import {
  digestMismatch,
  gitHelperMismatch,
  gitHelpers,
  helpers,
  minimumWorkerPublicationProtocol,
  protocolMismatch,
  workerHelperDigests,
  workerUsageProtocol,
} from "./worker-helper-release.js";
import {
  type JumpFailure,
  type JumpProbeRunner,
  probeWorkerJump,
} from "./worker-jump.js";

type Worker = Extract<ExecutionConfig, { mode: "agent-ssh" }>;
export type WorkerReadinessFailure =
  | "worker_unreachable"
  | JumpFailure
  | "hc_version"
  | "worker_directories"
  | "worker_helpers"
  | typeof digestMismatch
  | ReturnType<typeof gitHelperMismatch>
  | ReturnType<typeof protocolMismatch>;

/** Fixed, read-only probe. No project code, credentials or raw diagnostics are returned. */
export const workerReadinessScript = `
import hashlib,importlib.util,json,os,pathlib,platform,pwd,stat,subprocess,sys
r=json.loads(sys.argv[1])
failures=[]
protocol=None
matching=None
mismatched=None
def require(value):
    if not value: raise ValueError()
def protected(path):
    # Never import a helper from a worker-writable namespace.
    p=pathlib.Path(path)
    for parent in [p,*p.parents]:
        s=parent.lstat()
        require(not stat.S_ISLNK(s.st_mode) and s.st_uid==0 and not s.st_mode & 0o022)
    require(p.is_file())
def module(path,name):
    protected(path)
    protected(str(pathlib.Path(path).with_name('worker-primitives.py')))
    spec=importlib.util.spec_from_file_location(name,path)
    m=importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    return m
try:
    paths=(('worker-files.py',r['file_helper']),('worker-git.py',r['git_helper']),
        ('worker-primitives.py',pathlib.Path(r['git_helper']).with_name('worker-primitives.py')),
        ('worker-primitives.py',pathlib.Path(r['file_helper']).with_name('worker-primitives.py')))
    # Unknown (unsafe/unreadable) is not evidence of an installed release mismatch.
    for _,path in paths: protected(path)
    mismatched=sorted({name for name,path in paths if hashlib.sha256(pathlib.Path(path).read_bytes()).hexdigest()!=r['digests'][name]})
    matching=not mismatched
    files=module(r['file_helper'],'worker_files')
    protocol=getattr(files, 'PUBLICATION_PROTOCOL', 1)
    git=module(r['git_helper'],'worker_git')
    require(callable(git.Workspace) and callable(git.check_layout) and callable(files.namespace))
    native=git.native
    require(subprocess.run(['git','--version'],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=5).returncode==0)
except Exception:
    failures.append('worker_helpers')
try:
    uid,gid=os.getuid(),os.getgid()
    require(uid>0 and gid==r['gid'] and os.geteuid()==uid and os.getegid()==gid)
    if platform.system() == 'Darwin':
        account=pwd.getpwuid(uid)
        native.isolation_groups(account, native.process_groups())
        for path in {account.pw_dir, r['root'], os.path.dirname(r['git_helper']), os.path.dirname(r['file_helper'])}:
            native.macos_check_directory(path)
    else:
        require(set(native.process_groups()) <= {gid})
    root=r['root']
    os.close(native.isolation_directory(root,0,gid,0o750,True))
    os.close(git.check_layout(root,r['project']))
    for kind in ['runs']:
        os.close(native.isolation_directory(root+'/'+kind,0,gid,0o750,True))
        os.close(native.isolation_directory(root+'/'+kind+'/'+r['project'],uid,gid,0o700,True))
    for kind in ['cache','generated','evidence','temporary']:
        os.close(native.isolation_directory(root+'/'+kind,uid,gid,0o700,True))
    os.close(native.isolation_directory(root+'/locks',0,gid,0o750,True))
    lock=pathlib.Path(root+'/locks/git.lock').lstat()
    require(stat.S_ISREG(lock.st_mode) and lock.st_uid==0 and lock.st_gid==gid and stat.S_IMODE(lock.st_mode)==0o660 and lock.st_nlink==1)
except Exception:
    failures.append('worker_directories')
version=None
try:
    version=subprocess.check_output(['hc','--version'],stderr=subprocess.DEVNULL,timeout=5).decode().strip()
except Exception: pass
print(json.dumps(dict(failures=failures,version=version,protocol=protocol,matching=matching,mismatched=mismatched)))
`;

/**
 * C-666: which admitted release each binding (target fingerprint) ran at its
 * latest readiness probe in this process. "previous" is a protocol-2 helper,
 * before the usage report: it launches, but its usage report is skipped.
 */
const releases = new Map<string, "current" | "previous">();
export function observedHelperRelease(
  fingerprint: string | undefined,
): "current" | "previous" | undefined {
  return fingerprint === undefined ? undefined : releases.get(fingerprint);
}

/**
 * C-997: the Git helpers (worker-git.py, worker-primitives.py) each binding's
 * latest readiness probe in this process found different from the deployed
 * release, so a failed fetch can name the stale helper as its cause.
 */
const staleGit = new Map<string, readonly string[]>();
export function observedStaleGitHelpers(
  fingerprint: string | undefined,
): readonly string[] {
  return (fingerprint !== undefined && staleGit.get(fingerprint)) || [];
}

export async function workerReadiness(
  execution: Worker,
  options: { readonly jumpProbe?: JumpProbeRunner } = {},
): Promise<readonly WorkerReadinessFailure[]> {
  const fingerprint = execution.target?.fingerprint;
  if (fingerprint !== undefined) {
    releases.delete(fingerprint);
    staleGit.delete(fingerprint);
  }
  if (!execution.gitHelper || !execution.fileHelper || !execution.target)
    return ["worker_helpers"];
  try {
    const command = await agentProcessCommand(execution, [
      execution.gitHelper.python,
      "-I",
      "-B",
      "-c",
      workerReadinessScript,
      JSON.stringify({
        digests: workerHelperDigests(),
        root: execution.agentRoot,
        gid: execution.gid,
        project: execution.target.project_id,
        git_helper: execution.gitHelper.path,
        file_helper: execution.fileHelper.path,
      }),
    ]);
    const { stdout } = await promisify(execFile)(command.file, command.args, {
      timeout: execution.publication?.timeout_ms ?? 10000,
      killSignal: "SIGKILL",
      maxBuffer: 65536,
    });
    const result = JSON.parse(stdout) as {
      protocol: unknown;
      matching: unknown;
      mismatched?: unknown;
      failures: unknown;
      version: unknown;
    };
    if (
      !Array.isArray(result.failures) ||
      result.failures.some(
        (v) => !["worker_helpers", "worker_directories"].includes(v),
      )
    )
      return ["worker_unreachable"];
    const version =
      typeof result.version === "string"
        ? /^hc (\S+)$/u.exec(result.version)?.[1]
        : undefined;
    const blockers = result.failures as WorkerReadinessFailure[];
    const { protocol } = result;
    const protocolKnown =
      typeof protocol === "number" &&
      Number.isSafeInteger(protocol) &&
      protocol >= 1;
    if (
      (!protocolKnown || typeof result.matching !== "boolean") &&
      !blockers.includes("worker_helpers")
    )
      blockers.push("worker_helpers");
    // C-666: protocol 2 is still admitted. Its digest differs from the
    // deployed release, which is only a warning (C-608) and upgrades it; its
    // usage report is skipped.
    // C-997: name the drifted files. An unreadable list is treated as every
    // file drifted: it may never hide a stale Git helper.
    const known = new Set<string>(helpers);
    const drifted =
      result.matching !== false
        ? []
        : Array.isArray(result.mismatched) &&
            result.mismatched.length > 0 &&
            result.mismatched.every(
              (n) => typeof n === "string" && known.has(n),
            )
          ? (result.mismatched as string[])
          : [...helpers];
    const git = gitHelpers.filter((n) => drifted.includes(n));
    if (fingerprint !== undefined && git.length) staleGit.set(fingerprint, git);
    if (protocolKnown && protocol < minimumWorkerPublicationProtocol)
      blockers.unshift(protocolMismatch(protocol));
    else if (git.length) blockers.unshift(gitHelperMismatch(git));
    else if (result.matching === false) blockers.unshift(digestMismatch);
    if (
      fingerprint !== undefined &&
      protocolKnown &&
      protocol >= minimumWorkerPublicationProtocol &&
      !blockers.includes("worker_helpers")
    )
      releases.set(
        fingerprint,
        protocol < workerUsageProtocol ? "previous" : "current",
      );
    return [
      ...blockers,
      ...(isHcVersionCompatible(version) ? [] : ["hc_version" as const]),
    ];
  } catch {
    // C-1025: through a relay, name a broken relay leg instead of the worker.
    if (execution.jump) {
      const jump = await (options.jumpProbe ?? probeWorkerJump)(execution);
      if (!jump.ok) return [jump.code];
    }
    return ["worker_unreachable"];
  }
}
