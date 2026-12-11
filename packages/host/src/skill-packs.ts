import { spawn } from "node:child_process";
import { join, posix } from "node:path";
import {
  type AssignmentId,
  type CardId,
  type ProjectId,
  parseCapabilityRequirement,
  type RunId,
  type WorkItemRequirements,
} from "@cardigan/domain";
import {
  type LaunchSkillPack,
  SKILL_PACK_NAME,
  SKILL_PACK_VERSION,
} from "@cardigan/roles";
import {
  agentProcessCommand,
  type ExecutionConfig,
} from "@cardigan/runtime-herdr";
import type { Store } from "@cardigan/store";
import { parseDocument } from "yaml";
import { readHostPolicyFile } from "./host-policy-file.js";
import { workerMcpPython } from "./worker-mcp.js";

/**
 * C-968: skill packs (an Agent skill: SKILL.md plus scripts) registered in the
 * host configuration `skill-packs.yaml`, never in a role pack or a project
 * repository. A work item that requires a pack's capability gets it in that
 * Run's session after the host verified the installed copy on the Run's
 * machine against the registered digest; a mismatch installs nothing and
 * raises a notice. Work items without the capability never see it.
 *
 * ```yaml
 * skill_packs:
 *   - name: sound-effects
 *     capability: audio.sfx
 *     source: https://github.com/owoevan-dev/sfx-skill
 *     path: skills/sound-effects
 *     version: 03c0d295b3e7ed5e0b5d51a37b34d178cd4d3a31
 *     sha256: <digest of the skill directory, see SKILL_PACK_CHECK_SCRIPT>
 * ```
 *
 * The installed copy lives at `<skill-pack root>/<version>/<name>/skills/<name>/`
 * on each machine (root `<agentRoot>/libexec/skill-packs`, beside the worker
 * helpers), placed there by the host operator from `source` at `version`.
 */
export const SKILL_PACKS_FILE = "skill-packs.yaml";
export const SKILL_PACK_REJECTED = "skill_pack_rejected";

export interface SkillPackRegistration {
  readonly name: string;
  readonly capability: string;
  /** Where the operator fetches it (repository URL); informational. */
  readonly source: string;
  /** Directory inside `source` that holds SKILL.md; informational. */
  readonly path?: string;
  /** Fixed version or commit. */
  readonly version: string;
  /** Digest of the skill directory (lowercase hex SHA-256). */
  readonly sha256: string;
}

const CAPABILITY_KEY = /^[a-z0-9][a-z0-9._-]{0,63}$/u;
const FIELDS = ["name", "capability", "source", "path", "version", "sha256"];
export const MAX_SKILL_PACKS = 32;

export class SkillPackConfigError extends Error {}

/** Strict parser; the message never echoes the rejected input. */
export function parseSkillPacks(
  source: string,
): readonly SkillPackRegistration[] {
  const invalid = (what: string): never => {
    throw new SkillPackConfigError(`主机 ${SKILL_PACKS_FILE} 无效：${what}`);
  };
  const doc = parseDocument(source, { uniqueKeys: true, strict: true });
  if (doc.errors.length || doc.warnings.length) invalid("不是合法的 YAML");
  const raw: unknown = doc.toJS({ maxAliasCount: 0 });
  if (raw === null || raw === undefined) return [];
  if (
    typeof raw !== "object" ||
    Array.isArray(raw) ||
    Object.keys(raw).some((key) => key !== "skill_packs")
  )
    invalid("顶层只接受 skill_packs");
  const list = (raw as { skill_packs?: unknown }).skill_packs ?? [];
  if (!Array.isArray(list) || list.length > MAX_SKILL_PACKS)
    invalid(`skill_packs 必须是至多 ${MAX_SKILL_PACKS} 项的列表`);
  const names = new Set<string>();
  return (list as unknown[]).map((entry, index) => {
    const at = `第 ${index + 1} 项`;
    if (!entry || typeof entry !== "object" || Array.isArray(entry))
      return invalid(`${at}必须是对象`);
    const record = entry as Record<string, unknown>;
    if (Object.keys(record).some((key) => !FIELDS.includes(key)))
      invalid(`${at}只接受 ${FIELDS.join("、")}`);
    const { name, capability, source, path, version, sha256 } = record;
    if (typeof name !== "string" || !SKILL_PACK_NAME.test(name))
      invalid(`${at}的 name 只能是小写字母、数字和连字符`);
    if (names.has(name as string)) invalid(`${at}的 name 重复`);
    names.add(name as string);
    if (typeof capability !== "string" || !CAPABILITY_KEY.test(capability))
      invalid(`${at}的 capability 不是能力名`);
    if (
      typeof source !== "string" ||
      !/^https:\/\/[^\s]+$/u.test(source) ||
      source.length > 400
    )
      invalid(`${at}的 source 必须是 https 地址`);
    if (
      path !== undefined &&
      (typeof path !== "string" ||
        path.length > 200 ||
        posix.isAbsolute(path) ||
        posix.normalize(path) !== path ||
        path.split("/").some((part) => part === ".." || part === "") ||
        // biome-ignore lint/suspicious/noControlCharactersInRegex: rejected on purpose
        /[\u0000-\u001f\u007f\\]/u.test(path))
    )
      invalid(`${at}的 path 必须是仓库内的相对路径`);
    if (typeof version !== "string" || !SKILL_PACK_VERSION.test(version))
      invalid(`${at}的 version 必须是固定版本或提交号`);
    if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/u.test(sha256))
      invalid(`${at}的 sha256 必须是 64 位小写十六进制`);
    return {
      name: name as string,
      capability: capability as string,
      source: source as string,
      ...(path === undefined ? {} : { path: path as string }),
      version: version as string,
      sha256: sha256 as string,
    };
  });
}

