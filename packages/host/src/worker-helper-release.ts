import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Machine } from "@cardigan/domain";

/** The protocol the deployed release announces (`PUBLICATION_PROTOCOL`). */
export const workerPublicationProtocol = 3;
/**
 * C-666: launch admission still starts at protocol 2. The usage report is the
 * only addition of protocol 3, so a protocol-2 helper keeps dispatching (its
 * digest differs, which is only a warning since C-608) and is upgraded; only
 * its usage report is skipped.
 */
export const minimumWorkerPublicationProtocol = 2;
/** C-666: the first protocol whose worker-git.py answers the `usage` report. */
export const workerUsageProtocol = 3;
export const helpers = [
  "worker-files.py",
  "worker-git.py",
  "worker-primitives.py",
] as const;
// A release is immutable for the lifetime of the controller process.
let digests: Readonly<Record<string, string>> | undefined;
export function workerHelperDigests() {
  digests ??= Object.freeze(
    Object.fromEntries(
      helpers.map((name) => [
        name,
        createHash("sha256")
          .update(
            readFileSync(new URL(`../../../deploy/${name}`, import.meta.url)),
          )
          .digest("hex"),
      ]),
    ),
  );
  return digests;
}
export const digestMismatch = "worker helper 与当前部署的 SHA-256 不一致";
export const protocolMismatch = (installed: number) =>
  `worker helper 落后（已装 ${installed}，需要 ${workerPublicationProtocol}）` as const;
/**
 * C-997: the helpers every Git fetch and delivery of a worker goes through
 * (worker-git.py loads worker-primitives.py). Their drift is not described as
 * protocol compatible, whatever the publication protocol says.
 */
export const gitHelpers = ["worker-git.py", "worker-primitives.py"] as const;
/** C-997: suffix of a drift on a machine without the restricted upgrade entry. */
const manual = "，需手动升级";
/** Only the release's own Git helper names, never worker output. */
export const gitHelperMismatch = (names: readonly string[]) =>
  `worker helper ${gitHelpers.filter((n) => names.includes(n)).join("、")} 与当前部署的 SHA-256 不一致，影响拉取与交付`;
const gitName = `(?:${gitHelpers.map((n) => n.replaceAll(".", "\\.")).join("|")})`;
const gitPattern = new RegExp(
  `^worker helper ${gitName}(?:、${gitName})* 与当前部署的 SHA-256 不一致，影响拉取与交付(${manual})?$`,
  "u",
);
/**
 * C-997: the same drift on a machine that cannot upgrade itself: the reason
 * never promises an automatic upgrade. A non-Git drift stays a warning; a Git
 * helper drift stops new launches until the helper is upgraded.
 */
export function manualHelperMismatch(reason: string) {
  return reason === digestMismatch || gitPattern.test(reason)
    ? `${reason}${manual}`
    : reason;
}
/** C-997: the Git helper drift of a machine that cannot upgrade itself. */
export const manualGitHelperMismatch = (reason: string) =>
  gitPattern.exec(reason)?.[1] === manual;
export function helperMismatch(reason: string) {
  return (
    reason === digestMismatch ||
    reason === `${digestMismatch}${manual}` ||
    gitPattern.test(reason) ||
    /^worker helper 落后（已装 [0-9]+，需要 [0-9]+）$/u.test(reason)
  );
}
/** C-997: whether the reason is a drift of the Git helpers (automatic or manual route). */
export const gitHelperDrift = (reason: string) => gitPattern.test(reason);
/** C-997: whether the reason says the machine has to be upgraded by hand. */
export const manualUpgradeReason = (reason: string) =>
  helperMismatch(reason) && reason.endsWith(manual);
/**
 * AGENTS.md: an incompatible helper change must raise the publication
 * protocol. A same-protocol helper with a different digest is therefore
 * compatible: it is upgraded, but never stops dispatch (C-608). C-997: a
 * drifted Git helper on a machine without the restricted upgrade entry is not:
 * nothing would upgrade it, and every fetch would go through it.
 */
export const softHelperMismatch = (reason: string) =>
  reason === digestMismatch ||
  reason === `${digestMismatch}${manual}` ||
  (gitPattern.test(reason) && !manualGitHelperMismatch(reason));
export interface SplitCheck {
  readonly blockers: readonly string[];
  readonly warnings?: readonly string[];
  readonly launch_enabled: boolean;
}
/** Move non-blocking findings out of blockers. */
export function splitHelperWarnings<T extends SplitCheck>(
  check: T,
): T & { warnings: readonly string[] } {
  const soft = check.blockers.filter(softHelperMismatch);
  return {
    ...check,
    blockers: check.blockers.filter((b) => !softHelperMismatch(b)),
    warnings: [...new Set([...(check.warnings ?? []), ...soft])],
  };
}
export const hasHelperMismatch = (check: SplitCheck) =>
  [...check.blockers, ...(check.warnings ?? [])].some(helperMismatch);

/** Capability evidence identifies the probed platform as well as the private runtime binding.
 * Keep this separate from the persisted runtime_ref fingerprint used to address live terminals. */
export function observationFingerprint(
  binding: string | undefined,
  platform: Pick<Machine, "os" | "arch">,
) {
  if (!binding) return undefined;
  return createHash("sha256")
    .update(
      JSON.stringify([
        binding,
        platform.os,
        platform.arch,
        workerPublicationProtocol,
        workerHelperDigests(),
      ]),
    )
    .digest("hex");
}
