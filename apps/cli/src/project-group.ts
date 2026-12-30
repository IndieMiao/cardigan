import {
  clearProjectGroup,
  projectGroups,
  Store,
  setProjectGroup,
} from "@cardigan/store";
import { CliError, EXIT, formatCommandError } from "./errors.js";
import {
  announceDataDir,
  globalActorIn,
  resolveGlobalActor,
  systemClock,
} from "./host.js";
import type { CliIo } from "./io.js";

const USAGE = [
  "用法：",
  "  cardigan project group set <组名> --projects <项目>,<项目>[,…]",
  "  cardigan project group clear <组名>",
  "  cardigan project group list",
  "同组项目的常驻 PM（Office、Ops）能只读对方的卡片；一个项目最多属于一个组。仅限人类（所有者）操作。",
].join("\n");

/**
 * C-1106: `cardigan project group set|clear|list`. Human only: a Token is
 * refused here and in `CLI_TOOLS`; the rules are the domain's
 * (`planProjectGroupSet`) and the write records a global audit event.
 */
export async function runProjectGroupCommand(
  args: readonly string[],
  io: CliIo,
): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    io.stdout(USAGE);
    return EXIT.ok;
  }
  resolveGlobalActor(io);
  const [sub, ...rest] = args;
  const positionals: string[] = [];
  const flags: Record<string, string> = {};
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i] as string;
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }
    const value = rest[i + 1];
    if (!["--projects", "--data-dir"].includes(arg) || value === undefined)
      throw new CliError(
        value === undefined ? `${arg} 需要一个值` : `不认识的选项：${arg}`,
        EXIT.usage,
        [USAGE],
      );
    flags[arg.slice(2)] = value;
    i++;
  }
  const shape =
    sub === "set"
      ? positionals.length === 1 && flags.projects !== undefined
      : sub === "clear"
        ? positionals.length === 1 && flags.projects === undefined
        : sub === "list" &&
          positionals.length === 0 &&
          flags.projects === undefined;
  if (!shape)
    throw new CliError(
      "用法：cardigan project group set|clear|list",
      EXIT.usage,
      [USAGE],
    );
  const dataDir = announceDataDir(io, flags["data-dir"]);
  const store = Store.open({ dataDir });
  try {
    if (sub === "list") {
      const groups = projectGroups(store.database);
      if (groups.length === 0) {
        io.stdout("没有项目组");
        return EXIT.ok;
      }
      for (const group of groups)
        io.stdout(`${group.name}：${group.projects.join("、")}`);
      return EXIT.ok;
    }
    const name = positionals[0] as string;
    const at = systemClock.now();
    if (sub === "set") {
      const projects = (flags.projects as string)
        .split(",")
        .map((p) => p.trim())
        .filter(Boolean);
      const result = setProjectGroup(store, globalActorIn, {
        name,
        projects,
        at,
      });
      if (!result.ok)
        throw new CliError(
          formatCommandError("设置项目组", name, result.error),
          EXIT.usage,
        );
      io.stdout(
        `项目组 ${result.value.name}：${result.value.projects.join("、")}`,
      );
      return EXIT.ok;
    }
    const result = clearProjectGroup(store, globalActorIn, { name, at });
    if (!result.ok)
      throw new CliError(
        formatCommandError("解散项目组", name, result.error),
        EXIT.usage,
      );
    io.stdout(
      `已解散项目组 ${result.value.name}（${result.value.projects.join("、")}）`,
    );
    return EXIT.ok;
  } finally {
    store.close();
  }
}
