import { type ChildProcess, spawn } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { ADB_SLOT_SCRIPT } from "./adb-slot-probe.js";
import { ANDROID_DEVICE_HOLDER_SCRIPT } from "./android-device-provider.js";

/**
 * C-974: the real `usb_holders` script against a redirected USB registry.
 * Linux: sysfs under a temporary root and a temporary file standing for the
 * device node `/dev/bus/usb/001/007`; the "adb" processes are python3 started
 * through a symlink named `adb` (so their name is adb) holding that file open.
 */
const TABLET = "WGC6R21609003324";
const NODE = "/dev/bus/usb/001/007";
let dir: string, root: string, node: string, adb: string;
const children: ChildProcess[] = [];
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "cg-usb-holders-"));
  root = join(dir, "sys");
  await mkdir(join(root, "1-7"), { recursive: true });
  for (const [name, value] of Object.entries({
    serial: TABLET,
    busnum: "1",
    devnum: "7",
  }))
    await writeFile(join(root, "1-7", name), `${value}\n`);
  node = join(dir, "usb-node");
  await writeFile(node, "");
  adb = join(dir, "adb");
  await symlink(await realpath("/usr/bin/python3"), adb);
});
afterEach(async () => {
  for (const c of children.splice(0)) c.kill("SIGKILL");
  await rm(dir, { recursive: true, force: true });
});

const HOLD = `import signal,sys,time
f=open(sys.argv[1])
if '--stubborn' in sys.argv: signal.signal(signal.SIGTERM,signal.SIG_IGN)
print('ready',flush=True)
time.sleep(60)`;
/** A fake adb server process holding the device node; argv as given. */
async function holder(
  ...args: (string | { cwd?: string; session?: string })[]
) {
  const opts = (args.find((a) => typeof a === "object") ?? {}) as {
    cwd?: string;
    session?: string;
  };
  const { CARDIGAN_RESOURCE_SESSION: _drop, ...env } = process.env;
  const child = spawn(
    adb,
    ["-I", "-c", HOLD, node, ...args.filter((a) => typeof a === "string")],
    {
      cwd: opts.cwd ?? dir,
      env: opts.session
        ? { ...env, CARDIGAN_RESOURCE_SESSION: opts.session }
        : env,
      stdio: ["ignore", "pipe", "ignore"],
    },
  );
  children.push(child);
  await new Promise<void>((resolve) =>
    child.stdout?.once("data", () => resolve()),
  );
  return child;
}
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

function linuxPrelude(uid?: number) {
  return `import builtins,os,sys
_R=${JSON.stringify(root)};_B='/sys/bus/usb/devices';_N=${JSON.stringify(node)}
_m=lambda p: _R+p[len(_B):] if isinstance(p,str) and p.startswith(_B) else p
_l=os.listdir;_o=builtins.open;_rl=os.readlink
os.listdir=lambda p='.':_l(_m(p));builtins.open=lambda p,*a,**k:_o(_m(p),*a,**k)
os.readlink=lambda p,*a,**k:(lambda r:${JSON.stringify(NODE)} if r==_N else r)(_rl(p,*a,**k))
${uid === undefined ? "" : `os.getuid=lambda:${uid}`}
sys.platform='linux'
`;
}
function python(code: string, args: readonly string[]) {
  return new Promise<{ code: number | null; out: string }>(
    (resolve, reject) => {
      const child = spawn("python3", ["-I", "-B", "-c", code, ...args], {
        stdio: ["ignore", "pipe", "inherit"],
      });
      let out = "";
      child.stdout.on("data", (b: Buffer) => {
        out += b.toString();
      });
      child.once("error", reject);
      child.once("close", (c) => resolve({ code: c, out }));
    },
  );
}
async function holders(context: object, prelude = linuxPrelude()) {
  const { out } = await python(
    `${prelude}exec(${JSON.stringify(ADB_SLOT_SCRIPT)})`,
    [
      JSON.stringify({
        action: "usb_holders",
        project: "sensen",
        machine: "mac-mini",
        generation: "g1",
        adb_ports: [15100, 15101, 5137],
        emulator_ports: [],
        serials: [TABLET],
        min_age: 0,
        ...context,
      }),
    ],
  );
  return out.trim() ? JSON.parse(out) : undefined;
}

const linux = process.platform === "linux";

test.skipIf(!linux)(
  "C-974: an adb server of this account off the slots holding the device is stopped by PID; slot servers stay",
  async () => {
    const stray = await holder("-L", "tcp:5601", "fork-server", "server", {
      session: "A-634.R-9",
    });
    const slot = await holder("-L", "tcp:15100", "fork-server", "server");
    const strayPid = stray.pid as number,
      slotPid = slot.pid as number;
    const result = await holders({ stop: true });
    expect(result).toMatchObject({ generation: "g1", found: 1, left: 0 });
    expect(result.holders).toEqual([
      [
        strayPid,
        expect.any(String),
        expect.any(String),
        true,
        5601,
        process.pid,
        "A-634.R-9",
        [TABLET],
        true,
      ],
    ]);
    expect(alive(strayPid)).toBe(false);
    // The slot server (its port is a slot port) is never touched.
    expect(alive(slotPid)).toBe(true);
  },
  20_000,
);

