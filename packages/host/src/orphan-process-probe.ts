import { execFile } from "node:child_process";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import {
  agentProcessCommand,
  type ExecutionConfig,
  executionPaths,
} from "@cardigan/runtime-herdr";
import { resourceTarget } from "./run-resource-worker.js";

/**
 * C-927: host-owned inspection of what an Agent session left running on its
 * worker, run there as the project account (never a project file). A process
 * belongs to an Assignment when its cwd, a command-line argument or (Linux)
 * its TMPDIR lies in that Assignment's run directory
 * (`<root>/runs/<project>/<A>`), worktree or build checkout
 * (`<git root>/{worktrees,builds}/<project>/<A>`), or when its environment
 * carries this project and machine's `CARDIGAN_RESOURCE_TARGET` with a
 * `CARDIGAN_RESOURCE_SESSION` of that Assignment. A process with none of
 * these takes its nearest attributed ancestor's (`parent`): a daemon that
 * changed directory still names the session that started it.
 *
 * On Linux the session's CLI is named in the inherited environment
 * (`CARDIGAN_SESSION_PID` / `CARDIGAN_SESSION_BIRTH`, both set by the
 * launcher): when that exact process is gone the session has `exited`, like
 * the C-656 local scope teardown proves with its waiter.
 *
 * `list` reports the candidates: processes of no Assignment in `live`
 * (explicit worktree paths count too) and processes of an exited session.
 * `stop` signals only the named `[pid, start stamp]` pairs that are still
 * candidates under the given `live` set (SIGTERM, then SIGKILL), so a reused
 * PID or a process a live Assignment took over is never signalled. This
 * script, its ancestors (the SSH chain), PID 1 and kernel threads are never
 * candidates.
 */
