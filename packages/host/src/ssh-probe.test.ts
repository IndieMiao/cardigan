import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ProbeJob, prepareDelivery } from "@cardigan/domain";
import {
  authenticate,
  loadCommandState,
  type ToolContext,
} from "@cardigan/mcp-server";
import type { ExecutionConfig } from "@cardigan/runtime-herdr";
import { Store } from "@cardigan/store";
import { afterEach, expect, test, vi } from "vitest";
import {
  assignments,
  card_id,
  project_id,
  seedProject,
  serverCard,
} from "../../mcp-server/src/test-support.js";
import {
  acquireMergeCheckCapacity,
  mergeCheckCapacityAvailable,
  runningMergeChecks,
} from "./merge-check-capacity.js";
import type { SshMergeGateExecutor } from "./merge-gate-executors.js";
import type { ProbeProfiles } from "./probe-config.js";
import { ProbeService } from "./probe-service.js";
import { SSH_PROBE_REASONS, SshProbe } from "./ssh-probe.js";
import type { CheckoutInput, CheckoutResult } from "./temporary-checkout.js";

const roots: string[] = [],
  stores: Store[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});
const executor: SshMergeGateExecutor = {
  name: "remote",
  type: "ssh",
  host: "executor.example",
  port: 22,
  user: "agent",
  hostKeyAlias: "executor",
  identityFile: "/synthetic/id",
  knownHostsFile: "/synthetic/known_hosts",
  agentRoot: "/srv/agent",
  maxConcurrent: 2,
};
const head = "a".repeat(40),
  candidate = "b".repeat(40),
  tree = "c".repeat(40);
const passed: CheckoutResult = {
  status: "passed",
  checks: [{ name: "smoke", status: "passed", exit_code: 0 }],
  cleanup_errors: [],
};

function setup(options: { template?: "integration" } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "ssh-probe-"));
  roots.push(dataDir);
  const store = Store.open({ dataDir });
  stores.push(store);
  store.createProject({ id: project_id });
  seedProject(store, { allowed_tools: ["run_probe", "submit_delivery"] });
  if (options.template)
    store.uow.run((tx) => {
      tx.cards.put(project_id, {
        ...serverCard,
        status: "in_progress",
        template: "integration",
        template_version: 1,
        flow_version: 5,
      });
      tx.runs.put(project_id, {
        id: tx.ids.next(project_id, "run"),
        assignment_id: assignments.id,
        trigger_event_id: tx.ids.nextEventId(),
        kind: "initial",
        status: "running",
        role_version: 1,
        model: "fixture-model",
        agent_cli_version: "1",
        outcome: null,
        summary: "",
      } as never);
    });
  const token = store.issueToken({
    project_id,
    assignment_id: assignments.id,
    role: { role_version: 1, allowed_tools: ["run_probe", "submit_delivery"] },
  });
  const auth = authenticate(store, token.token);
  if (!auth.ok) throw new Error("fixture auth");
  const context: ToolContext = { store, identity: auth.value };
  const profiles: ProbeProfiles = {
    [project_id]: {
      ssh: {
        operations: ["smoke", "status", "cancel", "cleanup"],
        timeout_ms: 600_000,
        rest_budget_per_hour: 120,
        checks: [
          { name: "smoke", run: "pnpm smoke", timeout_ms: 900_000 },
          { name: "boot", run: "pnpm boot" },
        ],
      },
    },
  };
  let target: typeof executor | undefined = executor;
  const order: string[] = [];
  const prepare = vi.fn(async (_job: ProbeJob) => {
    order.push("prepare");
    return { sha: candidate, tree, baseline: "main" };
  });
  const distribute = vi.fn(
    async (_job: ProbeJob, _execution: ExecutionConfig) => {
      order.push("distribute");
    },
  );
  const inputs: CheckoutInput[] = [];
  let result = async (_input: CheckoutInput): Promise<CheckoutResult> => passed;
  const run = vi.fn(async (input: CheckoutInput) => {
    order.push("run");
    inputs.push(input);
    return result(input);
  });
  const ssh = new SshProbe({
    store,
    target: () =>
      target
        ? {
            executor: target,
            execution: { mode: "local", dataDir } as ExecutionConfig,
            env: { CHECK_TOKEN: "check-env" },
            totalTimeoutMs: 300_000,
          }
        : undefined,
    prepare,
    distribute,
    run,
    cancelPollMs: 5,
  });
  const service = new ProbeService({
    store,
    dataDir,
    profiles: () => profiles,
    head: async () => head,
    adapters: { ssh },
  });
  const smoke = async (key = "one") =>
    (await service.execute(context, {
      probe: "ssh",
      operation: "smoke",
      idempotency_key: key,
    })) as { probe_run_id: string };
  const status = async (id: string) =>
    (await service.execute(context, {
      probe: "ssh",
      operation: "status",
      parameters: { probe_run_id: id },
      idempotency_key: "status",
    })) as Record<string, unknown>;
  const attachments = () =>
    store.uow.read((tx) => tx.attachments.list(project_id));
  return {
    store,
    context,
    profiles,
    ssh,
    service,
    prepare,
    distribute,
    run,
    inputs,
    order,
    smoke,
    status,
    attachments,
    setResult: (next: typeof result) => {
      result = next;
    },
    dropTarget: () => {
      target = undefined;
    },
  };
}

