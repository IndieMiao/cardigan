import { posix } from "node:path";
import type { Harness } from "@cardigan/domain";

/**
 * C-968: a skill pack the host verified (by digest, on the Run's machine) for
 * a capability this work item requires. Claude Code loads it as a
 * session-only plugin (`--plugin-dir`); harnesses without such a mechanism
 * get the path of its SKILL.md in the Core Prompt. Nothing is written into
 * the role pack or the project repository.
 */
export interface LaunchSkillPack {
  /** Skill name (`sound-effects`): `<plugin_dir>/skills/<name>/SKILL.md`. */
  readonly name: string;
  /** The required capability that selected it (`audio.sfx`). */
  readonly capability: string;
  /** Registered fixed version or commit. */
  readonly version: string;
  /** Absolute plugin root on the Run's machine. */
  readonly plugin_dir: string;
}

export const SKILL_PACK_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/u;
export const SKILL_PACK_VERSION = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const CAPABILITY = /^[a-z0-9][a-z0-9._-]{0,63}$/u;

/** Valid, unique packs in their given order; anything else is dropped. */
export function validSkillPacks(
  packs: readonly LaunchSkillPack[] | undefined,
): readonly LaunchSkillPack[] {
  const seen = new Set<string>();
  return (packs ?? []).filter((pack) => {
    if (
      !SKILL_PACK_NAME.test(pack.name) ||
      !SKILL_PACK_VERSION.test(pack.version) ||
      !CAPABILITY.test(pack.capability) ||
      !posix.isAbsolute(pack.plugin_dir) ||
      posix.normalize(pack.plugin_dir) !== pack.plugin_dir ||
      // biome-ignore lint/suspicious/noControlCharactersInRegex: rejected on purpose
      /[\u0000-\u001f\u007f]/u.test(pack.plugin_dir) ||
      seen.has(pack.name)
    )
      return false;
    seen.add(pack.name);
    return true;
  });
}

const shortVersion = (version: string) =>
  /^[0-9a-f]{40,64}$/u.test(version) ? version.slice(0, 12) : version;

/** Claude Code: one `--plugin-dir` per pack (single-valued, repeatable). */
export function skillPackArgs(
  packs: readonly LaunchSkillPack[] | undefined,
): string[] {
  return validSkillPacks(packs).flatMap((pack) => [
    "--plugin-dir",
    pack.plugin_dir,
  ]);
}

/**
 * The Core Prompt block; "" without packs, so other launches stay
 * byte-identical. Claude Code lists the plugin skill natively
 * (`<plugin directory name>:<skill>`); other harnesses read SKILL.md.
 */
export function skillPacksPrompt(
  packs: readonly LaunchSkillPack[] | undefined,
  harness: Harness,
): string {
  const valid = validSkillPacks(packs);
  if (valid.length === 0) return "";
  const native = harness === "claude-code";
  return [
    "",
    "",
    native
      ? "本次 Run 按工作项声明的能力装好了下列技能，用到时用 Skill 工具调用；不要把技能包复制进项目仓库："
      : "本次 Run 按工作项声明的能力准备了下列技能包，用到时先读对应的 SKILL.md 并照做（其中的相对路径以它所在目录为准）；不要把技能包复制进项目仓库：",
    ...valid.map((pack) => {
      const label = `（能力 ${pack.capability}，版本 ${shortVersion(pack.version)}）`;
      return native
        ? `- ${posix.basename(pack.plugin_dir)}:${pack.name}${label}`
        : `- ${pack.name}${label}：${posix.join(pack.plugin_dir, "skills", pack.name, "SKILL.md")}`;
    }),
  ].join("\n");
}