export const ORPHAN_PROCESS_SCRIPT = String.raw`# cardigan-orphan-processes
import json,os,re,signal,subprocess,sys,time
c=json.loads(sys.argv[1])
MARK='# cardigan-orphan-processes'
ID=r'A-[1-9][0-9]{0,15}'
END=r'(?![A-Za-z0-9._-])'
SESSION=re.compile(r'('+ID+r')\.R-[1-9][0-9]{0,15}')
KEYS=(b'CARDIGAN_RESOURCE_TARGET',b'CARDIGAN_RESOURCE_SESSION',b'CARDIGAN_SESSION_PID',b'CARDIGAN_SESSION_BIRTH',b'TMPDIR')
def base_ok(p):
 return isinstance(p,str) and p.startswith('/') and p!='/' and os.path.normpath(p)==p
bases=[b for b in [c.get('runs')]+list(c.get('trees') or []) if base_ok(b)]
OWN=re.compile('(?:'+'|'.join(re.escape(b) for b in bases)+')/('+ID+')'+END) if bases else None
live=set(); live_paths=[]
for row in c.get('live') or []:
 if isinstance(row,list) and len(row)==2 and isinstance(row[0],str) and re.fullmatch(ID,row[0]):
  live.add(row[0])
  for p in (row[1] if isinstance(row[1],list) else []):
   if base_ok(p): live_paths.append((row[0],re.compile(re.escape(p)+END)))
target=c.get('target') if isinstance(c.get('target'),str) and c.get('target') else None
uid=os.getuid(); me=os.getpid()
def ids(text):
 out=set()
 if not text: return out
 if OWN:
  for m in OWN.finditer(text): out.add(m.group(1))
 for a,r in live_paths:
  if r.search(text): out.add(a)
 return out
def dur(s):
 d=0
 if '-' in s:
  a,s=s.split('-',1); d=int(a)
 t=0.0
 for p in s.split(':'): t=t*60+float(p)
 return d*86400+t
def linux():
 hz=os.sysconf('SC_CLK_TCK')
 with open('/proc/uptime') as f: up=float(f.read().split()[0])
 with open('/proc/sys/kernel/random/boot_id') as f: boot=f.read().strip()
 out={}
 for d in os.listdir('/proc'):
  if not d.isdigit(): continue
  try:
   if os.stat('/proc/'+d).st_uid!=uid: continue
   with open('/proc/%s/stat'%d,'rb') as f: x=f.read(4096).rsplit(b')',1)[1].split()
   if x[0] in (b'Z',b'X'): continue
   with open('/proc/%s/cmdline'%d,'rb') as f: argv=[a.decode('utf-8','replace') for a in f.read(65536).split(b'\0') if a]
   if not argv: continue
   try: cwd=os.readlink('/proc/%s/cwd'%d)
   except OSError: cwd=None
   env={}
   try:
    with open('/proc/%s/environ'%d,'rb') as f:
     for e in f.read(262144).split(b'\0'):
      k,s,v=e.partition(b'=')
      if s and k in KEYS: env[k.decode()]=v.decode('utf-8','replace')
   except OSError:
    pass
   start=int(x[19])
   out[int(d)]=dict(ppid=int(x[1]),started=str(start),age=max(0.0,up-start/hz),cpu=(int(x[11])+int(x[12]))/hz,argv=argv,cwd=cwd,env=env)
  except (OSError,IndexError,ValueError):
   continue
 return out,(boot,uid)
def darwin(cwd=True):
 o=subprocess.run(['/bin/ps','-ww','-U',str(uid),'-o','pid=,ppid=,etime=,time=,lstart=,command='],stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=5,text=True).stdout
 out={}; last=None
 for l in o.splitlines():
  x=l.split()
  if len(x)>=10 and x[0].isdigit() and x[1].isdigit():
   try:
    last=int(x[0])
    out[last]=dict(ppid=int(x[1]),age=dur(x[2]),cpu=dur(x[3]),started=' '.join(x[4:9]),argv=x[9:],cwd=None,env={})
   except ValueError:
    last=None
  elif last in out:
   out[last]['argv'].extend(x)
 try:
  if not cwd: return out,None
  o=subprocess.run(['/usr/sbin/lsof','-w','-a','-u',str(uid),'-d','cwd','-Fpn'],stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=5,text=True).stdout
  pid=None
  for l in o.splitlines():
   if l[:1]=='p' and l[1:].isdigit(): pid=int(l[1:])
   elif l[:1]=='n' and pid in out: out[pid]['cwd']=l[1:]
 except (OSError,subprocess.SubprocessError):
  pass
 return out,None
def snapshot(cwd=True):
 return linux() if sys.platform.startswith('linux') else darwin(cwd)
def session_state(env,snap,boot):
 pid=env.get('CARDIGAN_SESSION_PID',''); birth=env.get('CARDIGAN_SESSION_BIRTH','')
 if boot is None or not pid.isdigit() or birth.count(':')!=2: return None
 b,u,s=birth.split(':')
 if u!=str(boot[1]): return None
 p=snap.get(int(pid))
 if b==boot[0] and p is not None and p['started']==s: return 'alive'
 return 'exited'
def classify(snap,boot):
 skip={me,1}; p=snap.get(me); n=0
 while p is not None and n<64:
  skip.add(p['ppid']); p=snap.get(p['ppid']); n+=1
 own={}
 for pid,p in snap.items():
  if pid in skip or any(a.startswith(MARK) or a==MARK[2:] for a in p['argv']): continue
  owners=set(); via=[]; session=None
  found=ids(p['cwd'])
  if found:
   owners|=found; via.append('cwd')
  found=set()
  for a in p['argv']: found|=ids(a)
  if found:
   owners|=found; via.append('argv')
  env=p['env']; e=set()
  if target and env.get('CARDIGAN_RESOURCE_TARGET')==target:
   m=SESSION.fullmatch(env.get('CARDIGAN_RESOURCE_SESSION',''))
   if m:
    e.add(m.group(1)); session=session_state(env,snap,boot)
  e|=ids(env.get('TMPDIR',''))
  if e:
   owners|=e; via.append('env')
  own[pid]=(owners,via,session)
 rows={}
 for pid,p in snap.items():
  if pid not in own: continue
  owners,via,session=own[pid]
  if not owners:
   q=p['ppid']; n=0
   while q in snap and n<64 and q not in skip:
    if q in own and own[q][0]:
     owners,via,session=set(own[q][0]),['parent'],own[q][2]; break
    q=snap[q]['ppid']; n+=1
  if not owners: continue
  if session=='exited' or not (owners&live):
   name=re.sub(r'[^A-Za-z0-9._+-]','_',os.path.basename(p['argv'][0]))[:32] or '?'
   rows[pid]=[pid,p['started'],int(p['age']),int(p['cpu']),sorted(owners),via,session,p['ppid'],name]
 return rows
def emit(**k):
 print(json.dumps(dict(generation=c.get('generation'),**k)),flush=True)
snap,boot=snapshot()
rows=classify(snap,boot)
if c.get('action')=='list':
 out=sorted(rows.values(),key=lambda r:(-r[3],-r[2],r[0]))[:64]
 emit(found=len(rows),left=0,processes=out)
 sys.exit(0)
if c.get('action')!='stop': sys.exit(2)
want=set()
for x in c.get('pids') or []:
 if isinstance(x,list) and len(x)==2 and isinstance(x[0],int) and isinstance(x[1],str): want.add((x[0],x[1]))
hit=sorted(pid for pid,r in rows.items() if (pid,r[1]) in want)
def remaining(pids):
 s,_=snapshot(False)
 return [p for p in pids if p in s and s[p]['started']==rows[p][1]]
left=hit
for sig,wait in ((signal.SIGTERM,5.0),(signal.SIGKILL,2.0)):
 if not left: break
 for p in left:
  try:
   os.kill(p,sig)
  except OSError:
   pass
 end=time.monotonic()+wait
 while True:
  time.sleep(0.2)
  left=remaining(left)
  if not left or time.monotonic()>=end: break
emit(found=len(hit),left=len(left),stopped=[p for p in hit if p not in left])
`;