test.skipIf(!linux)(
  "C-974: a holder ignoring SIGTERM gets SIGKILL; without stop it is only reported",
  async () => {
    const cwd = join(dir, "runs", "sensen", "A-635", "work");
    await mkdir(cwd, { recursive: true });
    const stubborn = await holder("-P", "5601", "server", "--stubborn", {
      cwd,
    });
    const pid = stubborn.pid as number;
    const seen = await holders({ stop: false });
    expect(seen).toMatchObject({ found: 1, left: 1 });
    expect(seen.holders[0]).toEqual([
      pid,
      expect.any(String),
      expect.any(String),
      true,
      5601,
      process.pid,
      // Its working directory names the Assignment.
      "A-635",
      [TABLET],
      false,
    ]);
    expect(alive(pid)).toBe(true);
    const stopped = await holders({ stop: true });
    expect(stopped).toMatchObject({ found: 1, left: 0 });
    expect(stopped.holders[0][8]).toBe(true);
    expect(alive(pid)).toBe(false);
  },
  20_000,
);

test.skipIf(!linux)(
  "C-974: another account's holder is reported, never stopped; young, unknown-port leased and non-adb holders are left out",
  async () => {
    const stray = await holder("-L", "tcp:5037", "fork-server", "server");
    const pid = stray.pid as number;
    // Another account: the script runs as a different uid.
    const foreign = await holders(
      { stop: true },
      linuxPrelude((process.getuid?.() ?? 0) + 1),
    );
    expect(foreign).toMatchObject({ found: 1, left: 0 });
    expect(foreign.holders[0].slice(3, 9)).toEqual([
      false,
      5037,
      process.pid,
      null,
      [TABLET],
      false,
    ]);
    expect(alive(pid)).toBe(true);
    // Younger than min_age: the host's own short-lived check servers.
    expect(await holders({ stop: true, min_age: 3600 })).toMatchObject({
      found: 0,
      holders: [],
    });
    stray.kill("SIGKILL");
    // Port unknown (no argv port, not listening) on a leased device: may be
    // the lease holder's slot server, so not reported.
    const unknown = await holder("server");
    expect(await holders({ stop: true, leased: [TABLET] })).toMatchObject({
      found: 0,
      holders: [],
    });
    expect(alive(unknown.pid as number)).toBe(true);
    // Not leased: reported (port unknown) and stopped.
    const r = await holders({ stop: true });
    expect(r.holders[0].slice(3, 5)).toEqual([true, null]);
    expect(alive(unknown.pid as number)).toBe(false);
    // Not an adb process: never a holder.
    const other = spawn("python3", ["-I", "-c", HOLD, node], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    children.push(other);
    await new Promise<void>((resolve) =>
      other.stdout?.once("data", () => resolve()),
    );
    expect(await holders({ stop: true })).toMatchObject({ found: 0 });
    expect(alive(other.pid as number)).toBe(true);
    // No USB registry: no answer at all.
    await rm(root, { recursive: true });
    expect(await holders({ stop: true })).toBeUndefined();
  },
  30_000,
);

test("C-974: macOS reads UsbExclusiveOwner from ioreg, the process from ps and the port from its argv", async () => {
  const plist = [
    {
      IOObjectClass: "IOUSBHostDevice",
      idProduct: 1,
      idVendor: 2,
      "USB Serial Number": TABLET,
      IORegistryEntryChildren: [
        {
          IOObjectClass: "IOUSBHostInterface",
          bInterfaceNumber: 1,
          bInterfaceClass: 255,
          bInterfaceSubClass: 66,
          bInterfaceProtocol: 1,
          UsbExclusiveOwner: "pid 4242, adb",
        },
      ],
    },
    {
      IOObjectClass: "IOUSBHostDevice",
      idProduct: 1,
      idVendor: 2,
      "USB Serial Number": "OTHERPHONE",
      UsbExclusiveOwner: "pid 5151, adb",
    },
  ];
  const prelude = `import json,plistlib,subprocess,sys,pwd
P=plistlib.dumps(json.loads(${JSON.stringify(JSON.stringify(plist))}))
class R:
 def __init__(s,o): s.stdout=o
def run(cmd,**k):
 if cmd[0]=='/usr/sbin/ioreg': return R(P)
 if cmd[0]=='/bin/ps' and cmd[3]=='4242': return R('501 1 02:10:00 Sat Dec 12 02:18:00 2026 /opt/sdk/adb -L tcp:5601 fork-server server --reply-fd 4')
 if cmd[0]=='/bin/ps': return R('')
 raise AssertionError(cmd)
subprocess.run=run
pwd.getpwuid=lambda u: type('P',(),{'pw_name':'cg_sensen','pw_dir':'/'})()
import os
os.getuid=lambda:502
sys.platform='darwin'
`;
  const result = await holders({ stop: true }, prelude);
  expect(result).toEqual({
    generation: "g1",
    found: 1,
    left: 0,
    holders: [
      [
        4242,
        "Sat Dec 12 02:18:00 2026",
        "cg_sensen",
        false,
        5601,
        1,
        null,
        [TABLET],
        false,
      ],
    ],
  });
  // The enable hint asks the same registry for the one serial.
  const { out } = await python(
    `${prelude}exec(${JSON.stringify(ANDROID_DEVICE_HOLDER_SCRIPT)})`,
    [TABLET, "[1]"],
  );
  expect(JSON.parse(out)).toEqual({
    port: null,
    owner: [4242, "cg_sensen", false, 5601, null],
  });
}, 20_000);
