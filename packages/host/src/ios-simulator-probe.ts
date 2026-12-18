import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  agentProcessCommand,
  type ExecutionConfig,
} from "@cardigan/runtime-herdr";

/**
 * C-1029: host-owned inspection and shutdown of iOS simulators on a macOS
 * worker, run there as the project account through the pinned target (like
 * the C-679 adb cleanup and the C-927 orphan inspection), never a project
 * file. `simctl` only sees the account's own device set, so another
 * account's simulators are out of reach by construction.
 *
 * `list` reports the booted devices with how long ago they booted (the
 * elapsed time of the device's `launchd_sim`, so no clock is compared across
 * machines) and, when `created_within` is given, also the devices of any
 * state created within that many seconds (the age of the device directory).
 *
 * `stop` takes `[udid, boot age when listed, delete]`: a booted device is
 * shut down only if it is still the same boot (its boot age did not go
 * back), then deleted when asked. Every device gets one outcome. Not macOS
 * (or no Xcode): `supported: false`.
 */
export const IOS_SIMULATOR_SCRIPT = String.raw`# cardigan-ios-simulators
import json,os,pwd,re,subprocess,sys,time
c=json.loads(sys.argv[1])
gen=c.get('generation') if isinstance(c.get('generation'),str) else None
UDID=r'[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}'
def done(o):
 o['generation']=gen
 sys.stdout.write(json.dumps(o))
 sys.exit(0)
if sys.platform!='darwin' or not os.path.exists('/usr/bin/xcrun'): done({'supported':False,'devices':[],'results':[]})
pw=pwd.getpwuid(os.getuid())
ENV={'PATH':'/usr/bin:/bin:/usr/sbin:/sbin','HOME':pw.pw_dir,'USER':pw.pw_name,'LOGNAME':pw.pw_name}
ROOT=os.path.join(pw.pw_dir,'Library','Developer','CoreSimulator','Devices')
START=time.monotonic(); DEADLINE=45.0
def left():
 return DEADLINE-(time.monotonic()-START)
def run(argv,timeout):
 t=min(timeout,left())
 if t<=1: raise TimeoutError()
 return subprocess.run(argv,env=ENV,cwd='/',stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=t)
def dur(s):
 d=0
 if '-' in s:
  a,s=s.split('-',1); d=int(a)
 t=0.0
 for p in s.split(':'): t=t*60+float(p)
 return int(d*86400+t)
def boots():
 p=run(['/bin/ps','-axo','uid=,etime=,command='],10)
 if p.returncode!=0: sys.exit(3)
 out={}
 me=str(os.getuid())
 for line in p.stdout.decode('utf-8','replace').splitlines():
  f=line.split(None,2)
  if len(f)<3 or f[0]!=me or 'launchd_sim' not in f[2]: continue
  m=re.search('/Devices/('+UDID+')/',f[2])
  if not m: continue
  try: age=dur(f[1])
  except ValueError: continue
  u=m.group(1)
  out[u]=min(age,out.get(u,age))
 return out
def devices():
 p=run(['/usr/bin/xcrun','simctl','list','-j','devices'],20)
 if p.returncode!=0: sys.exit(3)
 data=json.loads(p.stdout)
 out={}
 for rows in (data.get('devices') or {}).values():
  for d in rows or []:
   u=d.get('udid')
   if not isinstance(u,str) or not re.fullmatch(UDID,u): continue
   name=re.sub(r'[^A-Za-z0-9 ._()-]','',str(d.get('name') or ''))[:64] or '?'
   out[u]={'name':name,'booted':d.get('state') in ('Booted','Booting')}
 return out
def created(u):
 try: return max(0,int(time.time()-os.stat(os.path.join(ROOT,u)).st_birthtime))
 except (OSError,AttributeError): return None
a=c.get('action')
if a=='list':
 devs=devices(); ages=boots(); within=c.get('created_within')
 rows=[]
 for u,d in sorted(devs.items()):
  cr=created(u)
  if not d['booted'] and not (isinstance(within,int) and cr is not None and cr<=within): continue
  rows.append([u,d['name'],'booted' if d['booted'] else 'shutdown',ages.get(u) if d['booted'] else None,cr])
 done({'supported':True,'devices':rows[:64],'results':[]})
if a!='stop': sys.exit(2)
want=[]
for w in c.get('devices') or []:
 if isinstance(w,list) and len(w)==3 and isinstance(w[0],str) and re.fullmatch(UDID,w[0]) and (w[1] is None or isinstance(w[1],int)) and isinstance(w[2],bool) and w[0] not in [x[0] for x in want]:
  want.append(w)
want=want[:32]
devs=devices(); ages=boots(); res={}
for u,age,delete in want:
 d=devs.get(u)
 if not d: res[u]='absent'; continue
 if d['booted']:
  now=ages.get(u)
  if age is not None and now is not None and now+2<age: res[u]='rebooted'; continue
  try: run(['/usr/bin/xcrun','simctl','shutdown',u],30)
  except (TimeoutError,subprocess.TimeoutExpired): res[u]='timeout'
try: after=devices()
except (TimeoutError,subprocess.TimeoutExpired): after=None
for u,age,delete in want:
 if u in res: continue
 if after is None: res[u]='timeout'; continue
 d=after.get(u)
 if not d: res[u]='absent'; continue
 if d['booted']: res[u]='failed'; continue
 res[u]=('shutdown' if devs[u]['booted'] else 'not_booted')
 if delete:
  try: run(['/usr/bin/xcrun','simctl','delete',u],30); res[u]='delete'
  except (TimeoutError,subprocess.TimeoutExpired): res[u]='timeout'
if any(v=='delete' for v in res.values()):
 try: gone=devices()
 except (TimeoutError,subprocess.TimeoutExpired): gone=None
 for u in list(res):
  if res[u]=='delete': res[u]='timeout' if gone is None else ('failed' if u in gone else 'deleted')
done({'supported':True,'devices':[],'results':[[w[0],res[w[0]]] for w in want]})
`;

