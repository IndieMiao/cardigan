import {
  DEVICE_ID_PATTERN,
  type DeviceObservation,
  type DeviceSessionContext,
  MAX_DEVICES_PER_PROVIDER,
  normalizeDeviceInventory,
} from "@cardigan/domain";
import type {
  HolderOwner,
  HostDeviceProvider,
} from "./device-provider-host.js";
import { USB_OWNER_PY } from "./usb-owner-script.js";

/**
 * C-813: the first device provider: USB Android devices seen by adb.
 *
 * USB devices can be held by only one adb server at a time. A device is
 * therefore only handed to the Run's **own** adb server (its C-679 adb slot):
 * the provider requires the machine's `adb_slots` to include `android.device`,
 * other slot Runs on such a machine get `ADB_USB=0` so their servers never
 * claim USB, and a device lease is released only after the holder's slot
 * (its adb server) has been closed.
 */
export const ANDROID_DEVICE_TYPE = "android.device";

/**
 * Runs as the project account on the worker, inside the capability probe
 * wrapper (time and output bounded there; the wrapper kills the process group
 * on exit). It starts a throw-away `adb server nodaemon` on a free loopback
 * port with emulator and mDNS discovery off, talks to it with the adb host
 * protocol directly (an adb client would start a lasting daemon if the server
 * died), reads `ro.product.model` / `ro.build.version.release` from authorized
 * devices, then stops the server. The account's long-lived adb servers, the
 * worker environment's pinned port and devices another server holds are left
 * alone. Prints `{"devices": [...]}`; exits non-zero when no server came up.
 *
 * C-841: with one serial as argv (never code) the server is started with
 * `--one-device <serial>`: it claims only that device, so a presence check
 * never takes another device (one a Run holds or is about to start its own
 * server for) and lists only that serial.
 */
export const ANDROID_DEVICE_PROBE_SCRIPT = `import json,os,socket,subprocess,sys,time
deadline=time.monotonic()+8.0
env=dict(os.environ,ADB_MDNS='0',ADB_EMU='0',ADB_MDNS_AUTO_CONNECT='0')
for k in ('ANDROID_SERIAL','ADB_SERVER_SOCKET','ANDROID_ADB_SERVER_ADDRESS','ANDROID_ADB_SERVER_PORT','ADB_USB'): env.pop(k,None)
s=socket.socket(); s.bind(('127.0.0.1',0)); port=s.getsockname()[1]; s.close()
def left(): return deadline-time.monotonic()
def recvn(c,n):
 b=b''
 while len(b)<n:
  d=c.recv(n-len(b))
  if not d: raise OSError()
  b+=d
 return b
def send(c,p): c.sendall(b'%04x'%len(p)+p)
def connect():
 c=socket.create_connection(('127.0.0.1',port),max(0.1,min(1.0,left()))); c.settimeout(max(0.1,min(2.0,left()))); return c
def devices():
 try:
  c=connect()
 except OSError:
  return None
 try:
  send(c,b'host:devices-l')
  if recvn(c,4)!=b'OKAY': return None
  return recvn(c,int(recvn(c,4),16)).decode('utf-8','replace')
 except (OSError,ValueError):
  return None
 finally:
  c.close()
def props(serial):
 try:
  c=connect()
 except OSError:
  return None
 try:
  send(c,b'host:transport:'+serial.encode())
  if recvn(c,4)!=b'OKAY': return None
  send(c,b'shell:getprop ro.product.model;getprop ro.build.version.release')
  if recvn(c,4)!=b'OKAY': return None
  out=b''
  while len(out)<4096:
   d=c.recv(4096)
   if not d: break
   out+=d
  lines=[l.strip() for l in out.decode('utf-8','replace').splitlines()]
  return lines if len(lines)>=2 else None
 except OSError:
  return None
 finally:
  c.close()
one=sys.argv[1:2]
server=subprocess.Popen(['adb','-P',str(port)]+(['--one-device',one[0]] if one else [])+['server','nodaemon'],stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,env=env)
try:
 listing=None
 while listing is None and left()>3 and server.poll() is None:
  time.sleep(0.2); listing=devices()
 if listing is None: sys.exit(1)
 settle=time.monotonic()+1.5
 while left()>3:
  rows=[l.split() for l in listing.splitlines() if l.strip()]
  if time.monotonic()>=settle and not any(len(r)>1 and r[1] in ('connecting','authorizing') for r in rows): break
  time.sleep(0.5); listing=devices() or listing
 found=[]
 for r in [l.split() for l in listing.splitlines() if l.strip()][:${MAX_DEVICES_PER_PROVIDER}]:
  if len(r)<2 or r[0].startswith('emulator-') or (one and r[0]!=one[0]): continue
  d=dict(serial=r[0],state=r[1])
  info=dict(p.split(':',1) for p in r[2:] if ':' in p)
  if info.get('model'): d['model']=info['model']
  if r[1]=='device':
   p=props(r[0])
   if p:
    d['model']=p[0] or d.get('model','')
    d['android']=p[1]
  found.append(d)
 print(json.dumps(dict(devices=found)),flush=True)
finally:
 try:
  c=connect(); send(c,b'host:kill'); c.close()
 except OSError:
  pass
 try:
  server.wait(timeout=max(0.1,min(1.0,left()+1)))
 except subprocess.TimeoutExpired:
  server.kill(); server.wait()
`;

