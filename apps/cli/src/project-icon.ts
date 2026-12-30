import { type ProjectId, projectIconViews } from "@cardigan/domain";
import { Store } from "@cardigan/store";
import { CliError, EXIT, formatCommandError } from "./errors.js";
import { announceDataDir, resolveGlobalActor } from "./host.js";
import type { CliIo } from "./io.js";

const USAGE = [
  "用法：cardigan project icon <项目> [<emoji> | --clear] [--data-dir <目录>]",
  "",
  "不带取值时显示当前图标；<emoji> 设为该 emoji（单个），--clear 恢复默认图标。",
].join("\n");

/**
 * C-1104: `cardigan project icon <p> [<emoji>|--clear]` — show, set or
 * clear the project icon. Human-only, like the Workbench owner route.
 */
export async function runProjectIcon(
  args: readonly string[],
  io: CliIo,
): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    io.stdout(USAGE);
    return EXIT.ok;
  }
  resolveGlobalActor(io);
  let clear = false;
  let dataDir: string | undefined;
  const positionals: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (arg === "--clear") clear = true;
    else if (arg === "--data-dir") {
      const value = args[++i];
      if (value === undefined || value.startsWith("--"))
        throw new CliError("--data-dir 需要一个值", EXIT.usage, [USAGE]);
      dataDir = value;
    } else if (arg.startsWith("--"))
      throw new CliError(`不认识的参数：${arg}`, EXIT.usage, [USAGE]);
    else positionals.push(arg);
  }
  const [requested, icon] = positionals;
  if (
    requested === undefined ||
    positionals.length > 2 ||
    (clear && icon !== undefined)
  )
    throw new CliError("需要项目，以及一个 emoji 或 --clear", EXIT.usage, [
      USAGE,
    ]);
  const store = Store.open({ dataDir: announceDataDir(io, dataDir) });
  try {
    const project =
      store.getProject(requested as ProjectId) ??
      store.projectByCode(requested);
    if (project === undefined)
      throw new CliError(`项目 ${requested} 不存在`, EXIT.usage);
    if (clear || icon !== undefined) {
      const result = store.setProjectIcon(
        project.id,
        clear ? null : (icon ?? null),
      );
      if (!result.ok)
        throw new CliError(
          formatCommandError("设置项目图标", project.id, result.error),
          EXIT.usage,
        );
    }
    const view = projectIconViews(store.listProjects()).get(project.id);
    if (view === undefined)
      throw new CliError(`项目 ${requested} 不存在`, EXIT.usage);
    const shown = `${view.icon}${view.icon_is_default ? "（默认）" : ""}`;
    io.stdout(
      clear
        ? `项目 ${project.id} 已恢复默认图标：${view.icon}`
        : icon !== undefined
          ? `项目 ${project.id} 的图标已设为 ${view.icon}`
          : `项目 ${project.id} 的图标：${shown}`,
    );
    return EXIT.ok;
  } finally {
    store.close();
  }
}