export type OrphanVia = "cwd" | "argv" | "env" | "parent";
/** C-927: one process the worker attributes to an Assignment's session. */
export type OrphanProcess = {
  readonly pid: number;
  /** Process start stamp (Linux: clock ticks since boot; macOS: `ps lstart`). */
  readonly started: string;
  readonly age_seconds: number;
  /** User plus system CPU time since the process started. */
  readonly cpu_seconds: number;
  /** Assignments its cwd, arguments, environment or ancestor name. */
  readonly owners: readonly string[];
  readonly via: readonly OrphanVia[];
  /** Linux: whether the session CLI named in its environment still runs. */
  readonly session?: "alive" | "exited";
  readonly ppid: number;
  /** Executable base name (sanitised, at most 32 characters). */
  readonly name: string;
};
export type OrphanProbeContext = {
  action: "list" | "stop";
  project: string;
  machine: string;
  generation: string;
  /** Assignments that are not released, with a worktree path off the usual layout. */
  live: readonly { readonly id: string; readonly worktree?: string }[];
  /** stop: the processes (PID and start stamp from `list`) to stop. */
  pids?: readonly (readonly [number, string])[];
};
export type OrphanProbeResult = {
  readonly target: string;
  readonly found: number;
  readonly left: number;
  /** list: the candidates, most CPU first (at most 64). */
  readonly processes?: readonly OrphanProcess[];
  /** stop: PIDs that are gone. */
  readonly stopped?: readonly number[];
};
/** Undefined means the target or its answer could not be established. */
export type OrphanProbe = (
  context: OrphanProbeContext,
  expectedTarget?: string,
) => Promise<OrphanProbeResult | undefined>;

/** Where this project's Assignment directories live on the target. */
export function orphanRoots(config: ExecutionConfig, project: string) {
  const paths = executionPaths(config, project, "A-1");
  return {
    runs: dirname(paths.runDir),
    trees: [
      join(paths.worktreesRoot, project),
      join(paths.buildsRoot, project),
    ],
  };
}