/** The registrations in the host configuration; [] without the file. */
export async function loadSkillPacks(
  configDir?: string,
): Promise<readonly SkillPackRegistration[]> {
  let source: string | undefined;
  try {
    source = await readHostPolicyFile(SKILL_PACKS_FILE, configDir);
  } catch {
    throw new SkillPackConfigError(`无法安全读取主机 ${SKILL_PACKS_FILE}`);
  }
  if (source === undefined) return [];
  try {
    return parseSkillPacks(source);
  } catch (error) {
    if (error instanceof SkillPackConfigError) throw error;
    throw new SkillPackConfigError(`主机 ${SKILL_PACKS_FILE} 无效`);
  }
}

/** Installed copies on the Run's machine, beside the worker helpers. */
export function skillPackRoot(execution: ExecutionConfig): string {
  return execution.mode === "agent-ssh"
    ? posix.join(execution.agentRoot, "libexec", "skill-packs")
    : join(execution.dataDir, "skill-packs");
}
/** The plugin root Claude Code loads: `<root>/<version>/<name>`. */
export function skillPackPluginDir(
  root: string,
  pack: Pick<SkillPackRegistration, "name" | "version">,
): string {
  return posix.join(root, pack.version, pack.name);
}

/**
 * Runs on the Run's machine as the Run account, with only the standard
 * library: `<python> -I -B -c <script> <root> <version> <name> <strict>`.
 * One fixed line leaves it: `skill-pack ok <sha256>` or `skill-pack <problem>`.
 *
 * The plugin root `<root>/<version>/<name>` must hold exactly
 * `skills/<name>/`, so nothing besides the verified skill (no hooks, MCP
 * servers or agents of a plugin) can ride along. The digest is the SHA-256
 * of the `sha256sum` listing of every regular file under `skills/<name>`,
 * paths relative to it, sorted bytewise; on Linux:
 * `cd <dir> && find . -type f -printf '%P\n' | LC_ALL=C sort | xargs -d '\n' sha256sum | sha256sum`.
 * Symlinks, special files and names `sha256sum` would escape are refused.
 * Strict (isolated accounts): the Run account must not own or be able to
 * write any part from `<root>` down, so no Agent can swap it for another Run.
 */
