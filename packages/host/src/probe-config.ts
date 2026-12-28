import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
} from "node:fs";
import type {
  ProbeCheck,
  ProbeKind,
  ProbeOperation,
  ProbePolicy,
} from "@cardigan/domain";
import { parse } from "yaml";

export type ProbeProfile = ProbePolicy;
export type ProbeProfiles = Readonly<
  Record<string, Partial<Record<ProbeKind, ProbeProfile>>>
>;
export const PROBE_KINDS = ["github", "config", "ssh"] as const;
/** C-1100: bounded host-owned smoke commands of an `ssh` probe. */
const MAX_SSH_CHECKS = 10;
const MAX_SSH_COMMAND = 4000;
const invalid = (): never => {
  throw new Error("集成探针配置无效");
};
const object = (v: unknown): Record<string, unknown> => {
  if (!v || typeof v !== "object" || Array.isArray(v)) return invalid();
  return v as Record<string, unknown>;
};
const keys = (v: Record<string, unknown>, allowed: readonly string[]) => {
  if (Object.keys(v).some((key) => !allowed.includes(key))) invalid();
};
const number = (v: unknown, fallback: number, max: number) => {
  const n = v ?? fallback;
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1 || n > max)
    return invalid();
  return n;
};
/**
 * No secrets, paths, URLs or free-form environment in a probe profile. Only the
 * `ssh` target names commands: the host operator's smoke steps, run on the
 * project's own merge-gate SSH executor with its check environment (C-1100).
 */
export function parseProbeProfiles(text: string): ProbeProfiles {
  const root = object(parse(text, { maxAliasCount: 0 }));
  keys(root, ["projects"]);
  const result: Record<
    string,
    Partial<Record<ProbeKind, ProbeProfile>>
  > = Object.create(null);
  for (const [project, raw] of Object.entries(object(root.projects))) {
    if (
      !/^[A-Za-z0-9_-]{1,80}$/u.test(project) ||
      ["__proto__", "constructor", "prototype"].includes(project)
    )
      invalid();
    const targets = object(raw);
    keys(targets, PROBE_KINDS);
    const profiles: Partial<Record<ProbeKind, ProbeProfile>> = {};
    result[project] = profiles;
    for (const target of PROBE_KINDS) {
      if (targets[target] === undefined) continue;
      const p = object(targets[target]);
      keys(
        p,
        target === "github"
          ? ["operations", "timeout_ms", "executor", "rest_budget_per_hour"]
          : target === "ssh"
            ? ["operations", "timeout_ms", "checks"]
            : ["operations", "timeout_ms"],
      );
      const ops = p.operations;
      if (
        !Array.isArray(ops) ||
        !ops.length ||
        new Set(ops).size !== ops.length ||
        !ops.every((op) =>
          ["smoke", "status", "cancel", "cleanup"].includes(op),
        )
      )
        invalid();
      if (
        target === "github" &&
        (typeof p.executor !== "string" ||
          !/^[a-z][a-z0-9_-]{0,31}$/u.test(p.executor))
      )
        invalid();
      profiles[target] = {
        operations: ops as ProbeOperation[],
        timeout_ms: number(
          p.timeout_ms,
          target === "config" ? 30_000 : 900_000,
          3_600_000,
        ),
        rest_budget_per_hour: number(p.rest_budget_per_hour, 120, 2000),
        ...(target === "github" ? { executor: p.executor as string } : {}),
        ...(target === "ssh" ? { checks: sshChecks(p.checks) } : {}),
      };
    }
  }
  return result;
}
function sshChecks(value: unknown): ProbeCheck[] {
  if (!Array.isArray(value) || !value.length || value.length > MAX_SSH_CHECKS)
    return invalid();
  const checks = value.map((raw) => {
    const check = object(raw);
    keys(check, ["name", "run", "timeout_ms"]);
    if (
      typeof check.name !== "string" ||
      !/^[a-z][a-z0-9_-]{0,63}$/u.test(check.name) ||
      typeof check.run !== "string" ||
      !check.run.trim() ||
      check.run.length > MAX_SSH_COMMAND ||
      /\p{Cc}/u.test(check.run.replaceAll("\n", ""))
    )
      invalid();
    return {
      name: check.name as string,
      run: check.run as string,
      ...(check.timeout_ms === undefined
        ? {}
        : { timeout_ms: number(check.timeout_ms, 1, 3_600_000) }),
    };
  });
  if (new Set(checks.map((c) => c.name)).size !== checks.length) invalid();
  return checks;
}
/** A missing private file disables all probes. Invalid files fail closed. */
export function loadProbeProfiles(path: string): ProbeProfiles {
  const text = readPrivateConfig(path);
  if (text === undefined) return {};
  try {
    return parseProbeProfiles(text);
  } catch {
    return invalid();
  }
}
/** Host-only 0600 regular file owned by this account; undefined when absent. */
export function readPrivateConfig(path: string): string | undefined {
  let fd: number;
  try {
    fd = openSync(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    return invalid();
  }
  try {
    const st = fstatSync(fd);
    if (
      !st.isFile() ||
      st.nlink !== 1 ||
      st.uid !== process.getuid?.() ||
      (st.mode & 0o7777) !== 0o600 ||
      st.size > 65536
    )
      invalid();
    return readFileSync(fd, "utf8");
  } catch {
    return invalid();
  } finally {
    closeSync(fd);
  }
}