async function runScript(
  config: ExecutionConfig,
  args: readonly string[],
): Promise<string> {
  const argv = ["/usr/bin/python3", ...args];
  const cmd =
    config.mode === "agent-ssh"
      ? await agentProcessCommand(config, argv)
      : { file: "/usr/bin/python3", args: argv.slice(1) };
  const { stdout } = await promisify(execFile)(cmd.file, cmd.args, {
    cwd: "/",
    env: { PATH: "/usr/bin:/bin" },
    // A stop waits up to 7 s for the signalled processes.
    timeout: 20_000,
    killSignal: "SIGKILL",
    maxBuffer: 256 * 1024,
  });
  return stdout;
}

const ASSIGNMENT = /^A-[1-9][0-9]{0,15}$/u;
const count = (v: unknown) =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : undefined;
const VIA = new Set(["cwd", "argv", "env", "parent"]);
function orphanRows(value: unknown): OrphanProcess[] | undefined {
  if (!Array.isArray(value) || value.length > 64) return undefined;
  const rows: OrphanProcess[] = [];
  for (const v of value) {
    if (!Array.isArray(v) || v.length !== 9) return undefined;
    const [pid, started, age, cpu, owners, via, session, ppid, name] =
      v as unknown[];
    if (
      count(pid) === undefined ||
      (pid as number) < 2 ||
      typeof started !== "string" ||
      !/^[A-Za-z0-9: ]{1,40}$/u.test(started) ||
      count(age) === undefined ||
      count(cpu) === undefined ||
      !Array.isArray(owners) ||
      owners.length === 0 ||
      owners.length > 16 ||
      !owners.every((o) => typeof o === "string" && ASSIGNMENT.test(o)) ||
      !Array.isArray(via) ||
      via.length === 0 ||
      !via.every((x) => typeof x === "string" && VIA.has(x)) ||
      (session !== null && session !== "alive" && session !== "exited") ||
      count(ppid) === undefined ||
      typeof name !== "string" ||
      !/^[A-Za-z0-9._+?-]{1,32}$/u.test(name)
    )
      return undefined;
    rows.push({
      pid: pid as number,
      started,
      age_seconds: age as number,
      cpu_seconds: cpu as number,
      owners: owners as string[],
      via: via as OrphanVia[],
      ...(session === null ? {} : { session }),
      ppid: ppid as number,
      name,
    });
  }
  return rows;
}

export function orphanTargetProbe(
  resolve: (
    context: { project: string; machine: string },
    expectedTarget?: string,
  ) => Promise<{ config: ExecutionConfig; target: string } | undefined>,
  run: typeof runScript = runScript,
): OrphanProbe {
  return async (context, expectedTarget) => {
    try {
      const resolved = await resolve(context, expectedTarget);
      if (!resolved) return undefined;
      const { config } = resolved;
      const request = {
        action: context.action,
        generation: context.generation,
        ...orphanRoots(config, context.project),
        target: resourceTarget(context.project, context.machine, config),
        live: context.live
          .filter((a) => ASSIGNMENT.test(a.id))
          .map((a) => [a.id, a.worktree ? [a.worktree] : []]),
        ...(context.pids ? { pids: context.pids } : {}),
      };
      const stdout = await run(config, [
        "-I",
        "-B",
        "-c",
        ORPHAN_PROCESS_SCRIPT,
        JSON.stringify(request),
      ]);
      const row = JSON.parse(stdout.trim()) as Record<string, unknown>;
      const found = count(row.found),
        left = count(row.left);
      if (
        found === undefined ||
        left === undefined ||
        row.generation !== context.generation
      )
        return undefined;
      if (context.action === "list") {
        const processes = orphanRows(row.processes);
        return processes
          ? { target: resolved.target, found, left, processes }
          : undefined;
      }
      const stopped = row.stopped;
      if (
        !Array.isArray(stopped) ||
        !stopped.every((p) => count(p) !== undefined)
      )
        return undefined;
      return {
        target: resolved.target,
        found,
        left,
        stopped: stopped as number[],
      };
    } catch {
      return undefined;
    }
  };
}
