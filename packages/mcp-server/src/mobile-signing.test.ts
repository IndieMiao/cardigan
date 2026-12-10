import { Readable } from "node:stream";
import { type Run, settleVerifiedDeliveries } from "@cardigan/domain";
import { Store } from "@cardigan/store";
import { expect, test, vi } from "vitest";
import { authenticate } from "./auth.js";
import { loadCommandState, persistEffect, unwrap } from "./commands/execute.js";
import { ToolError } from "./errors.js";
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
      // C-965: the refusal names the Run that ended mid-request.
    ).rejects.toThrow("没有运行中的 Run");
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

// C-965: SEN-C-532 / SEN-C-528. A test card in review keeps its signing
// producer able to sign; a closed card does not, and every refusal names the
// part that failed.
test("C-965: a signing producer in progress signs while its card is in review; closed cards and lost scope are refused with the reason", async () => {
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
    const generation = "c".repeat(32);
    const ref = {
      machine_id: a.machine_id,
      runtime_machine: "remote",
      launch_generation: { run_id: "R-1" as never, generation },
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
        generation,
        target: {
          project_id,
          machine_id: a.machine_id,
          session: "test",
          generation: "one",
          fingerprint: "c".repeat(64),
        },
        lease_until: "2099-01-01T00:00:00.000Z",
        agent_name: "fixture",
        work_dir: "fixture",
        sha: null,
        token_id: issued.record.id,
        runtime_ref: ref,
        process: {
          uid: 44,
          machine: "remote",
          boot: "fixture",
          pid: 102,
          start: "1",
          process_group: 102,
          terminal: "t1",
        },
        log_offset: 0,
        artifacts: [],
        wait: false,
      },
    };
    const item = { ...workItems, assignment_id: a.id, status: "in_progress" };
    store.uow.run((tx) => {
      tx.assignments.put(project_id, {
        ...a,
        runtime_state: "running",
        runtime_ref: ref,
      });
      tx.work_items.put(project_id, item as typeof workItems);
      tx.cards.put(project_id, { ...serverCard, status: "review" });
      tx.runs.put(project_id, r);
    });
    // The host's ledger holds the approved candidate; here it just signs.
    const signMobile = vi.fn(async (scope: unknown, current: () => void) => {
      current();
      return scope;
    });
    const sign = (options: Parameters<typeof mobileSigningTool>[0]) =>
      mobileSigningTool(options).handler({ platform: "android" }, ctx);
    const refusal = async (
      options: Parameters<typeof mobileSigningTool>[0],
    ) => {
      const error = await sign(options).then(
        () => undefined,
        (e: unknown) => e as ToolError,
      );
      expect(error).toBeInstanceOf(ToolError);
      return error as ToolError;
    };
    for (const status of ["review", "awaiting_merge", "in_progress"] as const) {
      store.uow.run((tx) =>
        tx.cards.put(project_id, { ...serverCard, status }),
      );
      await expect(sign({ signMobile })).resolves.toMatchObject({
        card: workItems.card_id,
        run: r.id,
        worker_uid: 44,
      });
    }
    expect(signMobile).toHaveBeenCalledTimes(3);
    for (const [status, label] of [
      ["done", "已完成"],
      ["cancelled", "已取消"],
    ] as const) {
      store.uow.run((tx) =>
        tx.cards.put(project_id, { ...serverCard, status }),
      );
      const error = await refusal({ signMobile });
      expect(error.code).toBe("unauthorized");
      expect(error.message).toContain("当前任务未获移动签名授权");
      expect(error.message).toContain(`卡 ${serverCard.id} ${label}`);
      expect(error.details).toEqual({ check: "card" });
    }
    expect(signMobile).toHaveBeenCalledTimes(3);
    store.uow.run((tx) =>
      tx.cards.put(project_id, { ...serverCard, status: "review" }),
    );

    // The producer itself must be in progress.
    store.uow.run((tx) =>
      tx.work_items.put(project_id, {
        ...item,
        status: "delivered",
      } as typeof workItems),
    );
    let error = await refusal({ signMobile });
    expect(error.details).toEqual({ check: "work_item" });
    expect(error.message).toContain(`产出项 ${workItems.id} 状态为 delivered`);
    store.uow.run((tx) =>
      tx.work_items.put(project_id, item as typeof workItems),
    );

    // The Run must be running and current.
    store.uow.run((tx) =>
      tx.runs.put(project_id, { ...r, status: "completed" }),
    );
    error = await refusal({ signMobile });
    expect(error.details).toEqual({ check: "run" });
    expect(error.message).toContain("没有运行中的 Run");
    store.uow.run((tx) =>
      tx.runs.put(project_id, { ...r, pending_finish: true } as Run),
    );
    error = await refusal({ signMobile });
    expect(error.details).toEqual({ check: "run" });
    expect(error.message).toContain(`Run ${r.id} 正在结束`);
    store.uow.run((tx) => tx.runs.put(project_id, r));

    // Scope intact but the host refused before any claim: no approved
    // candidate for this Run.
    error = await refusal({
      signMobile: async () => {
        throw new Error("Signing unavailable");
      },
    });
    expect(error.code).toBe("illegal_transition");
    expect(error.details).toEqual({ check: "candidate" });
    expect(error.message).toContain("没有放行本 Run 的候选");

    // The scope lost during the request names what was lost, not the candidate.
    error = await refusal({
      signMobile: async (_scope, current) => {
        store.uow.run((tx) =>
          tx.cards.put(project_id, { ...serverCard, status: "cancelled" }),
        );
        current();
        return "must not release";
      },
    });
    expect(error.details).toEqual({ check: "card" });
    expect(error.message).toContain("已取消");
  } finally {
    store.close();
  }
});

