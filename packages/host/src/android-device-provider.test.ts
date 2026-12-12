import { spawn } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type DeviceObservation,
  normalizeDeviceInitResult,
  normalizeDeviceInventory,
} from "@cardigan/domain";
import { expect, test, vi } from "vitest";
import {
  ANDROID_DEVICE_HOLDER_COMMAND,
  ANDROID_DEVICE_HOLDER_SCRIPT,
  ANDROID_DEVICE_INIT_COMMAND,
  ANDROID_DEVICE_INIT_SCRIPT,
  ANDROID_DEVICE_INIT_STEPS,
  ANDROID_DEVICE_PROBE_COMMAND,
  ANDROID_DEVICE_PROBE_SCRIPT,
  ANDROID_DEVICE_USB_COMMAND,
  ANDROID_DEVICE_USB_SCRIPT,
  androidDeviceProvider,
  parseAndroidDevices,
  ANDROID_DEVICE_TYPE as TYPE,
} from "./android-device-provider.js";
import type { CapabilityProbe } from "./machine-capability-probe.js";

const TABLET: DeviceObservation = {
  type: TYPE,
  id: "WGC6R21609003324",
  state: "available",
  model: "MRR-W39",
  version: "12",
};

test("adb rows map to the generic shape; emulator and wireless serials are not USB devices", () => {
  const raw = parseAndroidDevices(
    JSON.stringify({
      devices: [
        {
          serial: "WGC6R21609003324",
          state: "device",
          model: "MRR-W39",
          android: "12",
        },
        { serial: "R58N", state: "unauthorized", model: "SM_G991B" },
        { serial: "OFF1", state: "offline" },
        { serial: "NOPERM", state: "no" },
        { serial: "emulator-5554", state: "device" },
        { serial: "192.168.1.5:5555", state: "device" },
        "junk",
      ],
    }),
  );
  expect(normalizeDeviceInventory(TYPE, raw ?? [])).toEqual([
    { type: TYPE, id: "NOPERM", state: "unavailable" },
    { type: TYPE, id: "OFF1", state: "offline" },
    { type: TYPE, id: "R58N", state: "unauthorized", model: "SM_G991B" },
    TABLET,
  ]);
  expect(parseAndroidDevices("not json")).toBeUndefined();
  expect(parseAndroidDevices("{}")).toBeUndefined();
});

test("the provider lists through the host probe, needs adb and an adb slot, and names the device for the session", async () => {
  expect(androidDeviceProvider).toMatchObject({
    type: "android.device",
    requires_capability: "android.sdk",
    needs_adb_slot: true,
  });
  expect(androidDeviceProvider.setup_steps.length).toBeGreaterThan(0);
  const probe = vi.fn<CapabilityProbe>(async () => ({
    ok: true,
    output: JSON.stringify({ devices: [{ serial: "S1", state: "device" }] }),
  }));
  const execution = { mode: "local", dataDir: "/nonexistent" } as const;
  expect(
    await androidDeviceProvider.list({ execution, os: "linux", probe }),
  ).toEqual([{ id: "S1", state: "available" }]);
  expect(probe.mock.calls[0]?.[2]).toBe(ANDROID_DEVICE_PROBE_COMMAND);
  probe.mockResolvedValueOnce({ ok: false, output: "" });
  expect(
    await androidDeviceProvider.list({ execution, os: "linux", probe }),
  ).toBeUndefined();
  // Device only: ANDROID_SERIAL is the device.
  expect(androidDeviceProvider.sessionEnv(TABLET, {})).toEqual({
    ANDROID_SERIAL: TABLET.id,
    CARDIGAN_DEVICE_SERIAL: TABLET.id,
  });
  // With an emulator: ANDROID_SERIAL stays on the emulator, both are given.
  expect(
    androidDeviceProvider.sessionEnv(TABLET, {
      emulator_serial: "emulator-5600",
    }),
  ).toEqual({
    CARDIGAN_DEVICE_SERIAL: TABLET.id,
    CARDIGAN_EMULATOR_SERIAL: "emulator-5600",
  });
  expect(androidDeviceProvider.sessionRule(TABLET, {})).toContain(
    "adb --one-device $CARDIGAN_DEVICE_SERIAL start-server",
  );
  expect(
    androidDeviceProvider.sessionRule(TABLET, { emulator_serial: "e" }),
  ).toContain("adb -s $CARDIGAN_DEVICE_SERIAL");
});