export const IOS_SIMULATOR_OUTCOMES = [
  "shutdown",
  "deleted",
  "not_booted",
  "absent",
  "rebooted",
  "failed",
  "timeout",
] as const;
/**
 * `shutdown`: was booted, now shut down. `deleted`: shut down (if it was
 * booted) and deleted. `not_booted`: was already shut down. `absent`: not in
 * the account's device set. `rebooted`: booted again since listed, left
 * alone. `failed` / `timeout`: still booted or still present.
 */
export type IosSimulatorOutcome = (typeof IOS_SIMULATOR_OUTCOMES)[number];
export const iosSimulatorStopped = (o: IosSimulatorOutcome) =>
  o !== "failed" && o !== "timeout";

export interface IosSimulatorDevice {
  readonly udid: string;
  readonly name: string;
  readonly state: "booted" | "shutdown";
  /** Seconds since its boot, from its `launchd_sim`; absent if unknown. */
  readonly boot_age_seconds?: number;
  /** Seconds since the device was created; absent if unknown. */
  readonly created_age_seconds?: number;
}
export type IosSimulatorProbeContext = {
  readonly project: string;
  readonly machine: string;
  readonly generation: string;
} & (
  | {
      readonly action: "list";
      /** Also list devices of any state created within this many seconds. */
      readonly created_within?: number;
    }
  | {
      readonly action: "stop";
      readonly devices: readonly (readonly [
        udid: string,
        bootAge: number | null,
        remove: boolean,
      ])[];
    }
);
export interface IosSimulatorProbeResult {
  readonly target: string;
  /** False when the worker is not macOS or has no Xcode. */
  readonly supported: boolean;
  readonly devices: readonly IosSimulatorDevice[];
  readonly results: readonly {
    readonly udid: string;
    readonly outcome: IosSimulatorOutcome;
  }[];
}
export type IosSimulatorProbe = (
  context: IosSimulatorProbeContext,
  expectedTarget?: string,
) => Promise<IosSimulatorProbeResult | undefined>;

export const UDID =
  /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/u;
const count = (v: unknown) =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : undefined;

function deviceRows(value: unknown): IosSimulatorDevice[] | undefined {
  if (!Array.isArray(value) || value.length > 64) return undefined;
  const rows: IosSimulatorDevice[] = [];
  for (const v of value) {
    if (!Array.isArray(v) || v.length !== 5) return undefined;
    const [udid, name, state, boot, created] = v as unknown[];
    if (
      typeof udid !== "string" ||
      !UDID.test(udid) ||
      typeof name !== "string" ||
      !/^[A-Za-z0-9 ._()?-]{1,64}$/u.test(name) ||
      (state !== "booted" && state !== "shutdown") ||
      (boot !== null && count(boot) === undefined) ||
      (created !== null && count(created) === undefined)
    )
      return undefined;
    rows.push({
      udid,
      name,
      state,
      ...(boot === null ? {} : { boot_age_seconds: boot as number }),
      ...(created === null ? {} : { created_age_seconds: created as number }),
    });
  }
  return rows;
}
function resultRows(value: unknown): IosSimulatorProbeResult["results"] {
  if (!Array.isArray(value) || value.length > 32) throw new Error("results");
  return value.map((v) => {
    if (
      !Array.isArray(v) ||
      v.length !== 2 ||
      typeof v[0] !== "string" ||
      !UDID.test(v[0]) ||
      !(IOS_SIMULATOR_OUTCOMES as readonly unknown[]).includes(v[1])
    )
      throw new Error("results");
    return { udid: v[0], outcome: v[1] as IosSimulatorOutcome };
  });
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
    // The script stops itself at 45 s; simctl shutdown takes a few seconds.
    timeout: 60_000,
    killSignal: "SIGKILL",
    maxBuffer: 64 * 1024,
  });
  return stdout;
}

export function iosSimulatorTargetProbe(
  resolve: (
    context: { project: string; machine: string },
    expectedTarget?: string,
  ) => Promise<{ config: ExecutionConfig; target: string } | undefined>,
  run: typeof runScript = runScript,
): IosSimulatorProbe {
  return async (context, expectedTarget) => {
    try {
      const resolved = await resolve(context, expectedTarget);
      if (!resolved) return undefined;
      const request =
        context.action === "list"
          ? {
              action: "list",
              generation: context.generation,
              ...(context.created_within === undefined
                ? {}
                : { created_within: Math.ceil(context.created_within) }),
            }
          : {
              action: "stop",
              generation: context.generation,
              devices: context.devices.map(([u, age, remove]) => [
                u,
                age === null ? null : Math.floor(age),
                remove,
              ]),
            };
      const stdout = await run(resolved.config, [
        "-I",
        "-B",
        "-c",
        IOS_SIMULATOR_SCRIPT,
        JSON.stringify(request),
      ]);
      const row = JSON.parse(stdout.trim()) as Record<string, unknown>;
      if (row.generation !== context.generation) return undefined;
      if (row.supported === false)
        return {
          target: resolved.target,
          supported: false,
          devices: [],
          results: [],
        };
      if (row.supported !== true) return undefined;
      const devices = deviceRows(row.devices);
      if (!devices) return undefined;
      return {
        target: resolved.target,
        supported: true,
        devices,
        results: resultRows(row.results),
      };
    } catch {
      return undefined;
    }
  };
}
