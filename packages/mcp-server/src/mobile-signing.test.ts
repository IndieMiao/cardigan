import { Readable } from "node:stream";
import { type Run, settleVerifiedDeliveries } from "@cardigan/domain";
import { Store } from "@cardigan/store";
import { expect, test, vi } from "vitest";
import { authenticate } from "./auth.js";
import { loadCommandState, persistEffect, unwrap } from "./commands/execute.js";
import { startMcpServer } from "./server.js";
import {
  acceptingVerifierFor,
  project_id,
  seedProject,
  serverCard,
  workItems,
} from "./test-support.js";
import { mobileSigningTool } from "./tools/mobile-signing.js";

test("request has no selector beyond platform; host release needs the same running, token-bound dispatch", async () => {
  const store = Store.open({ dbPath: ":memory:" });
  try {
    const { assignment: a } = seedProject(store, {
      allowed_tools: ["request_mobile_signature"],
    });
    const issued = store.issueToken({
      project_id,
      assignment_id: a.id,
      role: { role_version: 1, allowed_tools: ["request_mobile_signature"] },
    });
    const caller = authenticate(store, issued.token);
    if (!caller.ok) throw Error("missing test actor");
    const ctx = { store, identity: caller.value, revalidateToken: vi.fn() };
    const ref = {
      machine_id: a.machine_id,
      runtime_machine: "remote",
      launch_generation: { run_id: "R-1" as never, generation: "a".repeat(32) },
      terminal_ref: "t1",
      agent_name: "fixture",
    };
    const r: Run = {
      id: "R-1" as never,
      assignment_id: a.id,
      trigger_event_id: "event-1" as never,
      kind: "initial",
      status: "running",
      role_version: 1,
      model: "fixture",
      agent_cli_version: "test",
      outcome: null,
      summary: "",
      launch_publication: {
        phase: "started",
        generation: "a".repeat(32),
        target: {
          project_id,
          machine_id: a.machine_id,
          session: "test",
          generation: "one",
          fingerprint: "a".repeat(64),
        },
        lease_until: "2099-01-01T00:00:00.000Z",
        agent_name: "fixture",
        work_dir: "fixture",
        sha: null,
        token_id: issued.record.id,
        runtime_ref: ref,
        process: {
          uid: 42,
          machine: "remote",
          boot: "fixture",
          pid: 100,
          start: "1",
          process_group: 100,
          terminal: "t1",
        },
        log_offset: 0,
        artifacts: [],
        wait: false,
      },
    };
    store.uow.run((tx) => {
      tx.assignments.put(project_id, {
        ...a,
        runtime_state: "running",
        runtime_ref: ref,
      });
      tx.work_items.put(project_id, {
        ...workItems,
        assignment_id: a.id,
        status: "in_progress",
      });
      tx.cards.put(project_id, { ...serverCard, status: "in_progress" });
      tx.runs.put(project_id, r);
    });
    const input = { platform: "ios" };
    const invoke = async (options: Parameters<typeof mobileSigningTool>[0]) =>
      mobileSigningTool(options).handler(input, ctx);
    const tool = mobileSigningTool({});
    for (const patch of [
      { path: "other" },
      { run: "R-2" },
      { operation: "publish" },
      { platform: "aab" },
      { sha256: "a".repeat(64) },
    ])
      expect(tool.input.safeParse({ ...input, ...patch }).success).toBe(false);
    await expect(invoke({})).rejects.toThrow("未启用");
    const signMobile = vi.fn(async (scope, current) => {
      current();
      return scope;
    });
    await expect(invoke({ signMobile })).resolves.toEqual({
      project: project_id,
      machine: a.machine_id,
      card: workItems.card_id,
      run: r.id,
      assignment: a.id,
      platform: "ios",
      worker_uid: 42,
    });
    const bytes = Buffer.from([0, 0xf1, 2]);
    const openArtifact = vi.fn(async () => ({
      size: bytes.length,
      sha256: "a".repeat(64),
      stream: Readable.from([bytes]),
    }));
    const server = await startMcpServer({
      store,
      openMobileArtifact: openArtifact,
      deliveryVerifier: acceptingVerifierFor,
      acknowledgeRuns: false,
      log: () => {},
    });
    try {
      const url = `${server.url}?mobile_artifact=${"1".repeat(32)}&platform=ios`;
      const headers = { Authorization: `Bearer ${issued.token}` };
      const ok = await fetch(url, { headers });
      expect(ok.status).toBe(200);
      expect(Buffer.from(await ok.arrayBuffer())).toEqual(bytes);
      expect(ok.headers.get("cache-control")).toContain("no-store");
      expect((await fetch(url)).status).toBe(401);
      expect((await fetch(`${url}&path=other`, { headers })).status).toBe(404);
      expect((await fetch(url, { headers, method: "POST" })).status).toBe(404);
      expect(
        (
          await fetch(url, {
            headers: { ...headers, Origin: "https://invalid.example" },
          })
        ).status,
      ).toBe(404);
      const restricted = store.issueToken({
        project_id,
        assignment_id: a.id,
        role: { role_version: 1, allowed_tools: ["whoami"] },
      });
      expect(
        (
          await fetch(url, {
            headers: { Authorization: `Bearer ${restricted.token}` },
          })
        ).status,
      ).toBe(404);
      store.uow.run((tx) =>
        tx.runs.put(project_id, { ...r, status: "completed" }),
      );
      expect((await fetch(url, { headers })).status).toBe(404);
      expect(openArtifact).toHaveBeenCalledOnce();
      store.uow.run((tx) => tx.runs.put(project_id, r));
    } finally {
      await server.close();
    }
    const publication = r.launch_publication;
    if (!publication) throw new Error("missing fixture");
    for (const patch of [
      { token_id: "wrong" },
      { phase: "stopping" as const },
      { process: null },
    ]) {
      store.uow.run((tx) =>
        tx.runs.put(project_id, {
          ...r,
          launch_publication: { ...publication, ...patch },
        }),
      );
      await expect(invoke({ signMobile })).rejects.toThrow("未获");
    }
    expect(signMobile).toHaveBeenCalledTimes(1);
    store.uow.run((tx) => tx.runs.put(project_id, r));
    await expect(
      invoke({
        signMobile: async (_scope, current) => {
          store.uow.run((tx) =>
            tx.runs.put(project_id, { ...r, status: "completed" }),
          );
          current();
          return "must not release";
        },
      }),
    ).rejects.toThrow("未放行");
  } finally {
    store.close();
  }
});