export const ANDROID_DEVICE_PROBE_COMMAND = [
  "python3",
  "-I",
  "-B",
  "-c",
  ANDROID_DEVICE_PROBE_SCRIPT,
] as const;

/**
 * C-817: the fixed initialization a person's enable runs, as the project
 * account, inside the same capability probe wrapper as the listing. It
 * starts the same kind of throw-away adb server, waits for the one serial
 * given as argv (never as code), then only changes three test settings and
 * reads two values: stay awake on power, all animation scales off, lock
 * screen off (`locksettings` refuses when a lock credential is set, so a
 * person's PIN is never removed). No package is installed or removed, no
 * reset, reboot or file transfer. Prints one JSON line with a fixed
 * `result`; a failed step is named only by its key.
 */
export const ANDROID_DEVICE_INIT_STEPS = [
  {
    key: "stay_awake",
    title: "插电常亮",
    hint: "在设备的开发者选项里手动打开“不锁定屏幕”（插电时屏幕常亮）后重试",
  },
  {
    key: "animations",
    title: "关闭动画",
    hint: "在开发者选项里把窗口、过渡、动画程序三项缩放手动设为“关闭”后重试",
  },
  {
    key: "lock_screen",
    title: "关闭锁屏",
    hint: "设备设了锁屏密码时不能自动关闭：先在设备上把锁屏方式改为“无”，再重试",
  },
] as const;

