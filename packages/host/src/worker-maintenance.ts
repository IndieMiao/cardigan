import {
  type Clock,
  type HumanAction,
  requestDeploymentAction,
  resolveWorkerMaintenanceAction,
  retireVerifiedHelperAction,
} from "@cardigan/domain";
import { loadCommandState, persistEffect, unwrap } from "@cardigan/mcp-server";
import type { Store, StoreTransactionContext } from "@cardigan/store";
import {
  manualGitHelperMismatch,
  workerHelperDigests,
} from "./worker-helper-release.js";

export function notifyWorkerMaintenance(
  tx: StoreTransactionContext,
  project: string,
  clock: Clock,
  key: string,
  instructions: string,
  fields: Pick<HumanAction, "terminal" | "helper_upgrade"> = {},
) {
  persistEffect(
    tx,
    project,
    unwrap(
      requestDeploymentAction(
        loadCommandState(tx, project),
        { kind: "system", project_id: project },
        { key, reason: "worker_maintenance", instructions, ...fields },
        { ids: tx.ids, clock },
      ),
    ),
  );
}
/** C-1028: close the open readiness notice of this key; a no-op when none is open. */
export function resolveWorkerMaintenance(
  tx: StoreTransactionContext,
  project: string,
  clock: Clock,
  key: string,
  text: string,
) {
  persistEffect(
    tx,
    project,
    unwrap(
      resolveWorkerMaintenanceAction(
        loadCommandState(tx, project),
        { kind: "system", project_id: project },
        { key, text },
        { ids: tx.ids, clock },
      ),
    ),
  );
}
export const manualUpgradeKey = (machine: string) =>
  `worker-helper:${machine}:${Object.values(workerHelperDigests()).join(":")}`;

export function retireManualUpgrade(
  tx: StoreTransactionContext,
  project: string,
  machine: string,
  binding: string,
  clock: Clock,
) {
  persistEffect(
    tx,
    project,
    unwrap(
      retireVerifiedHelperAction(
        loadCommandState(tx, project),
        { kind: "system", project_id: project },
        { machine_id: machine, binding, key: manualUpgradeKey(machine) },
        { ids: tx.ids, clock },
      ),
    ),
  );
}
export function notifyHelperMismatch(
  tx: StoreTransactionContext,
  project: string,
  machine: string,
  clock: Clock,
  reason: string,
  fields: Pick<HumanAction, "terminal" | "helper_upgrade">,
) {
  const digests = workerHelperDigests();
  notifyWorkerMaintenance(
    tx,
    project,
    clock,
    manualUpgradeKey(machine),
    `项目 ${project} 的机器 ${machine}：${reason}。${fields.terminal ? (manualGitHelperMismatch(reason) ? "系统已暂停向该机器派发新任务，进行中的任务不打断。暂存已就绪：确认无活跃任务后，登录目标机执行下方命令；下次检查确认一致后自动恢复派发。" : "暂存已就绪。请先暂停派发、确认无活跃任务，再登录目标机执行下方命令。") : "发行材料暂存失败，没有可执行命令。请主机运维核对 worker 连接；下次巡检会重试。"}\n${Object.entries(
      digests,
    )
      .map(([name, sha]) => `${sha}  ${name}`)
      .join("\n")}`,
    fields,
  );
}
// Called in the publication transition transaction, once per generation outcome.
export function workerPreparationOutcome(
  store: Store,
  tx: StoreTransactionContext,
  project: string,
  machine: string,
  target: string,
  clock: Clock,
  failure: string | null,
  policy = { failures: 3, duration_ms: 30 * 60 * 1000 },
) {
  if (failure === null) {
    store.database
      .prepare(
        "DELETE FROM worker_preparation_health WHERE project_id=? AND machine_id=? AND target=?",
      )
      .run(project, machine, target);
    return;
  }
  const now = clock.now();
  const previous = store.database
    .prepare(
      "SELECT failures,cooldown_until FROM worker_preparation_health WHERE project_id=? AND machine_id=? AND target=?",
    )
    .get(project, machine, target);
  const expired =
    typeof previous?.cooldown_until === "string" &&
    previous.cooldown_until <= now;
  const count = previous && !expired ? Number(previous.failures) + 1 : 1;
  const until =
    count >= policy.failures
      ? new Date(Date.parse(now) + policy.duration_ms).toISOString()
      : null;
  store.database
    .prepare(`INSERT INTO worker_preparation_health VALUES (?,?,?,?,?)
    ON CONFLICT(project_id,machine_id,target) DO UPDATE SET failures=excluded.failures, cooldown_until=excluded.cooldown_until`)
    .run(project, machine, target, count, until);
  // C-1060: no evidence yet means this was a first launch; placement now
  // skips the worker (`first_preparation: failed`), so say why and how to
  // resume. A cooldown notice opened by the same failure already covers it.
  if (
    count === 1 &&
    count !== policy.failures &&
    !hasObservedPreparation(store, project, machine)
  )
    notifyWorkerMaintenance(
      tx,
      project,
      clock,
      firstPreparationKey(machine, target),
      `机器 ${machine} 首次启动准备失败，本项目在这台机器上还没有工作树准备证据，本次未登记。自动选机不再选它首发，照常选其它机器。原因：${failure}。请主机运维修复远程环境后用 --machine ${machine} 显式指派一张小卡，成功后自动登记证据并恢复自动选机。`,
    );
  if (count === policy.failures)
    notifyWorkerMaintenance(
      tx,
      project,
      clock,
      `worker-cooldown:${machine}:${target}`,
      `机器 ${machine} 连续 ${count} 次启动准备失败，自动选机冷却至 ${until}。最近原因：${failure}。请主机运维检查远程环境，修复后核对启动。`,
    );
}
const firstPreparationKey = (machine: string, target: string) =>
  `worker-first-preparation:${machine}:${target}`;

function hasObservedPreparation(
  store: Store,
  project: string,
  machine: string,
): boolean {
  return !!store.database
    .prepare(
      "SELECT 1 FROM worktree_preparation_evidence WHERE project_id=? AND machine_id=?",
    )
    .get(project, machine);
}

/** C-1060: worker-side preparation failures on this exact binding since its last success. */
export function workerPreparationFailures(
  store: Store,
  project: string,
  machine: string,
  target: string,
): number {
  const row = store.database
    .prepare(
      "SELECT failures FROM worker_preparation_health WHERE project_id=? AND machine_id=? AND target=?",
    )
    .get(project, machine, target);
  return row ? Number(row.failures) : 0;
}

export function workerCooldown(
  store: Store,
  project: string,
  machine: string,
  target: string,
  now: string,
) {
  const row = store.database
    .prepare(
      "SELECT cooldown_until FROM worker_preparation_health WHERE project_id=? AND machine_id=? AND target=? AND cooldown_until>?",
    )
    .get(project, machine, target, now);
  return row ? { preparation_cooldown_until: String(row.cooldown_until) } : {};
}