test("C-877: a release_ops producer whose Run started before its dependency was accepted can sign once the dependency is accepted", async () => {
  const store = Store.open({ dbPath: ":memory:" });
  try {
    const { assignment: seeded } = seedProject(store, {
      allowed_tools: ["request_mobile_signature"],
    });
    const a = { ...seeded, role_id: "release_ops" };
    const issued = store.issueToken({
      project_id,
      assignment_id: a.id,
      role: { role_version: 1, allowed_tools: ["request_mobile_signature"] },
    });
    const caller = authenticate(store, issued.token);
    if (!caller.ok) throw Error("missing test actor");
    const ctx = { store, identity: caller.value, revalidateToken: vi.fn() };
    const generation = "b".repeat(32);
    const ref = {
      machine_id: a.machine_id,
      runtime_machine: "remote",
      launch_generation: { run_id: "R-1" as never, generation },
      terminal_ref: "t1",
      agent_name: "fixture",
    };
    // The unsigned build: delivered, nothing left to verify it.
    const unsigned = {
      ...workItems,
      id: "W-0" as never,
      title: "Unsigned build",
      status: "delivered" as const,
    };
    const r: Run = {
      id: "R-1" as never,
      assignment_id: a.id,
      trigger_event_id: "event-1" as never,
      kind: "followup",
      status: "running",
      started_at: "2026-01-01T00:00:00.000Z",
      role_version: 1,
      model: "fixture",
      agent_cli_version: "test",
      outcome: null,
      summary: "",
      launch_publication: {
        phase: "started",
        generation,
        target: {
          project_id,
          machine_id: a.machine_id,
          session: "test",
          generation: "one",
          fingerprint: "b".repeat(64),
        },
        lease_until: "2099-01-01T00:00:00.000Z",
        agent_name: "fixture",
        work_dir: "fixture",
        sha: null,
        token_id: issued.record.id,
        runtime_ref: ref,
        process: {
          uid: 43,
          machine: "remote",
          boot: "fixture",
          pid: 101,
          start: "1",
          process_group: 101,
          terminal: "t1",
        },
        log_offset: 0,
        artifacts: [],
        wait: false,
      },
    };
    store.uow.run((tx) => {
      tx.roles.put(project_id, {
        role_id: "release_ops",
        role_version: 1,
        allowed_tools: ["request_mobile_signature"],
        capabilities: [],
      });
      tx.assignments.put(project_id, {
        ...a,
        runtime_state: "running",
        runtime_ref: ref,
      });
      tx.work_items.put(project_id, unsigned);
      tx.work_items.put(project_id, {
        ...workItems,
        title: "Sign",
        role_id: "release_ops",
        assignment_id: a.id,
        depends_on: [unsigned.id],
        status: "todo",
      });
      tx.deliveries.put(project_id, {
        id: "V-1" as never,
        work_item_id: unsigned.id,
        run_id: "R-0" as never,
        kind: "code",
        summary: "Unsigned build",
        subject: { kind: "git_head", value: "a".repeat(40) },
        evidence: [],
        attachments: [],
        known_gaps: [],
        requested_verifiers: [],
        status: "submitted",
      });
      tx.cards.put(project_id, { ...serverCard, status: "in_progress" });
      tx.runs.put(project_id, r);
    });
    const signMobile = vi.fn(async (scope: unknown) => scope);
    const sign = () =>
      mobileSigningTool({ signMobile }).handler({ platform: "android" }, ctx);
    // The Run is live but its item still waits for the unsigned build.
    await expect(sign()).rejects.toThrow("未获");
    store.uow.run((tx) => {
      const effect = unwrap(
        settleVerifiedDeliveries(
          loadCommandState(tx, project_id),
          { kind: "system", project_id },
          { clock: { now: () => "2026-01-01T00:01:00.000Z" }, ids: tx.ids },
        ),
      );
      persistEffect(tx, project_id, effect);
    });
    store.uow.read((tx) => {
      expect(tx.work_items.get(project_id, unsigned.id)?.status).toBe(
        "accepted",
      );
      expect(tx.work_items.get(project_id, workItems.id)?.status).toBe(
        "in_progress",
      );
    });
    await expect(sign()).resolves.toMatchObject({
      card: workItems.card_id,
      run: r.id,
      assignment: a.id,
      platform: "android",
      worker_uid: 43,
    });
    expect(signMobile).toHaveBeenCalledOnce();
  } finally {
    store.close();
  }
});