const fakeAdb = `#!/usr/bin/env python3
import json, os, socket, sys
args = sys.argv[1:]
log = os.environ['FAKE_ADB_LOG']
if args[:1] != ['-P'] or args[2:] != ['server', 'nodaemon']:
    open(log, 'a').write('client ' + ' '.join(args) + '\\n'); sys.exit(1)
open(log, 'a').write(json.dumps({k: os.environ.get(k) for k in ('ADB_EMU', 'ADB_MDNS', 'ANDROID_ADB_SERVER_PORT', 'ANDROID_SERIAL')}) + '\\n')
listing = 'WGC6R21609003324 device usb:1-1 product:MRR model:MRR_W39 device:HWMRR transport_id:1\\nR58N unauthorized usb:1-2 transport_id:2\\nemulator-5554 device product:sdk transport_id:3\\n'
srv = socket.socket(); srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
srv.bind(('127.0.0.1', int(args[1]))); srv.listen(8)
def read(c):
    n = int(c.recv(4), 16); return c.recv(n).decode()
while True:
    c, _ = srv.accept()
    req = read(c)
    if req == 'host:kill':
        c.sendall(b'OKAY'); c.close(); open(log, 'a').write('killed\\n'); sys.exit(0)
    if req == 'host:devices-l':
        data = listing.encode(); c.sendall(b'OKAY' + b'%04x' % len(data) + data)
    elif req.startswith('host:transport:WGC6'):
        c.sendall(b'OKAY')
        if read(c).startswith('shell:getprop ro.product.model'):
            c.sendall(b'OKAY' + b'MRR-W39\\r\\n12\\r\\n')
    else:
        c.sendall(b'FAIL')
    c.close()
`;

test("the real listing script uses a throw-away adb server and stops it", async () => {
  const bin = await mkdtemp(join(tmpdir(), "cg-fake-adb-"));
  try {
    await writeFile(join(bin, "adb"), fakeAdb);
    await chmod(join(bin, "adb"), 0o755);
    const log = join(bin, "log");
    const output = await new Promise<string>((resolve, reject) => {
      const child = spawn(
        "python3",
        ["-I", "-B", "-c", ANDROID_DEVICE_PROBE_SCRIPT],
        {
          env: {
            PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
            FAKE_ADB_LOG: log,
            ANDROID_ADB_SERVER_PORT: "5137",
            ANDROID_SERIAL: "emulator-5590",
          },
          stdio: ["ignore", "pipe", "inherit"],
        },
      );
      let out = "";
      child.stdout.on("data", (b: Buffer) => {
        out += b.toString();
      });
      child.once("error", reject);
      child.once("close", (code) =>
        code === 0 ? resolve(out) : reject(new Error(`exit ${code}`)),
      );
    });
    expect(
      normalizeDeviceInventory(TYPE, parseAndroidDevices(output) ?? []),
    ).toEqual([{ type: TYPE, id: "R58N", state: "unauthorized" }, TABLET]);
    const lines = (await readFile(log, "utf8")).trim().split("\n");
    // Only the server was started (no adb client that could spawn a daemon),
    // without the pinned port or serial, discovery off, and it was stopped.
    expect(JSON.parse(lines[0] ?? "")).toEqual({
      ADB_EMU: "0",
      ADB_MDNS: "0",
      ANDROID_ADB_SERVER_PORT: null,
      ANDROID_SERIAL: null,
    });
    expect(lines.slice(1)).toEqual(["killed"]);
  } finally {
    await rm(bin, { recursive: true, force: true });
  }
}, 20_000);