export const ANDROID_DEVICE_INIT_SCRIPT = `import json,os,socket,subprocess,sys,time
serial=sys.argv[1].encode()
deadline=time.monotonic()+8.5
env=dict(os.environ,ADB_MDNS='0',ADB_EMU='0',ADB_MDNS_AUTO_CONNECT='0')
for k in ('ANDROID_SERIAL','ADB_SERVER_SOCKET','ANDROID_ADB_SERVER_ADDRESS','ANDROID_ADB_SERVER_PORT','ADB_USB'): env.pop(k,None)
s=socket.socket(); s.bind(('127.0.0.1',0)); port=s.getsockname()[1]; s.close()
def left(): return deadline-time.monotonic()
def recvn(c,n):
 b=b''
 while len(b)<n:
  d=c.recv(n-len(b))
  if not d: raise OSError()
  b+=d
 return b
def send(c,p): c.sendall(b'%04x'%len(p)+p)
def connect():
 c=socket.create_connection(('127.0.0.1',port),max(0.1,min(1.0,left()))); c.settimeout(max(0.1,min(3.0,left()))); return c
def state():
 try:
  c=connect()
 except OSError:
  return None
 try:
  send(c,b'host:devices')
  if recvn(c,4)!=b'OKAY': return None
  for l in recvn(c,int(recvn(c,4),16)).decode('utf-8','replace').splitlines():
   r=l.split()
   if len(r)>1 and r[0].encode()==serial: return r[1]
  return ''
 except (OSError,ValueError):
  return None
 finally:
  c.close()
def shell(cmd):
 try:
  c=connect()
 except OSError:
  return None
 try:
  send(c,b'host:transport:'+serial)
  if recvn(c,4)!=b'OKAY': return None
  send(c,b'shell:'+cmd.encode())
  if recvn(c,4)!=b'OKAY': return None
  out=b''
  while len(out)<8192:
   d=c.recv(4096)
   if not d: break
   out+=d
  return out.decode('utf-8','replace').split()
 except OSError:
  return None
 finally:
  c.close()
def zero(v):
 try: return float(v)==0
 except ValueError: return False
STEPS=(
 ('stay_awake','settings put global stay_on_while_plugged_in 7;settings get global stay_on_while_plugged_in',lambda o:o[-1:]==['7']),
 ('animations',';'.join('settings put global %s 0'%k for k in ('window_animation_scale','transition_animation_scale','animator_duration_scale'))+';'+';'.join('settings get global %s'%k for k in ('window_animation_scale','transition_animation_scale','animator_duration_scale')),lambda o:len(o)>=3 and all(zero(v) for v in o[-3:])),
 ('lock_screen','locksettings set-disabled true;locksettings get-disabled',lambda o:o[-1:]==['true']),
)
def report(**v): print(json.dumps(v),flush=True)
server=subprocess.Popen(['adb','-P',str(port),'server','nodaemon'],stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,env=env)
try:
 seen=None
 while seen is None and left()>4 and server.poll() is None:
  time.sleep(0.2); seen=state()
 if seen is None: sys.exit(1)
 settle=time.monotonic()+2.0
 while left()>4 and seen!='device' and (time.monotonic()<settle or seen in ('connecting','authorizing')):
  time.sleep(0.3); n=state(); seen=seen if n is None else n
 if seen=='unauthorized': report(result='unauthorized')
 elif seen!='device': report(result='not_found')
 else:
  for key,cmd,ok in STEPS:
   out=shell(cmd)
   if out is None or not ok(out):
    report(result='failed',step=key); break
  else:
   info=shell('wm size;getprop ro.build.version.release') or []
   size=[w for w in info if 'x' in w and w.replace('x','').isdigit()]
   report(result='ok',resolution=size[0] if size else '',version=info[-1] if info else '')
finally:
 try:
  c=connect(); send(c,b'host:kill'); c.close()
 except OSError:
  pass
 try:
  server.wait(timeout=max(0.1,min(1.0,left()+1)))
 except subprocess.TimeoutExpired:
  server.kill(); server.wait()
`;

export const ANDROID_DEVICE_INIT_COMMAND = [
  "python3",
  "-I",
  "-B",
  "-c",
  ANDROID_DEVICE_INIT_SCRIPT,
] as const;

/**
 * C-833: which of the given loopback adb server ports lists the serial
 * (argv, never code). Only the adb host protocol's `host:devices` is sent:
 * nothing is started, stopped or claimed. Prints `{"port": <port>|null}`.
 *
 * C-974: also `owner`, the adb process the operating system's USB registry
 * names as the device's exclusive holder (any port, any account):
 * `[pid, account, own, port|null, session|null]`, or null.
 */
export const ANDROID_DEVICE_HOLDER_SCRIPT = `import json,os,plistlib,pwd,re,socket,subprocess,sys
serial=sys.argv[1]
ports=[p for p in json.loads(sys.argv[2]) if isinstance(p,int)][:32]
def recvn(c,n):
 b=b''
 while len(b)<n:
  d=c.recv(n-len(b))
  if not d: raise OSError()
  b+=d
 return b
def listing(p):
 try:
  c=socket.create_connection(('127.0.0.1',p),0.5); c.settimeout(1)
 except OSError:
  return ''
 try:
  c.sendall(b'000chost:devices')
  if recvn(c,4)!=b'OKAY': return ''
  return recvn(c,int(recvn(c,4),16)).decode('utf-8','replace')
 except (OSError,ValueError):
  return ''
 finally:
  c.close()
${USB_OWNER_PY}
found=next((p for p in ports if any(l.split()[:1]==[serial] for l in listing(p).splitlines())),None)
owner=None
try:
 for pid,(name,_) in sorted((usb_owners({serial}) or {}).items()):
  info=proc_info(pid)
  if not info or not is_adb(name,info): continue
  own=info['uid']==os.getuid()
  owner=[pid,info['user'],own,server_port(pid,info),process_session(pid) if own else None]
  break
except Exception:
 owner=None
print(json.dumps(dict(port=found,owner=owner)),flush=True)
`;