test("ssh smoke runs host-configured commands on the project's executor and its evidence passes the integration delivery gate", async () => {
  const f = setup({ template: "integration" });
  f.setResult(async () => {
    // The probe holds the executor's merge-check capacity while it runs.
    expect(mergeCheckCapacityAvailable(f.store, executor.name, 1)).toBe(false);
    return passed;
  });
  const job = await f.smoke();
  await f.service.tick();
  expect(f.order).toEqual(["prepare", "distribute", "run"]);
  expect(f.inputs[0]).toMatchObject({
    project: project_id,
    attempt: job.probe_run_id,
    sha: candidate,
    tree,
    env: { CHECK_TOKEN: "check-env" },
    serialize: true,
    lockSlot: 0,
    // The shorter of the probe and merge-gate limits; a step cannot exceed it.
    totalTimeoutMs: 300_000,
    checks: [
      { name: "smoke", run: "pnpm smoke", timeoutMs: 300_000 },
      { name: "boot", run: "pnpm boot" },
    ],
  });
  expect(
    f.store.uow.read(() => runningMergeChecks(f.store).get(executor.name)),
  ).toBeUndefined();
  const view = await f.status(job.probe_run_id);
  expect(view).toMatchObject({
    probe: "ssh",
    status: "passed",
    cleanup: "complete",
    head_sha: head,
    tested_sha: candidate,
    attachment_id: expect.any(String),
    checks: [{ name: "smoke", status: "passed" }],
  });
  expect(JSON.stringify(view)).not.toContain("pnpm smoke");
  expect(f.attachments()).toHaveLength(1);

  const params = {
    work_item_id: "W-1" as never,
    kind: "code" as const,
    summary: "Integration",
    subject: { kind: "git_head" as const, value: head },
    requested_verifiers: [],
  };
  const state = f.store.uow.read((tx) => loadCommandState(tx, project_id));
  const verifier = { verify: async () => ({ ok: true as const, value: [] }) };
  const actor = f.context.identity.actor;
  expect(await prepareDelivery(state, actor, params, verifier)).toMatchObject({
    ok: false,
    error: { message: expect.stringContaining("真实冒烟附件") },
  });
  expect(
    await prepareDelivery(
      state,
      actor,
      { ...params, attachments: [String(view.attachment_id)] },
      verifier,
    ),
  ).toMatchObject({ ok: true });
  // A different HEAD is not covered by this evidence.
  expect(
    (
      await prepareDelivery(
        state,
        actor,
        {
          ...params,
          subject: { kind: "git_head", value: "d".repeat(40) },
          attachments: [String(view.attachment_id)],
        },
        verifier,
      )
    ).ok,
  ).toBe(false);
});

test("ssh smoke waits for the executor capacity shared with merge checks", async () => {
  const f = setup();
  const merge = acquireMergeCheckCapacity(
    f.store,
    project_id as never,
    "merge-attempt",
    undefined,
    executor.name,
  );
  const job = await f.smoke();
  await f.service.tick();
  expect(f.run).not.toHaveBeenCalled();
  expect(f.prepare).not.toHaveBeenCalled();
  expect(await f.status(job.probe_run_id)).toMatchObject({
    status: "running",
    cleanup: "pending",
    reason: SSH_PROBE_REASONS.waiting,
  });
  merge();
  await f.service.tick();
  const view = await f.status(job.probe_run_id);
  expect(view).toMatchObject({ status: "passed", cleanup: "complete" });
  expect(view.reason).toBeUndefined();
  expect(f.run).toHaveBeenCalledOnce();
});

