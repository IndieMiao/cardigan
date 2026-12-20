import {
  loadRuntimeWorkers,
  missingHarnessGuidance,
  missingProjectHarnesses,
  type ProjectHarnessUse,
  projectHarnessUses,
  runtimeWorkersPath,
} from "@cardigan/host";
import { readMachineObservations, type Store } from "@cardigan/store";
import { loadOptionalConfigSync } from "./config.js";
import type { CliIo } from "./io.js";
import { cliLaunchPaths } from "./paths.js";

/**
 * C-1061: harnesses the project's launch profiles use that the machine's
 * latest observation did not verify. Without a readable launch.yaml nothing
 * can be attributed to the project, so nothing is required.
 */
export function missingWorkerHarnesses(
  io: CliIo,
  store: Store,
  dataDir: string,
  project: string,
  machine: string,
  note: (line: string) => void,
): readonly ProjectHarnessUse[] {
  let launch: ReturnType<typeof loadOptionalConfigSync>;
  try {
    launch = loadOptionalConfigSync(cliLaunchPaths(io, dataDir));
  } catch {
    note(
      "harnesses: skipped (launch_config_unreadable)\n读不了 launch.yaml，未核对本项目启动配置要用的 harness。",
    );
    return [];
  }
  return missingProjectHarnesses(
    projectHarnessUses(store, project, launch, machine),
    readMachineObservations(store, project, machine).capabilities,
  );
}

/** `machine check`: the same requirement, worded for that command. */
export function machineHarnessFailure(
  io: CliIo,
  store: Store,
  dataDir: string,
  project: string,
  machine: string,
): string | undefined {
  const missing = missingWorkerHarnesses(
    io,
    store,
    dataDir,
    project,
    machine,
    io.stderr,
  );
  if (!missing.length) return undefined;
  let worker: ReturnType<typeof loadRuntimeWorkers>[number] | undefined;
  try {
    worker = loadRuntimeWorkers(dataDir, runtimeWorkersPath(io.env)).find(
      (w) => w.project_id === project && w.machine_id === machine,
    );
  } catch {
    worker = undefined;
  }
  return missingHarnessGuidance(missing, {
    user: worker?.execution.user,
    path: worker?.execution.path,
    recheck: `cardigan machine check ${machine} --project ${project}`,
  });
}