export const ANDROID_DEVICE_HOLDER_COMMAND = [
  "python3",
  "-I",
  "-B",
  "-c",
  ANDROID_DEVICE_HOLDER_SCRIPT,
] as const;

/**
 * C-951: which of the serials given as one JSON argv (never code) are on USB
 * now, read only from the operating system's USB registry: macOS
 * `ioreg -a -r -c IOUSBHostDevice` (plist), Linux `/sys/bus/usb/devices`.
 * Nothing is started, asked or claimed, so a device a Run's adb server holds
 * is seen as well. Per serial: `adb` (the adb interface class ff/42/01 is
 * there), `no_adb` (interfaces are listed, none is adb: for example only
 * HID), `usb` (on USB, interfaces not readable). A serial not on USB has no
 * entry. Prints `{"devices": {...}}`; exits non-zero when the registry could
 * not be read.
 */
export const ANDROID_DEVICE_USB_SCRIPT = `import json,os,plistlib,subprocess,sys
want=set(s for s in json.loads(sys.argv[1]) if isinstance(s,str))
RANK={'no_adb':0,'usb':1,'adb':2}
found={}
def note(serial,interfaces):
 if not isinstance(serial,str) or serial.strip() not in want: return
 serial=serial.strip()
 v='adb' if (255,66,1) in interfaces else ('no_adb' if interfaces else 'usb')
 if RANK[v]>RANK.get(found.get(serial),-1): found[serial]=v
def num(v):
 try: return int(v,16) if isinstance(v,str) else int(v)
 except (TypeError,ValueError): return -1
if sys.platform=='darwin':
 out=subprocess.run(['/usr/sbin/ioreg','-a','-r','-c','IOUSBHostDevice','-l'],stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=6,check=True).stdout
 roots=plistlib.loads(out) if out.strip() else []
 if not isinstance(roots,list): sys.exit(1)
 def kids(d):
  c=d.get('IORegistryEntryChildren')
  return [k for k in c if isinstance(k,dict)] if isinstance(c,list) else []
 def device(d): return 'idProduct' in d and 'bInterfaceClass' not in d and 'bInterfaceNumber' not in d
 def interfaces(d):
  r=set()
  for k in kids(d):
   if device(k): continue
   if 'bInterfaceClass' in k: r.add((num(k.get('bInterfaceClass')),num(k.get('bInterfaceSubClass')),num(k.get('bInterfaceProtocol'))))
   r|=interfaces(k)
  return r
 def walk(d):
  if device(d): note(d.get('USB Serial Number') or d.get('kUSBSerialNumberString'),interfaces(d))
  for k in kids(d): walk(k)
 for r in roots:
  if isinstance(r,dict): walk(r)
else:
 base='/sys/bus/usb/devices'
 names=os.listdir(base)
 def read(*p):
  with open(os.path.join(base,*p)) as f: return f.read().strip()
 for n in names:
  if ':' in n: continue
  try: serial=read(n,'serial')
  except OSError: continue
  r=set()
  for m in names:
   if m.startswith(n+':'):
    try: r.add(tuple(num(read(m,k)) for k in ('bInterfaceClass','bInterfaceSubClass','bInterfaceProtocol')))
    except OSError: pass
  note(serial,r)
print(json.dumps(dict(devices=found)),flush=True)
`;

export const ANDROID_DEVICE_USB_COMMAND = [
  "python3",
  "-I",
  "-B",
  "-c",
  ANDROID_DEVICE_USB_SCRIPT,
] as const;

const STATES: Readonly<Record<string, DeviceObservation["state"]>> = {
  device: "available",
  unauthorized: "unauthorized",
  offline: "offline",
};

