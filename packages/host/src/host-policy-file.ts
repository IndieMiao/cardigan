import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

/** The host configuration directory; never the project or its worktree. */
export function hostConfigDirectory(configDir?: string): string {
  return resolve(
    configDir ??
      process.env.CARDIGAN_CONFIG_DIR ??
      join(homedir(), ".config", "cardigan"),
  );
}

/**
 * Read one host policy file (at most 1 MiB) that only the host account or
 * root can change: no symlink, not group/world writable, every parent
 * directory likewise (sticky directories excepted). Undefined when the file
 * does not exist; any other problem throws.
 */
export async function readHostPolicyFile(
  name: string,
  configDir?: string,
): Promise<string | undefined> {
  const file = join(hostConfigDirectory(configDir), name);
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const info = await handle.stat();
    if (
      !info.isFile() ||
      ![0, process.getuid?.()].includes(info.uid) ||
      info.mode & 0o022 ||
      info.size > 1024 * 1024
    )
      throw new Error("Unsafe config");
    for (let parent = dirname(file); ; parent = dirname(parent)) {
      const entry = await lstat(parent);
      if (
        !entry.isDirectory() ||
        ![0, process.getuid?.()].includes(entry.uid) ||
        (entry.mode & 0o022 && !(entry.mode & 0o1000))
      )
        throw new Error("Unsafe config directory");
      if (parent === dirname(parent)) break;
    }
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}