test("failed smoke or unconfirmed remote cleanup never produces evidence", async () => {
  const f = setup();
  f.setResult(async () => ({
    status: "failed",
    checks: [{ name: "smoke", status: "failed", exit_code: 1 }],
    cleanup_errors: [],
    reason: "SECRET executor detail",
  }));
  const failed = await f.smoke();
  await f.service.tick();
  const view = await f.status(failed.probe_run_id);
  expect(view).toMatchObject({
    status: "failed",
    cleanup: "complete",
    reason: SSH_PROBE_REASONS.failed,
  });
  expect(JSON.stringify(view)).not.toContain("SECRET");

  const g = setup();
  g.setResult(async () => ({ ...passed, cleanup_errors: ["left behind"] }));
  const held = await g.smoke();
  await g.service.tick();
  expect(await g.status(held.probe_run_id)).toMatchObject({
    status: "passed",
    cleanup: "held",
    reason: SSH_PROBE_REASONS.cleanup,
  });
  // Later cycles never relabel an unconfirmed cleanup as complete.
  await g.service.tick();
  expect(await g.status(held.probe_run_id)).toMatchObject({ cleanup: "held" });
  expect(g.run).toHaveBeenCalledOnce();
  expect([...f.attachments(), ...g.attachments()]).toHaveLength(0);
  // Held cleanup keeps the single probe lane closed.
  await expect(g.smoke("two")).rejects.toThrow("已有探针");
});

test("cancellation stops the remote run and records no evidence", async () => {
  const f = setup();
  let started: () => void = () => {};
  const running = new Promise<void>((resolve) => {
    started = resolve;
  });
  f.setResult(
    (input) =>
      new Promise((resolve) => {
        started();
        input.signal?.addEventListener("abort", () =>
          resolve({ status: "interrupted", checks: [], cleanup_errors: [] }),
        );
      }),
  );
  const job = await f.smoke();
  const tick = f.service.tick();
  await running;
  await f.service.execute(f.context, {
    probe: "ssh",
    operation: "cancel",
    parameters: { probe_run_id: job.probe_run_id },
    idempotency_key: "cancel",
  });
  await tick;
  expect(await f.status(job.probe_run_id)).toMatchObject({
    status: "cancelled",
    cleanup: "complete",
  });
  expect(f.attachments()).toHaveLength(0);
});

test("a restarted host never re-executes a started job; a missing executor fails closed", async () => {
  const f = setup();
  const job = await f.smoke();
  const base = f.store.uow
    .read((tx) => tx.events.listAfter(project_id, card_id, 0))
    .filter((e) => e.type === "probe_job")
    .at(-1)?.payload as ProbeJob;
  expect(base.id).toBe(job.probe_run_id);
  const restarted = await f.ssh.advance(
    { ...base, status: "running", executor_fingerprint: "f".repeat(64) },
    () => {},
  );
  expect(restarted).toMatchObject({
    status: "failed",
    cleanup: "complete",
    reason: SSH_PROBE_REASONS.restarted,
  });
  f.dropTarget();
  expect(
    await f.ssh.advance({ ...base, status: "running" }, () => {}),
  ).toMatchObject({
    status: "failed",
    cleanup: "complete",
    reason: SSH_PROBE_REASONS.unavailable,
  });
  expect(f.run).not.toHaveBeenCalled();
  expect(f.prepare).not.toHaveBeenCalled();
});

test("only a project with a runnable smoke probe is available for integration cards", () => {
  const f = setup();
  const service = (
    profiles: ProbeProfiles,
    ready?: ConstructorParameters<typeof ProbeService>[0]["ready"],
  ) =>
    new ProbeService({
      store: f.store,
      dataDir: "/unused",
      profiles: () => profiles,
      head: async () => head,
      adapters: { ssh: f.ssh },
      ...(ready ? { ready } : {}),
    });
  expect(service(f.profiles).available(project_id)).toBe(true);
  expect(service(f.profiles).available("other")).toBe(false);
  expect(service(f.profiles, () => false).available(project_id)).toBe(false);
  expect(
    service({
      [project_id]: {
        ssh: {
          ...(f.profiles[project_id]?.ssh as never),
          operations: ["status"],
        },
      },
    }).available(project_id),
  ).toBe(false);
  // A configured target without a host adapter is not runnable.
  expect(
    service({
      [project_id]: {
        config: {
          operations: ["smoke"],
          timeout_ms: 30_000,
          rest_budget_per_hour: 120,
        },
      },
    }).available(project_id),
  ).toBe(false);
  expect(
    service(
      new Proxy({} as ProbeProfiles, {
        get: () => {
          throw new Error("invalid probes.yaml");
        },
      }),
    ).available(project_id),
  ).toBe(false);
});