/**
 * adb rows to the generic shape (validated again by the domain). Emulator and
 * network (wireless) serials are not USB devices; "no permissions" (Linux udev)
 * and other adb states are `unavailable`.
 */
export function parseAndroidDevices(output: string): unknown[] | undefined {
  let value: unknown;
  try {
    value = JSON.parse(output);
  } catch {
    return undefined;
  }
  const list = (value as { devices?: unknown } | null)?.devices;
  if (!Array.isArray(list)) return undefined;
  return list.flatMap((raw) => {
    const entry = (raw ?? {}) as Record<string, unknown>;
    const { serial, state, model, android } = entry;
    if (
      typeof serial !== "string" ||
      serial.startsWith("emulator-") ||
      serial.includes(":") ||
      typeof state !== "string"
    )
      return [];
    return [
      {
        id: serial,
        state: STATES[state] ?? "unavailable",
        ...(typeof model === "string" ? { model } : {}),
        ...(typeof android === "string" ? { version: android } : {}),
      },
    ];
  });
}

/** C-974: validated `owner` of the holder script. */
function holderOwner(value: unknown): HolderOwner | undefined {
  if (!Array.isArray(value) || value.length !== 5) return undefined;
  const [pid, account, own, port, session] = value as unknown[];
  if (
    typeof pid !== "number" ||
    !Number.isSafeInteger(pid) ||
    pid <= 0 ||
    typeof account !== "string" ||
    !/^[A-Za-z0-9._-]{1,64}$/u.test(account) ||
    typeof own !== "boolean" ||
    (port !== null &&
      (typeof port !== "number" ||
        !Number.isSafeInteger(port) ||
        port <= 0 ||
        port > 65535)) ||
    (session !== null &&
      (typeof session !== "string" ||
        !/^A-[0-9]{1,12}(?:\.R-[0-9]{1,12})?$/u.test(session)))
  )
    return undefined;
  return {
    pid,
    account,
    own,
    ...(port === null ? {} : { port: port as number }),
    ...(session === null ? {} : { session: session as string }),
  };
}

/**
 * C-974: every Run on a machine with adb slots carries `ADB_USB=0`, so an adb
 * server started by accident never claims USB; the Run holding a device
 * starts its own server for that one device explicitly.
 */
const ONE_DEVICE =
  "ADB_USB=1 adb --one-device $CARDIGAN_DEVICE_SERIAL start-server";

