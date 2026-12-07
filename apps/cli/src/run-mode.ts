import {
  activeOwner,
  effectiveRunMode,
  isRunMode,
  setRunMode,
} from "@cardigan/domain";
import { persistRunModeEffect, readRunMode, Store } from "@cardigan/store";
import { CliError, EXIT, formatCommandError } from "./errors.js";
import { announceDataDir, resolveGlobalActor, systemClock } from "./host.js";
import type { CliIo } from "./io.js";

const USAGE = [
  "用法（仅人类，写入数据库，运行中的 server 下一轮派工即生效）：",
  "  cardigan mode get",
  "  cardigan mode set normal|slow|rest [--until <时间>] [--patrol-interval <分钟>]",
  "    normal  照常派工，主机运维巡检按主机配置（默认 30 分钟）",
  "    slow    主机运维巡检改用 --patrol-interval（默认 180，范围 30–1440 分钟），其它照常",
  "    rest    不派新 Run、暂停主机运维巡检；在跑的 Run 做完当前这一轮，合并检查、自动合并、自动部署和外部升级通知照常",
  "  --until  到点自动回到 normal：ISO 8601 时间（须带 Z 或时区，如 2026-12-08T09:00+08:00），或相对时长 90m、8h、2d",
  "  get 输出 JSON；patrol_interval_minutes 在 normal 时为 null（按主机配置），rest 时为 null（巡检暂停）。",
].join("\n");

const ABSOLUTE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/u;
const RELATIVE = /^(\d+)([mhd])$/u;
const UNIT_MS = { m: 60_000, h: 3_600_000, d: 86_400_000 } as const;

/** `--until` as a canonical UTC instant; the domain checks it is in the future. */
export function parseUntil(text: string, now: string): string {
  const relative = RELATIVE.exec(text);
  const at = relative
    ? Date.parse(now) +
      Number(relative[1]) * UNIT_MS[relative[2] as keyof typeof UNIT_MS]
    : ABSOLUTE.test(text)
      ? Date.parse(text)
      : Number.NaN;
  if (!Number.isFinite(at) || at > 8.64e15)
    throw new CliError(
      "--until 须是带时区的 ISO 8601 时间或相对时长（如 90m、8h、2d）",
      EXIT.usage,
    );
  return new Date(at).toISOString();
}

function parseArgs(args: readonly string[]) {
  const positionals: string[] = [];
  const values = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }
    const [name, inline] = arg.slice(2).split(/=(.*)/su, 2) as [
      string,
      string | undefined,
    ];
    if (!["until", "patrol-interval", "data-dir"].includes(name))
      throw new CliError(`不接受 --${name}`, EXIT.usage);
    const value = inline ?? args[++i];
    if (value === undefined)
      throw new CliError(`--${name} 需要一个值`, EXIT.usage);
    values.set(name, value);
  }
  return { positionals, values };
}

function view(store: Store, now: string) {
  const setting = readRunMode(store.database);
  const mode = effectiveRunMode(setting, now);
  return {
    mode: mode.mode,
    until: mode.until,
    patrol_interval_minutes: mode.patrol_interval_minutes,
    updated_at: setting?.updated_at ?? null,
    updated_by: setting?.updated_by ?? null,
  };
}

/** C-896: `cardigan mode get|set`; switching is human only and audited. */
export async function runModeCommand(
  args: readonly string[],
  io: CliIo,
): Promise<number> {
  const [sub, ...rest] = args;
  if (
    !["get", "set"].includes(sub ?? "") ||
    args.includes("--help") ||
    args.includes("-h")
  ) {
    io.stdout(USAGE);
    return sub === undefined || args.includes("--help") || args.includes("-h")
      ? EXIT.ok
      : EXIT.usage;
  }
  const actor = resolveGlobalActor(io);
  const { positionals, values } = parseArgs(rest);
  if (sub === "get" ? positionals.length !== 0 : positionals.length !== 1)
    throw new CliError(USAGE, EXIT.usage);
  if (sub === "get" && (values.has("until") || values.has("patrol-interval")))
    throw new CliError("get 不接受 --until 或 --patrol-interval", EXIT.usage);
  const mode = positionals[0];
  if (sub === "set" && !isRunMode(mode))
    throw new CliError("运行模式只能是 normal、slow 或 rest", EXIT.usage);
  const now = systemClock.now();
  const untilText = values.get("until");
  const until =
    untilText === undefined ? undefined : parseUntil(untilText, now);
  const intervalText = values.get("patrol-interval");
  if (intervalText !== undefined && !/^\d+$/u.test(intervalText))
    throw new CliError("--patrol-interval 须是整数分钟", EXIT.usage);
  const dataDir = announceDataDir(io, values.get("data-dir"));
  const store = Store.open({ dataDir });
  try {
    if (sub === "get") {
      io.stdout(
        JSON.stringify(
          store.uow.read(() => view(store, now)),
          null,
          2,
        ),
      );
      return EXIT.ok;
    }
    const saved = store.uow.run((tx) => {
      const owner = activeOwner(tx.members.list());
      if (!owner) throw new CliError("没有有效的所有者成员", EXIT.failure);
      const effect = setRunMode(
        actor,
        {
          mode: mode as string,
          until,
          ...(intervalText === undefined
            ? {}
            : { patrol_interval_minutes: Number(intervalText) }),
        },
        {
          current: readRunMode(store.database),
          member_id: owner.id,
          clock: systemClock,
          ids: tx.global_ids,
        },
      );
      if (!effect.ok)
        throw new CliError(
          formatCommandError("切换运行模式", mode as string, effect.error),
          EXIT.usage,
        );
      persistRunModeEffect(store.database, tx, effect.value);
      return view(store, systemClock.now());
    });
    io.stdout(JSON.stringify(saved, null, 2));
    return EXIT.ok;
  } finally {
    store.close();
  }
}