// C-965 (SEN-C-528, A-2291): a Run continued in the session an earlier Run
// launched signs on that session's launch record: same generation, token and
// process UID. A replaced or stopping session, or a Run from another session,
// is refused and says which.
test("C-965: a follow-on Run in the same session signs on the session's launch record", async () => {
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
    const generation = "d".repeat(32);
    const ref = {
      machine_id: a.machine_id,
      runtime_machine: "remote",
      launch_generation: { run_id: "R-1" as never, generation },
      terminal_ref: "t1",
      agent_name: "fixture",
    };
    const publication: NonNullable<Run["launch_publication"]> = {
      phase: "started",
      generation,
      target: {
        project_id,
        machine_id: a.machine_id,
        session: "test",
        generation: "one",
        fingerprint: "d".repeat(64),
      },
      lease_until: "2099-01-01T00:00:00.000Z",
      agent_name: "fixture",
      work_dir: "fixture",
      sha: null,
      token_id: issued.record.id,
      runtime_ref: ref,
      process: {
        uid: 45,
        machine: "remote",
        boot: "fixture",
        pid: 103,
        start: "1",
        process_group: 103,
        terminal: "t1",
      },
      log_offset: 0,
      artifacts: [],
      wait: false,
      provision_attempted: true,
    };
    const base = {
      assignment_id: a.id,
      trigger_event_id: "event-1" as never,
      role_version: 1,
      model: "fixture",
      agent_cli_version: "test",
      outcome: null,
      summary: "",
    };
    // R-1 launched the session and completed; R-2 runs in it, unpublished.
    const launch: Run = {
      ...base,
      id: "R-1" as never,
      kind: "initial",
      status: "completed",
      launch_publication: publication,
    };
    const followOn: Run = {
      ...base,
      id: "R-2" as never,
      trigger_event_id: "event-2" as never,
      kind: "followup",
      status: "running",
      recovery_runtime: ref,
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
      tx.cards.put(project_id, { ...serverCard, status: "review" });
      tx.runs.put(project_id, launch);
      tx.runs.put(project_id, followOn);
    });
    const signMobile = vi.fn(async (scope: unknown, current: () => void) => {
      current();
      return scope;
    });
    const sign = () =>
      mobileSigningTool({ signMobile }).handler({ platform: "android" }, ctx);
    await expect(sign()).resolves.toEqual({
      project: project_id,
      machine: a.machine_id,
      card: workItems.card_id,
      assignment: a.id,
      run: followOn.id,
      platform: "android",
      worker_uid: 45,
    });
    const refused = async (message: string) => {
      const error = await sign().then(
        () => undefined,
        (e: unknown) => e as ToolError,
      );
      expect(error).toBeInstanceOf(ToolError);
      expect(error?.details).toEqual({ check: "run" });
      expect(error?.message).toContain(message);
    };
    const putLaunch = (
      patch: Partial<NonNullable<Run["launch_publication"]>>,
    ) =>
      store.uow.run((tx) =>
        tx.runs.put(project_id, {
          ...launch,
          launch_publication: { ...publication, ...patch },
        }),
      );
    // The session is being replaced or has stopped.
    putLaunch({ phase: "stopping" });
    await refused("会话已换或正在停止");
    putLaunch({ phase: "exited" });
    await refused("会话已换或正在停止");
    // A new launch generation: the recorded session is not this one.
    putLaunch({ generation: "e".repeat(32) });
    await refused("会话已换");
    // The token is not the one the session was launched with.
    putLaunch({ token_id: "other-token" });
    await refused("当前令牌不是会话启动 Run R-1 签发的");
    putLaunch({});
    // A Run dispatched to another session, or one that launched its own.
    store.uow.run((tx) =>
      tx.runs.put(project_id, {
        ...followOn,
        recovery_runtime: {
          ...ref,
          launch_generation: { run_id: "R-9" as never, generation },
        },
      }),
    );
    await refused("Run R-2 不是本会话的 Run");
    store.uow.run((tx) =>
      tx.runs.put(project_id, {
        ...followOn,
        launch_publication: { ...publication, generation: "f".repeat(32) },
      }),
    );
    await refused("Run R-2 不是本会话的 Run");
    store.uow.run((tx) => tx.runs.put(project_id, followOn));
    await expect(sign()).resolves.toMatchObject({ run: followOn.id });
    expect(signMobile).toHaveBeenCalledTimes(2);
  } finally {
    store.close();
  }
});