export const SKILL_PACK_CHECK_SCRIPT = `
import hashlib, os, stat, sys
root, version, name, strict = sys.argv[1:5]
strict = strict == "1"
MAX_FILES, MAX_BYTES = 4096, 256 * 1024 * 1024
def done(status):
    print("skill-pack " + status)
    sys.exit(0)
def guarded(path, directory):
    try:
        info = os.lstat(path)
    except FileNotFoundError:
        done("missing")
    if stat.S_ISLNK(info.st_mode):
        done("unsafe")
    if directory and not stat.S_ISDIR(info.st_mode) or not directory and not stat.S_ISREG(info.st_mode):
        done("unsafe")
    if strict and (info.st_uid == os.getuid() or os.access(path, os.W_OK)):
        done("writable")
    return info
plugin = os.path.join(root, version, name)
for path in (root, os.path.join(root, version), plugin):
    guarded(path, True)
if sorted(os.listdir(plugin)) != ["skills"]:
    done("layout")
skills = os.path.join(plugin, "skills")
guarded(skills, True)
if sorted(os.listdir(skills)) != [name]:
    done("layout")
base = os.path.join(skills, name)
guarded(base, True)
if not os.path.isfile(os.path.join(base, "SKILL.md")):
    done("layout")
entries, total = [], 0
pending = [b""]
while pending:
    relative = pending.pop()
    directory = os.path.join(os.fsencode(base), relative) if relative else os.fsencode(base)
    for child in os.listdir(directory):
        if b"\\n" in child or b"\\\\" in child or b"\\r" in child:
            done("unsafe")
        rel = relative + b"/" + child if relative else child
        path = os.path.join(directory, child)
        info = os.lstat(path)
        if stat.S_ISDIR(info.st_mode):
            guarded(path, True)
            pending.append(rel)
            continue
        guarded(path, False)
        total += info.st_size
        if len(entries) >= MAX_FILES or total > MAX_BYTES:
            done("too_large")
        digest = hashlib.sha256()
        with open(path, "rb") as handle:
            for chunk in iter(lambda: handle.read(1 << 20), b""):
                digest.update(chunk)
        entries.append((rel, digest.hexdigest()))
entries.sort()
listing = b"".join(h.encode() + b"  " + rel + b"\\n" for rel, h in entries)
done("ok " + hashlib.sha256(listing).hexdigest())
`;

export type SkillPackCheck =
  | { readonly status: "ok"; readonly sha256: string }
  | {
      readonly status:
        | "missing"
        | "layout"
        | "unsafe"
        | "writable"
        | "too_large"
        | "failed";
    };
const RESULT =
  /^skill-pack (?:ok ([0-9a-f]{64})|(missing|layout|unsafe|writable|too_large))\s*$/u;
export function parseSkillPackCheck(output: string): SkillPackCheck {
  const match = RESULT.exec(output);
  if (!match) return { status: "failed" };
  if (match[1]) return { status: "ok", sha256: match[1] };
  return { status: match[2] as Exclude<SkillPackCheck["status"], "ok"> };
}

export const SKILL_PACK_CHECK_TIMEOUT_MS = 30_000;
const OUTPUT_LIMIT = 256;

/** Run the check on the Run's machine (over the worker login for agent-ssh). */
export async function checkSkillPack(
  execution: ExecutionConfig,
  root: string,
  pack: Pick<SkillPackRegistration, "name" | "version">,
  timeoutMs = SKILL_PACK_CHECK_TIMEOUT_MS,
): Promise<SkillPackCheck> {
  const strict = execution.mode === "agent-ssh";
  const args = [
    "-I",
    "-B",
    "-c",
    SKILL_PACK_CHECK_SCRIPT,
    root,
    pack.version,
    pack.name,
    strict ? "1" : "0",
  ];
  const command =
    execution.mode === "agent-ssh"
      ? await agentProcessCommand(execution, [
          workerMcpPython(execution),
          ...args,
        ])
      : { file: "python3", args };
  const output = await new Promise<string | undefined>((resolve) => {
    let text = "";
    let size = 0;
    const child = spawn(command.file, command.args, {
      stdio: ["ignore", "pipe", "ignore"],
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.byteLength;
      if (size > OUTPUT_LIMIT) child.kill("SIGKILL");
      else text += chunk.toString();
    });
    child.on("error", () => {
      clearTimeout(timer);
      resolve(undefined);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve(code === 0 && size <= OUTPUT_LIMIT ? text : undefined);
    });
  });
  return output === undefined
    ? { status: "failed" }
    : parseSkillPackCheck(output);
}

export interface SkillPackProblem {
  readonly name?: string;
  readonly capability?: string;
  readonly notice: string;
}
export interface LaunchSkillPacks {
  readonly packs: readonly LaunchSkillPack[];
  readonly problems: readonly SkillPackProblem[];
}

const short = (value: string) =>
  /^[0-9a-f]{40,64}$/u.test(value) ? value.slice(0, 12) : value;
