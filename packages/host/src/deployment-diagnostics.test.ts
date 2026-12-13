import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Assignment,
  createHostOpsAssignment,
  HOST_OPS_ROLE_TOOLS,
  type Runtime,
} from "@cardigan/domain";
import {
  authenticate,
  hostOpsTools,
  loadCommandState,
  persistEffect,
  type ToolContext,
  unwrap,
} from "@cardigan/mcp-server";
import { Store } from "@cardigan/store";
import { expect, test, vi } from "vitest";
import {
  writeDeploymentRecord,
  writeDeploymentStop,
  writeServerLogAudit,
} from "./deployment-audit.js";
import { DeploymentBuildLog } from "./deployment-log.js";
import { HostOpsService } from "./host-ops.js";

test("host ops reads deployment evidence without mutation, cross-project access or execution privileges", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "cg-deployment-diagnostics-"));
  const store = Store.open({ dataDir });
  const project = "cardigan";
  const clock = { now: () => "2026-11-13T00:00:00.000Z" };
  try {
    store.createProject({ id: project });
    const assignment = store.uow.run((tx) => {
      tx.roles.put(project, {
        role_id: "host_ops",
        role_version: 1,
        allowed_tools: HOST_OPS_ROLE_TOOLS,
        capabilities: [],
      });
      const effect = unwrap(
        createHostOpsAssignment(
          loadCommandState(tx, project),
          {
            kind: "human" as const,
            project_id: project,
            member_id: "M-1",
            project_role: "owner" as const,
            via: "cli" as const,
          },
          {},
          { ids: tx.ids, clock },
        ),
      );
      persistEffect(tx, project, effect);
      return effect.data.assignment;
    });
    const token = store.issueToken({
      project_id: project,
      assignment_id: assignment.id,
      role: { role_version: 1, allowed_tools: HOST_OPS_ROLE_TOOLS },
    });
    const context: ToolContext = {
      store,
      identity: unwrap(authenticate(store, token.token)),
      revalidateToken: () => {
        if (!store.verifyToken(token.token)) throw new Error("revoked");
      },
    };
    const runtime = { release: vi.fn(), wake: vi.fn() };
    const service = new HostOpsService({
      store,
      runtime: runtime as unknown as Runtime,
      snapshot: async () => ({
        model: "fixture",
        agent_cli_version: "fixture",
      }),
      clock,
    });
    const tools = hostOpsTools({ hostOps: service.tools });
    expect(tools.map((t) => t.name)).not.toEqual(
      expect.arrayContaining(["deploy", "restart_server"]),
    );
    const read = tools.find((t) => t.name === "host_ops_read_diagnostics");
    if (!read) throw new Error("Missing diagnostics tool");
    store.uow.run((tx) =>
      tx.runs.put(project, {
        id: tx.ids.next(project, "run"),
        assignment_id: assignment.id,
        trigger_event_id: tx.ids.nextEventId(),
        kind: "followup",
        status: "running",
        role_version: 1,
        model: "fixture",
        agent_cli_version: "fixture",
        outcome: null,
        summary: "",
      }),
    );
    const record = writeDeploymentStop(store, project, {
      attempt: "fixture",
      from: "a".repeat(40),
      to: "b".repeat(40),
      status: "started",
      build: "passed",
      ready: false,
      downtime_ms: 0,
      summary: "starting",
    });
    const log = new DeploymentBuildLog();
    const syntheticOutput = [
      "TOKEN=sk-test-synthetic-token",
      "Authorization: Bearer synthetic-bearer",
      "Authorization: Basic c3ludGhldGljOm9ubHk=",
      "https://synthetic-user:synthetic-password@example.invalid/",
      "PRIVATE_SETTING=synthetic-environment-value",
      "/synthetic/path.ts: error TS6305: synthetic-diagnostic-message",
    ].join("\n");
    for (let i = 0; i < syntheticOutput.length; i += 7)
      log.append(syntheticOutput.slice(i, i + 7));
    writeDeploymentRecord(store, project, {
      ...record,
      status: "rolled_back",
      ready: true,
      summary: "ready_failed；已恢复上一构建",
      log_tail: log.finish("build", 1),
    });
    await mkdir(join(dataDir, "self-deploy"), { mode: 0o700 });
    await mkdir(join(dataDir, "self-deploy/logs"), { mode: 0o700 });
    await writeFile(
      join(dataDir, "self-deploy/logs/server-private.log"),
      "raw-server-secret",
      { mode: 0o600 },
    );
    writeServerLogAudit(store, {
      status: "opened",
      file_name: "server-private.log",
    });
    await writeFile(
      join(dataDir, "self-deploy/state.json"),
      JSON.stringify({
        current: { sha: record.from, release: "/private/release" },
        environment: { TOKEN: "hidden-token" },
      }),
      { mode: 0o600 },
    );
    const before = store.uow.read((tx) => loadCommandState(tx, project));
    const view = await read.handler(read.input.parse({}), context);
    expect(view).toMatchObject({
      deployment: {
        deployed_sha: record.from,
        records: [
          expect.objectContaining({
            status: "rolled_back",
            log_tail: "TypeScript TS6305\nbuild: exit 1",
            stop_snapshot: {
              captured_at: expect.any(String),
              runs: [
                {
                  run_id: expect.any(String),
                  assignment_id: assignment.id,
                  card_id: null,
                },
              ],
            },
          }),
          expect.objectContaining({ status: "stopping" }),
        ],
      },
    });
    expect(JSON.stringify(view)).not.toMatch(
      /hidden-token|private\/release|environment|raw-server-secret|server-private\.log|synthetic|c3ludGhldGljOm9ubHk=/,
    );
    expect(JSON.stringify(before.events)).not.toMatch(
      /synthetic|c3ludGhldGljOm9ubHk=/,
    );
    expect(store.uow.read((tx) => loadCommandState(tx, project))).toEqual(
      before,
    );
    expect(runtime.release).not.toHaveBeenCalled();
    expect(runtime.wake).not.toHaveBeenCalled();
    await expect(
      read.handler(read.input.parse({ project_id: "other" }), context),
    ).rejects.toMatchObject({ code: "unauthorized" });
    // Revocation between async diagnostics IO and the final snapshot also rejects.
    const revoke = vi.fn(() => {
      if (revoke.mock.calls.length === 2) throw new Error("revoked");
    });
    await expect(
      read.handler(read.input.parse({}), {
        ...context,
        revalidateToken: revoke,
      }),
    ).rejects.toThrow("revoked");
    store.uow.run((tx) =>
      tx.assignments.put(project, {
        ...assignment,
        status: "released",
      } as Assignment),
    );
    await expect(read.handler(read.input.parse({}), context)).rejects.toThrow();
  } finally {
    store.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("C-743: diagnostics list each retention round with what it removed and freed", async () => {
  const { readDeploymentDiagnostics } = await import(
    "./deployment-diagnostics.js"
  );
  const store = Store.open({ dataDir: tmpdir(), dbPath: ":memory:" });
  const project = "cardigan";
  try {
    store.createProject({ id: project });
    const append = (type: string, payload: object, kind = "system") =>
      store.uow.run((tx) =>
        tx.events.append(project, {
          id: tx.ids.nextEventId(),
          seq: tx.ids.nextEventSequence(project),
          type,
          actor:
            kind === "system"
              ? { kind: "system", project_id: project }
              : {
                  kind: "human" as const,
                  project_id: project,
                  member_id: "M-1",
                  project_role: "owner" as const,
                  via: "cli" as const,
                },
          created_at: new Date().toISOString(),
          payload,
        }),
      );
    append("host_retention_round", {
      mode: "auto",
      removed: 4,
      freed_bytes: 1024,
      notice: "已清理旧发布 2 个",
    });
    append("host_run_dirs_reclaimed", {
      machine_id: "mac-mini",
      mode: "auto",
      removed: 7,
      freed_bytes: 2048,
    });
    append("host_run_dirs_reclaimed", { removed: 99 }, "human");
    const diagnostics = await readDeploymentDiagnostics(store, project);
    expect(diagnostics?.retention).toEqual([
      expect.objectContaining({
        scope: "runs",
        machine_id: "mac-mini",
        mode: "auto",
        removed: 7,
        freed_bytes: 2048,
      }),
      expect.objectContaining({
        scope: "deployment",
        removed: 4,
        freed_bytes: 1024,
        notice: "已清理旧发布 2 个",
      }),
    ]);
  } finally {
    store.close();
  }
});