export const androidDeviceProvider: HostDeviceProvider = {
  type: ANDROID_DEVICE_TYPE,
  label: "安卓真机",
  os: ["linux", "darwin"],
  requires_capability: "android.sdk",
  needs_adb_slot: true,
  setup_steps: [
    { title: "平板打开开发者选项里的 USB 调试，用 USB 线接到机器" },
    {
      title:
        "用项目的专用账号临时起一个 adb 服务，在平板上勾选“始终允许”并确认授权，然后关掉它",
      command:
        "adb -P 15999 start-server && adb -P 15999 devices -l && adb -P 15999 kill-server",
    },
    {
      title:
        "关掉机器上常驻的 adb 服务（例如以前写死的固定端口），真机只交给 Run 自己的 adb 服务",
    },
  ],
  init_steps: ANDROID_DEVICE_INIT_STEPS,
  async initialize({ execution, os, probe, signal }, device) {
    if (
      device.type !== ANDROID_DEVICE_TYPE ||
      !DEVICE_ID_PATTERN.test(device.id)
    )
      return undefined;
    const result = await probe(
      execution,
      os,
      [...ANDROID_DEVICE_INIT_COMMAND, device.id],
      signal,
    );
    if (!result.ok) return undefined;
    try {
      return JSON.parse(result.output) as unknown;
    } catch {
      return undefined;
    }
  },
  async holder({ execution, os, probe, signal }, device, ports) {
    if (
      device.type !== ANDROID_DEVICE_TYPE ||
      !DEVICE_ID_PATTERN.test(device.id) ||
      !ports.length
    )
      return undefined;
    const result = await probe(
      execution,
      os,
      [...ANDROID_DEVICE_HOLDER_COMMAND, device.id, JSON.stringify(ports)],
      signal,
    );
    if (!result.ok) return undefined;
    try {
      const out = JSON.parse(result.output) as {
        port?: unknown;
        owner?: unknown;
      };
      const port =
        typeof out.port === "number" && ports.includes(out.port)
          ? out.port
          : undefined;
      const owner = holderOwner(out.owner);
      return port === undefined && !owner
        ? undefined
        : {
            ...(port === undefined ? {} : { port }),
            ...(owner ? { owner } : {}),
          };
    } catch {
      return undefined;
    }
  },
  async presence({ execution, os, probe, signal }, device) {
    if (
      device.type !== ANDROID_DEVICE_TYPE ||
      !DEVICE_ID_PATTERN.test(device.id)
    )
      return undefined;
    const result = await probe(
      execution,
      os,
      [...ANDROID_DEVICE_PROBE_COMMAND, device.id],
      signal,
    );
    const raw = result.ok ? parseAndroidDevices(result.output) : undefined;
    if (!raw) return undefined;
    return (
      normalizeDeviceInventory(ANDROID_DEVICE_TYPE, raw).find(
        (d) => d.id === device.id,
      ) ?? "missing"
    );
  },
  async attached({ execution, os, probe, signal }, devices) {
    const ids = [
      ...new Set(
        devices
          .filter(
            (d) =>
              d.type === ANDROID_DEVICE_TYPE && DEVICE_ID_PATTERN.test(d.id),
          )
          .map((d) => d.id),
      ),
    ].slice(0, MAX_DEVICES_PER_PROVIDER);
    if (!ids.length) return undefined;
    const result = await probe(
      execution,
      os,
      [...ANDROID_DEVICE_USB_COMMAND, JSON.stringify(ids)],
      signal,
    );
    if (!result.ok) return undefined;
    let found: unknown;
    try {
      found = (JSON.parse(result.output) as { devices?: unknown } | null)
        ?.devices;
    } catch {
      return undefined;
    }
    if (!found || typeof found !== "object" || Array.isArray(found))
      return undefined;
    const entries = found as Record<string, unknown>;
    return new Map(
      ids.map((id) => {
        const value = Object.hasOwn(entries, id) ? entries[id] : undefined;
        return [id, value === "adb" || value === "usb"];
      }),
    );
  },
  async list({ execution, os, probe, signal }) {
    const result = await probe(
      execution,
      os,
      ANDROID_DEVICE_PROBE_COMMAND,
      signal,
    );
    return result.ok ? parseAndroidDevices(result.output) : undefined;
  },
  sessionEnv(device: DeviceObservation, context: DeviceSessionContext) {
    // With an emulator as well, ANDROID_SERIAL stays on the emulator so
    // existing emulator scripts keep working; both serials are given.
    return context.emulator_serial
      ? {
          CARDIGAN_DEVICE_SERIAL: device.id,
          CARDIGAN_EMULATOR_SERIAL: context.emulator_serial,
        }
      : { ANDROID_SERIAL: device.id, CARDIGAN_DEVICE_SERIAL: device.id };
  },
  sessionRule(_device, context) {
    return context.emulator_serial
      ? `本次 Run 同时有模拟器和 USB 真机：ANDROID_SERIAL 和 $CARDIGAN_EMULATOR_SERIAL 指向模拟器，真机是 $CARDIGAN_DEVICE_SERIAL，操作真机必须写 adb -s $CARDIGAN_DEVICE_SERIAL。第一条 adb 命令前（以及每次重启 adb 服务后）先执行 ${ONE_DEVICE}，只占用这一台真机；环境默认 ADB_USB=0，不这样起的 adb 服务看不到真机。不要操作其它真机。Run 结束时系统关闭 adb 服务并释放真机。`
      : `本次 Run 独占 USB 真机 $CARDIGAN_DEVICE_SERIAL（ANDROID_SERIAL 已指向它）。第一条 adb 命令前（以及每次重启 adb 服务后）先执行 ${ONE_DEVICE}，只占用这一台；环境默认 ADB_USB=0，不这样起的 adb 服务看不到真机。不要操作其它真机。Run 结束时系统关闭 adb 服务并释放真机。`;
  },
};