test("C-841: with one serial the listing script claims only that device (--one-device) and reports only it", async () => {
  const bin = await mkdtemp(join(tmpdir(), "cg-fake-adb-one-"));
  try {
    await writeFile(
      join(bin, "adb"),
      fakeAdb.replace(
        "args = sys.argv[1:]\n",
        "args = sys.argv[1:]\none = None\nif args[2:3] == ['--one-device']: one = args[3]; args = args[:2] + args[4:]\nopen(os.environ['FAKE_ADB_LOG'], 'a').write('one ' + str(one) + '\\n')\n",
      ),
    );
    await chmod(join(bin, "adb"), 0o755);
    const log = join(bin, "log");
    const run = (serial: string) =>
      new Promise<string>((resolve, reject) => {
        const child = spawn(
          "python3",
          [...ANDROID_DEVICE_PROBE_COMMAND.slice(1), serial],
          {
            env: {
              PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
              FAKE_ADB_LOG: log,
            },
            stdio: ["ignore", "pipe", "inherit"],
          },
        );
        let out = "";
        child.stdout.on("data", (b: Buffer) => {
          out += b.toString();
        });
        child.once("error", reject);
        child.once("close", (code) =>
          code === 0 ? resolve(out) : reject(new Error(`exit ${code}`)),
        );
      });
    expect(
      normalizeDeviceInventory(
        TYPE,
        parseAndroidDevices(await run(TABLET.id)) ?? [],
      ),
    ).toEqual([TABLET]);
    const lines = (await readFile(log, "utf8")).trim().split("\n");
    expect(lines[0]).toBe(`one ${TABLET.id}`);
    expect(lines.at(-1)).toBe("killed");
    // Another serial the server does not list: nothing is reported.
    expect(parseAndroidDevices(await run("GONE1"))).toEqual([]);
  } finally {
    await rm(bin, { recursive: true, force: true });
  }
}, 20_000);

test("C-841: presence asks about one valid serial and tells missing from no answer", async () => {
  const probe = vi.fn<CapabilityProbe>(async () => ({
    ok: true,
    output: JSON.stringify({
      devices: [
        { serial: TABLET.id, state: "device", model: "MRR-W39", android: "12" },
        { serial: "OTHER", state: "device" },
      ],
    }),
  }));
  const target = {
    execution: { mode: "local", dataDir: "/nonexistent" } as const,
    os: "linux",
    probe,
  };
  const presence = androidDeviceProvider.presence;
  if (!presence) throw new Error("missing presence");
  expect(await presence(target, TABLET)).toEqual(TABLET);
  expect(probe.mock.calls[0]?.[2]).toEqual([
    ...ANDROID_DEVICE_PROBE_COMMAND,
    TABLET.id,
  ]);
  probe.mockResolvedValueOnce({
    ok: true,
    output: JSON.stringify({ devices: [] }),
  });
  expect(await presence(target, TABLET)).toBe("missing");
  probe.mockResolvedValueOnce({ ok: false, output: "" });
  expect(await presence(target, TABLET)).toBeUndefined();
  probe.mockResolvedValueOnce({ ok: true, output: "junk" });
  expect(await presence(target, TABLET)).toBeUndefined();
  probe.mockClear();
  expect(await presence(target, { type: TYPE, id: "-x;rm" })).toBeUndefined();
  expect(await presence(target, { type: "other", id: "S1" })).toBeUndefined();
  expect(probe).not.toHaveBeenCalled();
});

const fakeInitAdb = `#!/usr/bin/env python3
import os, socket, sys
args = sys.argv[1:]
log = os.environ['FAKE_ADB_LOG']
if args[:1] != ['-P'] or args[2:] != ['server', 'nodaemon']:
    open(log, 'a').write('client ' + ' '.join(args) + '\\n'); sys.exit(1)
state = os.environ.get('FAKE_STATE', 'device')
lock = os.environ.get('FAKE_LOCK', 'true')
srv = socket.socket(); srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
srv.bind(('127.0.0.1', int(args[1]))); srv.listen(8)
def read(c):
    n = int(c.recv(4), 16); return c.recv(n).decode()
while True:
    c, _ = srv.accept()
    req = read(c)
    if req == 'host:kill':
        c.sendall(b'OKAY'); c.close(); open(log, 'a').write('killed\\n'); sys.exit(0)
    if req == 'host:devices':
        data = ('WGC6R21609003324\\t' + state + '\\nOTHER\\tdevice\\n').encode() if state else b''
        c.sendall(b'OKAY' + b'%04x' % len(data) + data)
    elif req == 'host:transport:WGC6R21609003324':
        c.sendall(b'OKAY')
        cmd = read(c)
        open(log, 'a').write(cmd + '\\n')
        if cmd.startswith('shell:settings put global stay_on'):
            out = '7\\n'
        elif cmd.startswith('shell:settings put global window'):
            out = '0.0\\n0.0\\n0\\n'
        elif cmd.startswith('shell:locksettings'):
            out = ('' if lock == 'true' else 'Old password provided is invalid\\n') + lock + '\\n'
        elif cmd.startswith('shell:wm size'):
            out = 'Physical size: 1600x2560\\n12\\n'
        else:
            out = 'unexpected\\n'
        c.sendall(b'OKAY' + out.encode())
    else:
        c.sendall(b'FAIL')
    c.close()
`;

