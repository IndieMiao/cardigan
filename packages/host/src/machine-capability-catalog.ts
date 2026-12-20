import { dirname, join } from "node:path";
import { isAlternativeCapability, isDeviceKey } from "@cardigan/domain";
import { getHarnessAdapter, HARNESSES } from "@cardigan/roles";
import {
  type CapabilityCommand,
  chromiumSearch,
  VERSION_PATTERN,
} from "./chromium-search.js";
import { DEVICE_TYPES } from "./device-providers.js";
import { runtimeWorkersPath } from "./runtime-workers-config.js";
import { WEBKIT_UNUSABLE_REASON, webkitSearch } from "./webkit-search.js";
import { readOnboardingYaml } from "./worker-onboarding-config.js";

export interface CapabilityDefinition {
  readonly key: string;
  readonly os: readonly ("linux" | "darwin")[];
  readonly check: CapabilityCommand;
  readonly version?: CapabilityCommand;
  readonly parseVersion: (output: string) => string | null;
  readonly acceptsOutput?: (output: string) => boolean;
  /**
   * Readable reason kept with the observation; output is undefined when the
   * command failed. A browser search asks only when it found an installation
   * that failed its launch smoke.
   */
  readonly failureReason?: (output: string | undefined) => string | undefined;
}
const versionRegex = new RegExp(VERSION_PATTERN, "u");
/** Never persist a banner, account name, credential, or arbitrary command output. */
export function parseCapabilityVersion(output: string): string | null {
  return versionRegex.exec(output)?.[1] ?? null;
}
function tool(
  key: string,
  command: CapabilityCommand,
  os: CapabilityDefinition["os"] = ["linux", "darwin"],
): CapabilityDefinition {
  return {
    key,
    os,
    check: command,
    version: command,
    parseVersion: parseCapabilityVersion,
  };
}
function chromiumCapability(os: string, browsersPath?: string) {
  return tool("browser.chromium", chromiumSearch(os, browsersPath));
}
/** C-1066: the version is the Playwright WebKit revision that passed the smoke. */
function webkitCapability(os: string): CapabilityDefinition {
  return {
    ...tool("browser.webkit", webkitSearch(os)),
    parseVersion: (output) => /^[0-9]{1,6}$/u.exec(output)?.[0] ?? null,
    failureReason: () => WEBKIT_UNUSABLE_REASON,
  };
}
export const BUILTIN_MACHINE_CAPABILITIES: readonly CapabilityDefinition[] = [
  ...HARNESSES.map((harness) => {
    const { binary, versionArgs } = getHarnessAdapter(harness);
    return tool(`harness.${harness}`, [binary, ...versionArgs]);
  }),
  tool("blender", ["blender", "--version"]),
  tool("godot", ["godot", "--version"]),
  tool(
    "gpu.nvidia",
    ["nvidia-smi", "--query-gpu=driver_version", "--format=csv,noheader"],
    ["linux"],
  ),
  {
    ...tool("gpu.apple", ["/usr/bin/sw_vers", "-productVersion"], ["darwin"]),
    check: [
      "/bin/sh",
      "-c",
      "/usr/sbin/system_profiler SPDisplaysDataType | /usr/bin/grep -q 'Chipset Model: Apple'",
    ],
  },
  tool("android.sdk", ["adb", "version"]),
  tool("android.emulator", ["emulator", "-version"]),
  tool("xcode", ["xcodebuild", "-version"], ["darwin"]),
  {
    ...tool("ios.simulator", ["xcodebuild", "-version"], ["darwin"]),
    // `--json` lists every supported device type per runtime (~40 KB with two
    // runtimes), past the worker's 16 KB output bound; the text form is one
    // line per available runtime.
    check: ["xcrun", "simctl", "list", "runtimes", "available"],
    acceptsOutput: (output) =>
      output
        .split("\n")
        .some(
          (line) =>
            !line.includes("unavailable") &&
            / - com\.apple\.CoreSimulator\.SimRuntime\.iOS-\S+\s*$/u.test(line),
        ),
  },
  tool("docker", ["docker", "version", "--format", "{{.Server.Version}}"]),
  tool("node", ["node", "--version"]),
  tool("python", ["python3", "--version"]),
  chromiumCapability(process.platform),
  webkitCapability(process.platform),
];
const invalid = (): never => {
  throw new Error("Machine capability configuration invalid");
};
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return invalid();
  return value as Record<string, unknown>;
}
function command(value: unknown): readonly string[] {
  if (
    !Array.isArray(value) ||
    !value.length ||
    value.length > 32 ||
    value.some(
      (v) => typeof v !== "string" || v.length > 1024 || /\p{Cc}/u.test(v),
    ) ||
    !value[0]
  )
    return invalid();
  return value;
}
export function parseMachineCapabilityCatalog(
  value: unknown,
  browsersPath?: string,
  os: string = process.platform,
): readonly CapabilityDefinition[] {
  const builtins =
    browsersPath || os !== process.platform
      ? BUILTIN_MACHINE_CAPABILITIES.map((entry) =>
          entry.key === "browser.chromium"
            ? chromiumCapability(os, browsersPath)
            : entry.key === "browser.webkit"
              ? webkitCapability(os)
              : entry,
        )
      : BUILTIN_MACHINE_CAPABILITIES;
  if (value === undefined) return builtins;
  const raw = object(value);
  if (
    raw.version !== 1 ||
    Object.keys(raw).some((k) => !["version", "capabilities"].includes(k))
  )
    return invalid();
  const custom = Object.entries(object(raw.capabilities));
  if (custom.length > 64) return invalid();
  return [
    ...builtins,
    ...custom.map(([key, value]) => {
      if (
        !/^[a-z][a-z0-9.-]{0,63}$/u.test(key) ||
        BUILTIN_MACHINE_CAPABILITIES.some((c) => c.key === key) ||
        // C-813: device keys come from the device providers only.
        DEVICE_TYPES.some((type) => isDeviceKey(type, key)) ||
        // C-815: alternatives are rolled up from their options.
        isAlternativeCapability(key)
      )
        return invalid();
      const entry = object(value);
      if (
        Object.keys(entry).some((k) => !["os", "check", "version"].includes(k))
      )
        return invalid();
      const os = entry.os ?? ["linux", "darwin"];
      if (
        !Array.isArray(os) ||
        !os.length ||
        os.some((v) => !["linux", "darwin"].includes(v))
      )
        return invalid();
      return {
        key,
        os: os as CapabilityDefinition["os"],
        check: command(entry.check),
        ...(entry.version === undefined
          ? {}
          : { version: command(entry.version) }),
        parseVersion: parseCapabilityVersion,
      };
    }),
  ];
}
/** Host-owned 0600 file under the private configuration directory, never project YAML. */
export function loadMachineCapabilityCatalog(
  env: NodeJS.ProcessEnv = process.env,
  browsersPath?: string,
  os: string = process.platform,
) {
  try {
    return parseMachineCapabilityCatalog(
      readOnboardingYaml(
        join(dirname(runtimeWorkersPath(env)), "machine-capabilities.yaml"),
      ),
      browsersPath,
      os,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return parseMachineCapabilityCatalog(undefined, browsersPath, os);
    throw new Error("Machine capability configuration invalid");
  }
}
/** C-843: GPU capabilities and the vendor a device's GPU name must show. */
const GPU_VENDORS: ReadonlyMap<string, RegExp> = new Map([
  ["gpu.nvidia", /\bnvidia\b/iu],
  ["gpu.apple", /\bapple\b/iu],
]);
/**
 * Whether to suggest installing `key` on a device that reported the GPU
 * names `gpu`: a GPU capability needs a GPU of its vendor. Without a report
 * nothing is known, so nothing is filtered.
 */
export function suggestedForGpu(key: string, gpu: string | undefined) {
  const vendor = GPU_VENDORS.get(key);
  return !vendor || gpu === undefined || vendor.test(gpu);
}