const REASON: Record<Exclude<SkillPackCheck["status"], "ok">, string> = {
  missing: "未安装",
  layout: "目录结构不符（插件目录下只能有 skills/<技能名>/，且含 SKILL.md）",
  unsafe: "含符号链接、特殊文件或无法核对的文件名",
  writable: "可被 Agent 账号修改",
  too_large: "超过文件数或大小上限",
  failed: "核验未完成",
};

/**
 * The verified packs for the capabilities this work item requires, and one
 * problem per pack that was not installed. Never throws: a work item without
 * capabilities does not even read the configuration, and every failure only
 * leaves its pack out.
 */
export async function launchSkillPacks(input: {
  readonly configDir?: string | undefined;
  readonly execution: ExecutionConfig;
  readonly machine_id: string;
  readonly requirements: WorkItemRequirements | undefined;
  readonly load?: typeof loadSkillPacks;
  readonly check?: typeof checkSkillPack;
}): Promise<LaunchSkillPacks> {
  const keys = new Set(
    (input.requirements?.capabilities ?? []).flatMap((requirement) => {
      const parsed = parseCapabilityRequirement(requirement);
      return parsed.ok ? [parsed.value.key] : [];
    }),
  );
  if (keys.size === 0) return { packs: [], problems: [] };
  let registered: readonly SkillPackRegistration[];
  try {
    registered = await (input.load ?? loadSkillPacks)(input.configDir);
  } catch (error) {
    return {
      packs: [],
      problems: [
        {
          notice: `${
            error instanceof SkillPackConfigError
              ? error.message
              : `主机 ${SKILL_PACKS_FILE} 无法读取`
          }；本次 Run 未装任何技能包。`,
        },
      ],
    };
  }
  const root = skillPackRoot(input.execution);
  const packs: LaunchSkillPack[] = [];
  const problems: SkillPackProblem[] = [];
  for (const pack of registered.filter((p) => keys.has(p.capability))) {
    const plugin_dir = skillPackPluginDir(root, pack);
    let result: SkillPackCheck;
    try {
      result = await (input.check ?? checkSkillPack)(
        input.execution,
        root,
        pack,
      );
    } catch {
      result = { status: "failed" };
    }
    if (result.status === "ok" && result.sha256 === pack.sha256) {
      packs.push({
        name: pack.name,
        capability: pack.capability,
        version: pack.version,
        plugin_dir,
      });
      continue;
    }
    const reason =
      result.status === "ok"
        ? `摘要不符（登记 ${short(pack.sha256)}，实际 ${short(result.sha256)}）`
        : REASON[result.status];
    problems.push({
      name: pack.name,
      capability: pack.capability,
      notice: `技能包 ${pack.name}（能力 ${pack.capability}，版本 ${short(pack.version)}）在 ${input.machine_id} 的 ${posix.join(plugin_dir, "skills", pack.name)} ${reason}，本次 Run 未装。`,
    });
  }
  return { packs, problems };
}

/**
 * One nonblocking notice (Needs You, and the card's updates) per problem and
 * Run; a retried launch of the same Run does not repeat it.
 */
export function recordSkillPackProblems(
  store: Store,
  input: {
    readonly project: ProjectId;
    readonly card_id?: CardId | undefined;
    readonly run_id: RunId;
    readonly assignment_id: AssignmentId;
    readonly problems: readonly SkillPackProblem[];
    readonly now: string;
  },
): void {
  if (input.problems.length === 0) return;
  store.uow.run((tx) => {
    const seen = store.database.prepare(`SELECT 1 FROM events
      WHERE project_id = ? AND card_id IS ? AND type = ?
      AND json_extract(doc, '$.payload.run_id') = ?
      AND json_extract(doc, '$.payload.notice') = ? LIMIT 1`);
    for (const problem of input.problems) {
      if (
        seen.get(
          input.project,
          input.card_id ?? null,
          SKILL_PACK_REJECTED,
          input.run_id,
          problem.notice,
        )
      )
        continue;
      tx.events.append(input.project, {
        id: tx.ids.nextEventId(),
        seq: tx.ids.nextEventSequence(input.project, input.card_id),
        ...(input.card_id ? { card_id: input.card_id } : {}),
        type: SKILL_PACK_REJECTED,
        actor: { kind: "system", project_id: input.project },
        created_at: input.now,
        payload: {
          notice: problem.notice,
          run_id: input.run_id,
          assignment_id: input.assignment_id,
          ...(problem.name ? { skill_pack: problem.name } : {}),
          ...(problem.capability ? { capability: problem.capability } : {}),
        },
      });
    }
  });
}