async function runInit(env: Record<string, string>) {
  const bin = await mkdtemp(join(tmpdir(), "cg-fake-adb-init-"));
  try {
    await writeFile(join(bin, "adb"), fakeInitAdb);
    await chmod(join(bin, "adb"), 0o755);
    const log = join(bin, "log");
    const output = await new Promise<string>((resolve, reject) => {
      const child = spawn(
        "python3",
        [...ANDROID_DEVICE_INIT_COMMAND.slice(1), "WGC6R21609003324"],
        {
          env: {
            PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
            FAKE_ADB_LOG: log,
            ANDROID_ADB_SERVER_PORT: "5137",
            ...env,
          },
          stdio: ["ignore", "pipe", "inherit"],
        },
      );
      let out = "";
      child.stdout.on("data", (b: Buffer) => {
        out += b.toString();
      });
      child.once("error", reject);
      child.once("close", (code) =>
        code === 0 ? resolve(out) : reject(new Error(`exit ${code}`)),
      );
    });
    return {
      result: JSON.parse(output) as unknown,
      log: (await readFile(log, "utf8")).trim().split("\n"),
    };
  } finally {
    await rm(bin, { recursive: true, force: true });
  }
}

test("C-817: the real initialization changes only the three declared settings on the given device and stops its server", async () => {
  const ok = await runInit({});
  expect(
    normalizeDeviceInitResult(ok.result, ANDROID_DEVICE_INIT_STEPS),
  ).toEqual({ ok: true, resolution: "1600x2560", version: "12" });
  const commands = ok.log.filter((l) => l.startsWith("shell:"));
  expect(commands).toEqual([
    "shell:settings put global stay_on_while_plugged_in 7;settings get global stay_on_while_plugged_in",
    expect.stringMatching(
      /^shell:settings put global window_animation_scale 0;settings put global transition_animation_scale 0;settings put global animator_duration_scale 0;/u,
    ),
    "shell:locksettings set-disabled true;locksettings get-disabled",
    "shell:wm size;getprop ro.build.version.release",
  ]);
  // Never the other device, never an adb client, the server was stopped.
  expect(ok.log.at(-1)).toBe("killed");
  expect(ok.log.some((l) => l.startsWith("client"))).toBe(false);
  // A lock credential refuses the lock step: reported by key, nothing else runs.
  const locked = await runInit({ FAKE_LOCK: "false" });
  expect(
    normalizeDeviceInitResult(locked.result, ANDROID_DEVICE_INIT_STEPS),
  ).toEqual({
    ok: false,
    reason: expect.stringMatching(/^“关闭锁屏”没有成功：/u),
  });
  expect(locked.log.some((l) => l.startsWith("shell:wm size"))).toBe(false);
  expect(
    normalizeDeviceInitResult(
      (await runInit({ FAKE_STATE: "unauthorized" })).result,
      ANDROID_DEVICE_INIT_STEPS,
    ),
  ).toMatchObject({ ok: false, reason: expect.stringContaining("授权") });
  expect(
    normalizeDeviceInitResult(
      (await runInit({ FAKE_STATE: "" })).result,
      ANDROID_DEVICE_INIT_STEPS,
    ),
  ).toMatchObject({ ok: false, reason: expect.stringContaining("没有看到") });
}, 60_000);

