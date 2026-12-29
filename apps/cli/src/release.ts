import { isAdminActor, recordExternalRelease } from "@cardigan/domain";
import { openStore } from "@cardigan/store";
import { CliError, EXIT } from "./errors.js";
import {
  announceDataDir,
  resolveActor,
  resolveProject,
  runCommand,
} from "./host.js";
import type { CliIo } from "./io.js";

const USAGE =
  "用法：cardigan release record <版本> --commit <完整SHA> --decision <Q-n> --at <上线时间> --target <目标> [--project <项目>] [--data-dir <目录>]";
const FLAGS = [
  "--commit",
  "--decision",
  "--at",
  "--target",
  "--project",
  "--data-dir",
];
const REQUIRED = ["--commit", "--decision", "--at", "--target"];

/**
 * C-1102: the human operator records a release deployed outside Cardigan
 * (the repository's own deploy workflow) after checking it live, so the
 * version gets a release note. Recording the same release again is a no-op.
 */
export async function runReleaseCommand(
  args: readonly string[],
  io: CliIo,
): Promise<number> {
  const [sub, version, ...rest] = args;
  if (
    sub !== "record" ||
    !version ||
    version.startsWith("--") ||
    rest.length % 2
  )
    throw new CliError(USAGE, EXIT.usage);
  const flags = new Map<string, string>();
  for (let i = 0; i < rest.length; i += 2) {
    const key = rest[i] as string,
      value = rest[i + 1] as string;
    if (!FLAGS.includes(key) || flags.has(key))
      throw new CliError("选项无效或重复。", EXIT.usage, [USAGE]);
    flags.set(key, value);
  }
  const missing = REQUIRED.filter((key) => !flags.get(key)?.trim());
  if (missing.length)
    throw new CliError(`缺少 ${missing.join("、")}。`, EXIT.usage, [USAGE]);
  const at = Date.parse(flags.get("--at") as string);
  if (!Number.isFinite(at))
    throw new CliError(
      "上线时间无法识别，请用 ISO 时间，例如 2026-12-29T16:00:00+08:00。",
      EXIT.usage,
    );
  const store = openStore({
    dataDir: announceDataDir(io, flags.get("--data-dir")),
  });
  try {
    const project_id = resolveProject(store, io, flags.get("--project"));
    const actor = resolveActor(io, project_id, store);
    if (!isAdminActor(actor))
      throw new CliError("外部部署发布只能由人或主机操作员登记。", EXIT.usage);
    const result = runCommand(store, {
      operation: "登记外部部署发布",
      target: version,
      project_id,
      actor,
      reduce: (state, caller, ports) =>
        recordExternalRelease(
          state,
          caller,
          {
            version,
            commit: flags.get("--commit") as string,
            decision_id: flags.get("--decision") as string,
            released_at: new Date(at).toISOString(),
            target: flags.get("--target") as string,
          },
          ports,
        ),
    });
    const r = result.release;
    io.stdout(
      `${project_id} ${r.version}：${result.changed ? "已登记" : "已登记过，未改动"}（提交 ${r.commit.slice(0, 12)}，${r.target}，上线 ${r.released_at}，批准 ${r.decision_id}）。现在可以写这个版本的发版说明。`,
    );
    return EXIT.ok;
  } finally {
    store.close();
  }
}
