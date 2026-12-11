import { parseDocument } from "yaml";
import { readHostPolicyFile } from "./host-policy-file.js";

/** Host policy, never discovered from the project or its worktree. */
export async function loadAgentTestWorkers(
  configDir?: string,
): Promise<number> {
  let source: string | undefined;
  try {
    source = await readHostPolicyFile("agent-tests.yaml", configDir);
  } catch {
    throw new Error("无法安全读取主机 agent-tests.yaml，拒绝启动员工会话");
  }
  if (source === undefined) return 4;
  try {
    const doc = parseDocument(source, { uniqueKeys: true, strict: true });
    if (doc.errors.length || doc.warnings.length)
      throw new Error("Invalid YAML");
    const raw = doc.toJS({ maxAliasCount: 0 });
    if (
      !raw ||
      typeof raw !== "object" ||
      Array.isArray(raw) ||
      Object.keys(raw).some((key) => key !== "max_workers")
    )
      throw new Error("Invalid fields");
    const workers = raw.max_workers === undefined ? 4 : raw.max_workers;
    if (!Number.isSafeInteger(workers) || workers < 1)
      throw new Error("Invalid workers");
    return workers;
  } catch {
    throw new Error(
      "主机 agent-tests.yaml 只接受正整数 max_workers；配置无效，拒绝启动员工会话",
    );
  }
}