test("C-817: the initialization script installs, removes, resets or reboots nothing, and the serial is argv, not code", async () => {
  expect(ANDROID_DEVICE_INIT_SCRIPT).not.toMatch(
    /\bpm (?:install|uninstall|clear)|\binstall\b|uninstall|wipe|reboot|recovery|factory|reset|push|pull|rm /u,
  );
  const probe = vi.fn<CapabilityProbe>(async () => ({
    ok: true,
    output: JSON.stringify({ result: "ok", resolution: "1x1" }),
  }));
  const execution = { mode: "local", dataDir: "/nonexistent" } as const;
  const initialize = androidDeviceProvider.initialize;
  if (!initialize) throw new Error("missing initialize");
  expect(await initialize({ execution, os: "linux", probe }, TABLET)).toEqual({
    result: "ok",
    resolution: "1x1",
  });
  expect(probe.mock.calls[0]?.[2]).toEqual([
    ...ANDROID_DEVICE_INIT_COMMAND,
    TABLET.id,
  ]);
  // A malformed id never reaches the worker.
  probe.mockClear();
  expect(
    await initialize(
      { execution, os: "linux", probe },
      { ...TABLET, id: "x;reboot" },
    ),
  ).toBeUndefined();
  expect(probe).not.toHaveBeenCalled();
  expect(androidDeviceProvider.init_steps?.map((s) => s.title)).toEqual([
    "插电常亮",
    "关闭动画",
    "关闭锁屏",
  ]);
});

const LISTING_SERVER = `import socket,sys
serials=sys.argv[1:]
ls=socket.socket(); ls.bind(('127.0.0.1',0)); ls.listen(8)
print(ls.getsockname()[1],flush=True)
while True:
 c,_=ls.accept()
 try:
  n=int(c.recv(4),16); svc=c.recv(n)
  if svc==b'host:devices':
   b=''.join('%s\\tdevice\\n'%s for s in serials).encode(); c.sendall(b'OKAY'+b'%04x'%len(b)+b)
 except (OSError,ValueError):
  pass
 c.close()
`;

test("C-833: the real holder script names the adb server port that lists the device, and only asks", async () => {
  const servers = [["emulator-5590"], ["OTHER", TABLET.id]].map((serials) =>
    spawn("python3", ["-I", "-c", LISTING_SERVER, ...serials], {
      stdio: ["ignore", "pipe", "inherit"],
    }),
  );
  try {
    const ports = await Promise.all(
      servers.map(
        (s) =>
          new Promise<number>((resolve) =>
            s.stdout?.once("data", (d: Buffer) => resolve(Number(String(d)))),
          ),
      ),
    );
    const run = (serial: string, candidates: number[]) =>
      new Promise<unknown>((resolve, reject) => {
        const child = spawn(
          "python3",
          [
            ...ANDROID_DEVICE_HOLDER_COMMAND.slice(1),
            serial,
            JSON.stringify(candidates),
          ],
          { stdio: ["ignore", "pipe", "inherit"] },
        );
        let out = "";
        child.stdout.on("data", (b: Buffer) => {
          out += b.toString();
        });
        child.once("error", reject);
        child.once("close", () => resolve(JSON.parse(out)));
      });
    // A closed port in between is skipped.
    // No USB holder on this machine (C-974 owner): null.
    expect(await run(TABLET.id, [1, ...ports])).toEqual({
      port: ports[1],
      owner: null,
    });
    expect(await run("MISSING", ports)).toEqual({ port: null, owner: null });
    expect(ANDROID_DEVICE_HOLDER_SCRIPT).not.toMatch(
      /kill|start-server|transport|shell:|Popen/,
    );
    // C-974: the only commands it runs read the USB registry and processes.
    const commands = [
      ...ANDROID_DEVICE_HOLDER_SCRIPT.matchAll(
        /subprocess\.run\(\[([^\]]*)\]/gu,
      ),
    ].map((m) => m[1]?.split(",")[0]);
    expect(new Set(commands)).toEqual(
      new Set([
        "'/usr/sbin/ioreg'",
        "'/bin/ps'",
        "'/usr/sbin/lsof'",
        "'/usr/sbin/netstat'",
      ]),
    );
    // The provider passes the ports as argv and accepts only one of them.
    const probe = vi.fn<CapabilityProbe>(async () => ({
      ok: true,
      output: JSON.stringify({ port: 5137 }),
    }));
    const target = {
      execution: { mode: "local" as const, dataDir: "/" },
      os: "darwin",
      probe,
    };
    expect(
      await androidDeviceProvider.holder?.(target, TABLET, [15100, 5137]),
    ).toEqual({ port: 5137 });
    expect(probe.mock.calls[0]?.[2]).toEqual([
      ...ANDROID_DEVICE_HOLDER_COMMAND,
      TABLET.id,
      "[15100,5137]",
    ]);
    expect(
      await androidDeviceProvider.holder?.(target, TABLET, [15100]),
    ).toBeUndefined();
    expect(
      await androidDeviceProvider.holder?.(
        target,
        { ...TABLET, id: "bad id" },
        [5137],
      ),
    ).toBeUndefined();
    // C-974: the process the USB registry names, validated field by field.
    probe.mockResolvedValueOnce({
      ok: true,
      output: JSON.stringify({
        port: null,
        owner: [4242, "cg_sensen", true, 5601, "A-634.R-9"],
      }),
    });
    expect(
      await androidDeviceProvider.holder?.(target, TABLET, [15100]),
    ).toEqual({
      owner: {
        pid: 4242,
        account: "cg_sensen",
        own: true,
        port: 5601,
        session: "A-634.R-9",
      },
    });
    probe.mockResolvedValueOnce({
      ok: true,
      output: JSON.stringify({
        port: null,
        owner: [4242, "x; rm", true, null, null],
      }),
    });
    expect(
      await androidDeviceProvider.holder?.(target, TABLET, [15100]),
    ).toBeUndefined();
  } finally {
    for (const s of servers) s.kill("SIGKILL");
  }
}, 20_000);

test("C-951: attached asks the USB registry once for valid serials and maps its answer", async () => {
  const probe = vi.fn<CapabilityProbe>(async () => ({
    ok: true,
    output: JSON.stringify({
      devices: { [TABLET.id]: "adb", HIDONLY: "no_adb", PLAIN: "usb" },
    }),
  }));
  const target = {
    execution: { mode: "local", dataDir: "/nonexistent" } as const,
    os: "darwin",
    probe,
  };
  const attached = androidDeviceProvider.attached;
  if (!attached) throw new Error("missing attached");
  const ask = (...ids: string[]) =>
    attached(
      target,
      ids.map((id) => ({ type: TYPE, id })),
    );
  expect(await ask(TABLET.id, "HIDONLY", "PLAIN", "GONE")).toEqual(
    new Map([
      [TABLET.id, true],
      ["HIDONLY", false],
      ["PLAIN", true],
      ["GONE", false],
    ]),
  );
  expect(probe.mock.calls[0]?.[2]).toEqual([
    ...ANDROID_DEVICE_USB_COMMAND,
    JSON.stringify([TABLET.id, "HIDONLY", "PLAIN", "GONE"]),
  ]);
  probe.mockResolvedValueOnce({ ok: false, output: "" });
  expect(await ask(TABLET.id)).toBeUndefined();
  probe.mockResolvedValueOnce({ ok: true, output: "junk" });
  expect(await ask(TABLET.id)).toBeUndefined();
  probe.mockResolvedValueOnce({ ok: true, output: '{"devices":[]}' });
  expect(await ask(TABLET.id)).toBeUndefined();
  probe.mockClear();
  // Invalid serials and other types are never passed on.
  expect(await ask("bad serial; rm")).toBeUndefined();
  expect(
    await attached(target, [{ type: "android.emulator", id: "emulator-5554" }]),
  ).toBeUndefined();
  expect(probe).not.toHaveBeenCalled();
});

/**
 * Runs the real USB script with its registry redirected: Linux reads `root`
 * instead of /sys/bus/usb/devices; macOS gets `plist` as ioreg's output.
 */
function runUsbScript(
  serials: readonly string[],
  registry: { root: string } | { plist: unknown },
) {
  const prelude =
    "root" in registry
      ? `import builtins,os,sys
_R=${JSON.stringify(registry.root)};_B='/sys/bus/usb/devices'
_m=lambda p: _R+p[len(_B):] if isinstance(p,str) and p.startswith(_B) else p
_l=os.listdir;_o=builtins.open
os.listdir=lambda p='.':_l(_m(p));builtins.open=lambda p,*a,**k:_o(_m(p),*a,**k)
sys.platform='linux'
`
      : `import json,plistlib,subprocess,sys
P=plistlib.dumps(json.loads(${JSON.stringify(JSON.stringify(registry.plist))}))
class Done: stdout=P
def run(cmd,**k):
 assert cmd==['/usr/sbin/ioreg','-a','-r','-c','IOUSBHostDevice','-l'],cmd
 return Done()
subprocess.run=run
sys.platform='darwin'
`;
  return new Promise<{ code: number | null; out: string }>(
    (resolve, reject) => {
      const child = spawn(
        "python3",
        [
          "-I",
          "-B",
          "-c",
          `${prelude}exec(${JSON.stringify(ANDROID_DEVICE_USB_SCRIPT)})`,
          JSON.stringify(serials),
        ],
        { stdio: ["ignore", "pipe", "ignore"] },
      );
      let out = "";
      child.stdout.on("data", (b: Buffer) => {
        out += b.toString();
      });
      child.once("error", reject);
      child.once("close", (code) => resolve({ code, out }));
    },
  );
}

test("C-951: the real USB script reads Linux sysfs: the serial with its adb interface, only HID, or not there", async () => {
  const root = await mkdtemp(join(tmpdir(), "cg-usb-sysfs-"));
  try {
    const put = async (dir: string, files: Record<string, string>) => {
      await mkdir(join(root, dir), { recursive: true });
      for (const [name, value] of Object.entries(files))
        await writeFile(join(root, dir, name), `${value}\n`);
    };
    const iface = (c: string, s: string, p: string) => ({
      bInterfaceClass: c,
      bInterfaceSubClass: s,
      bInterfaceProtocol: p,
    });
    await put("usb1", { serial: "0000:00:14.0" });
    await put("1-1", { serial: "15636358020010C" });
    await put("1-1:1.0", iface("ff", "42", "01"));
    await put("1-1:1.1", iface("06", "01", "01"));
    await put("1-2", { serial: "HIDONLY" });
    await put("1-2:1.0", iface("03", "00", "00"));
    await put("1-3", { serial: "BARE" });
    const { code, out } = await runUsbScript(
      ["15636358020010C", "HIDONLY", "BARE", "GONE"],
      { root },
    );
    expect(code).toBe(0);
    expect(JSON.parse(out)).toEqual({
      devices: { "15636358020010C": "adb", HIDONLY: "no_adb", BARE: "usb" },
    });
    // No registry to read: no answer (non-zero exit).
    expect(
      (await runUsbScript(["X"], { root: join(root, "missing") })).code,
    ).not.toBe(0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);

test("C-951: the real USB script reads macOS ioreg: a device behind a hub, its interfaces but not a nested device's", async () => {
  const adb = {
    IOObjectClass: "IOUSBHostInterface",
    bInterfaceNumber: 1,
    bInterfaceClass: 255,
    bInterfaceSubClass: 66,
    bInterfaceProtocol: 1,
  };
  const hid = {
    IOObjectClass: "IOUSBHostInterface",
    bInterfaceNumber: 0,
    bInterfaceClass: 3,
    bInterfaceSubClass: 0,
    bInterfaceProtocol: 0,
  };
  const device = (serial: string, children: unknown[]) => ({
    IOObjectClass: "IOUSBHostDevice",
    idProduct: 1,
    idVendor: 2,
    "USB Serial Number": serial,
    IORegistryEntryChildren: children,
  });
  const plist = [
    {
      IOObjectClass: "IOUSBHostDevice",
      idProduct: 9,
      idVendor: 9,
      "USB Product Name": "Hub",
      IORegistryEntryChildren: [
        { IOObjectClass: "AppleUSBHostCompositeDevice" },
        device("15636358020010C", [
          { IOObjectClass: "AppleUSBHostCompositeDevice" },
          hid,
          adb,
        ]),
        // Only HID; its nested device's adb interface is not its own.
        device("HIDONLY", [hid, device("NESTED", [adb])]),
      ],
    },
    {
      IOObjectClass: "IOUSBHostDevice",
      idProduct: 3,
      idVendor: 4,
      kUSBSerialNumberString: "BARE",
    },
  ];
  const { code, out } = await runUsbScript(
    ["15636358020010C", "HIDONLY", "NESTED", "BARE", "GONE"],
    { plist },
  );
  expect(code).toBe(0);
  expect(JSON.parse(out)).toEqual({
    devices: {
      "15636358020010C": "adb",
      HIDONLY: "no_adb",
      NESTED: "adb",
      BARE: "usb",
    },
  });
}, 20_000);
