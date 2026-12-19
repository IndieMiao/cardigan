/**
 * C-1043: the “新建项目” page API. A create runs `cardigan project new` (a
 * stub here) and answers once the command has opened its progress record;
 * the page reads the same record the command writes, sees a failed step
 * with its reason, continues it with “重试” (the same command with `--id`),
 * and is shown the GitHub App install link while the App step waits. Only
 * the administrator's session gets in.
 */
import type { MemberId } from "@cardigan/domain";
import {
  acquireProjectNewLock,
  type ProjectNewState,
  type ProjectNewStep,
  planProjectNewStaff,
  readProjectNewStaffFacts,
  recordProjectNewStep,
  writeBootstrapState,
  writeProjectNewState,
} from "@cardigan/host";
import { afterEach, expect, test } from "vitest";
import { call, type WebHarness, webHarness } from "../../test-support/web.js";
import { seedWebProject } from "../../test-support/web-data.js";
import { cliBinPath, type ProjectNewView } from "./project-new.js";

const OWNER_PASSWORD = "owner password long enough";
const PASSWORD = "member password long enough";
const harnesses: WebHarness[] = [];
afterEach(async () => {
  for (const harness of harnesses.splice(0)) await harness.close();
});

/** A stand-in for the command: each launch is recorded and ended by the test. */
interface Launch {
  readonly args: readonly string[];
  readonly dataDir: string;
  end(code: number, output?: string): void;
}

async function start() {
  const launches: Launch[] = [];
  let onLaunch: (launch: Launch) => void | Promise<void> = () => undefined;
  const h = await webHarness({
    password: OWNER_PASSWORD,
    allowMembers: true,
    overrides: { loginFailureDelayMs: 1 },
    projectNewLauncher: (args, dataDir) => {
      let end!: Launch["end"];
      const exited = new Promise<{ code: number | null; output: string }>(
        (done) => {
          end = (code, output = "") => done({ code, output });
        },
      );
      const launch = { args, dataDir, end };
      launches.push(launch);
      void onLaunch(launch);
      return { exited };
    },
  });
  harnesses.push(h);
  seedWebProject(h.store, h.dataDir);
  return {
    h,
    launches,
    on: (handler: typeof onLaunch) => {
      onLaunch = handler;
    },
  };
}

function post(h: WebHarness, path: string, body: unknown, cookie?: string) {
  return call(h.port, path, {
    method: "POST",
    body: JSON.stringify(body),
    headers: {
      "content-type": "application/json",
      origin: `http://127.0.0.1:${h.port}`,
    },
    ...(cookie === undefined ? {} : { cookie }),
  });
}
const cookieOf = (response: { headers: Record<string, unknown> }) =>
  String(response.headers["set-cookie"]).split(";")[0] ?? "";
const owner = async (h: WebHarness) =>
  cookieOf(await post(h, "/api/login", { password: OWNER_PASSWORD }));

/** What the command writes first: the record with its inputs. */
function opened(dataDir: string, project: string, name: string) {
  const at = new Date().toISOString();
  const state: ProjectNewState = {
    version: 1,
    project,
    input: {
      name,
      code: "DEMO",
      template: "general",
      path: `${dataDir}/repos/${project}`,
      base_branch: "main",
    },
    outputs: {},
    steps: {},
    created_at: at,
    updated_at: at,
  };
  return state;
}
async function record(
  dataDir: string,
  state: ProjectNewState,
  step: ProjectNewStep,
  status: "done" | "failed" | "waiting",
  message: string,
) {
  recordProjectNewStep(state, step, status, message, new Date().toISOString());
  await writeProjectNewState(dataDir, state);
}
const statuses = (view: ProjectNewView) =>
  Object.fromEntries(view.steps.map((s) => [s.key, s.status]));
const get = async (h: WebHarness, cookie: string, project: string) =>
  (
    (await call(h.port, `/api/project-new/${project}`, { cookie })).json as {
      project: ProjectNewView;
    }
  ).project;
const until = async (check: () => Promise<boolean>) => {
  for (let i = 0; i < 100; i++) {
    if (await check()) return;
    await new Promise((done) => setTimeout(done, 20));
  }
  throw new Error("timed out");
};

test("a name alone creates; the page follows the record to the end", async () => {
  const { h, launches, on } = await start();
  const admin = await owner(h);
  let state: ProjectNewState | undefined;
  on(async (launch) => {
    state = opened(launch.dataDir, "demo", "Demo");
    await writeProjectNewState(launch.dataDir, state);
  });

  const created = await post(h, "/api/project-new", { name: " Demo " }, admin);
  expect(created.status).toBe(200);
  expect(launches.map((l) => l.args)).toEqual([
    ["Demo", "--template", "general"],
  ]);
  expect(launches[0]?.dataDir).toBe(h.dataDir);
  const view = (created.json as { project: ProjectNewView }).project;
  expect(view).toMatchObject({
    project: "demo",
    name: "Demo",
    code: "DEMO",
    running: true,
    finished_at: null,
    error: null,
    install_url: null,
  });
  expect(view.steps).toHaveLength(12);
  expect(statuses(view)).toMatchObject({
    project: "running",
    setup: "pending",
    kickoff: "pending",
  });

  const current = state as ProjectNewState;
  await record(h.dataDir, current, "project", "done", "项目 demo，代号 DEMO");
  const midway = await get(h, admin, "demo");
  expect(statuses(midway)).toMatchObject({
    project: "done",
    setup: "running",
  });
  expect(midway.steps[0]?.message).toBe("项目 demo，代号 DEMO");

  for (const step of midway.steps.slice(1))
    await record(h.dataDir, current, step.key as ProjectNewStep, "done", "好");
  current.finished_at = new Date().toISOString();
  await writeProjectNewState(h.dataDir, current);
  launches[0]?.end(0);
  await until(async () => !(await get(h, admin, "demo")).running);
  const done = await get(h, admin, "demo");
  expect(done.finished_at).toEqual(expect.any(String));
  expect(Object.values(statuses(done))).toEqual(Array(12).fill("done"));

  const list = (await call(h.port, "/api/project-new", { cookie: admin }))
    .json as { projects: ProjectNewView[] };
  expect(list.projects.map((p) => p.project)).toEqual(["demo"]);
});

test("repository, code and template are passed through unchanged", async () => {
  const { h, launches, on } = await start();
  const admin = await owner(h);
  on(async (launch) => {
    await writeProjectNewState(
      launch.dataDir,
      opened(launch.dataDir, "shop", "Shop"),
    );
  });
  const created = await post(
    h,
    "/api/project-new",
    {
      name: "Shop",
      repo_url: " git@github.com:acme/shop.git ",
      code: "SHP",
      template: "general",
    },
    admin,
  );
  expect(created.status).toBe(200);
  expect(launches[0]?.args).toEqual([
    "Shop",
    "--repo",
    "git@github.com:acme/shop.git",
    "--code",
    "SHP",
    "--template",
    "general",
  ]);
});

test("a failed step shows its reason; 重试 runs the command again at it", async () => {
  const { h, launches, on } = await start();
  const admin = await owner(h);
  let state: ProjectNewState | undefined;
  on(async (launch) => {
    if (launches.length > 1) return;
    state = opened(launch.dataDir, "demo", "Demo");
    await writeProjectNewState(launch.dataDir, state);
  });
  expect(
    (await post(h, "/api/project-new", { name: "Demo" }, admin)).status,
  ).toBe(200);
  const current = state as ProjectNewState;
  await record(h.dataDir, current, "project", "done", "项目 demo");
  await record(h.dataDir, current, "setup", "done", "模板");
  await record(h.dataDir, current, "github", "failed", "gh 没有登录");
  launches[0]?.end(1, "✗ GitHub 仓库：gh 没有登录\n");
  await until(async () => !(await get(h, admin, "demo")).running);
  const failed = await get(h, admin, "demo");
  expect(statuses(failed)).toMatchObject({
    project: "done",
    setup: "done",
    github: "failed",
    app: "pending",
  });
  expect(failed.steps[2]?.message).toBe("gh 没有登录");
  // The failed step already says why; no second note.
  expect(failed.error).toBeNull();

  const retried = await post(h, "/api/project-new/demo/retry", {}, admin);
  expect(retried.status).toBe(200);
  expect(launches[1]?.args).toEqual(["--id", "demo", "Demo"]);
  const again = (retried.json as { project: ProjectNewView }).project;
  expect(again.running).toBe(true);
  expect(statuses(again)).toMatchObject({ setup: "done", github: "running" });
  // C-1049: the step running again shows no reason from its last failure.
  expect(again.steps[2]?.message).toBeNull();
  expect((await get(h, admin, "demo")).steps[2]?.message).toBeNull();
  // While it runs, a second retry starts nothing.
  const twice = await post(h, "/api/project-new/demo/retry", {}, admin);
  expect(twice.status).toBe(409);
  expect(launches).toHaveLength(2);

  // A rerun refused before any step keeps the reason for the page.
  launches[1]?.end(
    2,
    "数据目录：/x\n项目 demo 上次的项目名是 Demo，续做时不能改\n",
  );
  await until(async () => !(await get(h, admin, "demo")).running);
  const refused = await get(h, admin, "demo");
  expect(refused.error).toBe("项目 demo 上次的项目名是 Demo，续做时不能改");
  expect(statuses(refused).github).toBe("failed");
});

test("while the App step waits, the install link is shown", async () => {
  const { h, launches, on } = await start();
  const admin = await owner(h);
  let state: ProjectNewState | undefined;
  on(async (launch) => {
    state = opened(launch.dataDir, "demo", "Demo");
    await writeProjectNewState(launch.dataDir, state);
  });
  await post(h, "/api/project-new", { name: "Demo" }, admin);
  const current = state as ProjectNewState;
  for (const step of ["project", "setup", "github"] as const)
    await record(h.dataDir, current, step, "done", "好");
  const link = "https://github.com/apps/cardigan-bot/installations/new";
  await writeBootstrapState(h.dataDir, {
    version: 1,
    project: "demo",
    app: {
      app_id: 1,
      private_key_file: "merge-gate/app.pem",
      slug: "cardigan-bot",
      status: "missing",
      install_url: link,
    },
    steps: {},
  });
  const waiting = await get(h, admin, "demo");
  expect(waiting.running).toBe(true);
  expect(waiting.install_url).toBe(link);
  expect(statuses(waiting)).toMatchObject({ github: "done", app: "waiting" });

  // Installed: the command's own recheck records coverage and goes on.
  await writeBootstrapState(h.dataDir, {
    version: 1,
    project: "demo",
    app: {
      app_id: 1,
      private_key_file: "merge-gate/app.pem",
      slug: "cardigan-bot",
      status: "covered",
      installation_id: 7,
    },
    steps: {},
  });
  const covered = await get(h, admin, "demo");
  expect(covered.install_url).toBeNull();
  expect(statuses(covered).app).toBe("running");
  launches[0]?.end(0);
});

test("a refusal before the record opens is the create's error", async () => {
  const { h, launches, on } = await start();
  const admin = await owner(h);
  on((launch) =>
    launch.end(
      2,
      "数据目录：/x\n代号 DEMO 已被现有项目占用；用 --code <代号> 换一个\n",
    ),
  );
  const refused = await post(h, "/api/project-new", { name: "Demo" }, admin);
  expect(refused.status).toBe(409);
  expect(refused.body).toContain("代号 DEMO 已被现有项目占用");
  expect(launches).toHaveLength(1);
  expect(
    (
      (await call(h.port, "/api/project-new", { cookie: admin })).json as {
        projects: unknown[];
      }
    ).projects,
  ).toEqual([]);
});

test("inputs are checked before anything runs; a used name is refused", async () => {
  const { h, launches, on } = await start();
  const admin = await owner(h);
  for (const [body, text] of [
    [{ name: "  " }, "请填写项目名"],
    [{ name: "--help" }, "短横线"],
    [{ name: "x".repeat(81) }, "最长"],
    [{ name: "Demo", code: "ab" }, "代号"],
    [{ name: "Demo", repo_url: "a b" }, "仓库地址"],
    [{ name: "Demo", template: "missing" }, "项目模板 missing"],
    [{ name: "Demo", extra: 1 }, "不完整"],
  ] as const) {
    const refused = await post(h, "/api/project-new", body, admin);
    expect(refused.status, JSON.stringify(body)).toBe(400);
    expect(refused.body).toContain(text);
  }
  expect(launches).toHaveLength(0);

  on(async (launch) => {
    await writeProjectNewState(
      launch.dataDir,
      opened(launch.dataDir, "demo", "Demo"),
    );
  });
  expect(
    (await post(h, "/api/project-new", { name: "Demo" }, admin)).status,
  ).toBe(200);
  const again = await post(h, "/api/project-new", { name: "Demo" }, admin);
  expect(again.status).toBe(409);
  expect(again.body).toContain("正在新建");
  expect(launches).toHaveLength(1);
});

test("only the administrator's session gets in", async () => {
  const { h, launches } = await start();
  const admin = await owner(h);
  const by = (
    await post(h, "/api/members/invitations", { role: "member" }, admin)
  ).json as { token: string };
  const joined = await post(h, "/api/invitations/accept", {
    token: by.token,
    name: "LISI",
    login: "lisi",
    password: PASSWORD,
  });
  const member = cookieOf(joined);
  expect((joined.json as { member_id: MemberId }).member_id).toBeTruthy();
  for (const [method, path] of [
    ["GET", "/api/project-new"],
    ["GET", "/api/project-new/demo"],
    ["GET", "/api/project-new/demo/staff"],
    ["GET", "/api/project-new-staff?template=general"],
  ] as const)
    expect(
      (await call(h.port, path, { method, cookie: member })).status,
      path,
    ).toBe(403);
  expect(
    (await post(h, "/api/project-new", { name: "Sneak" }, member)).status,
  ).toBe(403);
  expect(
    (await post(h, "/api/project-new/demo/retry", {}, member)).status,
  ).toBe(403);
  expect(
    (await post(h, "/api/project-new", { name: "Sneak" })).status,
  ).toBeGreaterThanOrEqual(401);
  // An Agent's Bearer never opens the Workbench API.
  expect(
    (
      await call(h.port, "/api/project-new", {
        headers: { authorization: "Bearer cardigan-token" },
      })
    ).status,
  ).toBe(401);
  expect(launches).toHaveLength(0);
});

/**
 * C-1045 staffing on the host: general staff on two projects, one employee
 * of `other` only, two PMs (neither a standing PM anywhere yet) and one
 * host operator.
 */
function seedStaff(h: WebHarness) {
  h.store.createProject({ id: "other" as never, name: "Other" });
  const at = new Date().toISOString();
  const both = ["p-web", "other"];
  const people: [string, string, string, string[]][] = [
    ["E-1", "编码甲", "coder", both],
    ["E-2", "编码乙·专", "coder", ["other"]],
    ["E-4", "经理甲", "pm", both],
    ["E-6", "经理乙", "pm", both],
    ["E-7", "运维甲", "host_ops", both],
    ["E-9", "全员", "coder", []],
  ];
  h.store.uow.run((tx) => {
    for (const [id, name, role_id, projects] of people)
      tx.employees.put({
        id,
        name,
        title: role_id,
        bio: "",
        avatar: null,
        role_id,
        projects,
        launch_profile_ref: null,
        status: "active",
        created_at: at,
        updated_at: at,
      } as never);
  });
}
const staffOf = async (h: WebHarness, cookie: string, path: string) =>
  (await call(h.port, path, { cookie })).json as {
    employees: { id: string; selected: boolean }[];
    seats: {
      key: string;
      candidates: { id: string }[];
      selected: string | null;
    }[];
  };

test("staffing: the command's defaults are offered; only changes become flags", async () => {
  const { h, launches, on } = await start();
  seedStaff(h);
  const admin = await owner(h);
  const offered = await staffOf(
    h,
    admin,
    "/api/project-new-staff?template=general",
  );
  expect(offered.employees).toEqual([
    { id: "E-1", name: "编码甲", role_id: "coder", selected: true },
    { id: "E-2", name: "编码乙·专", role_id: "coder", selected: false },
    { id: "E-4", name: "经理甲", role_id: "pm", selected: true },
    { id: "E-6", name: "经理乙", role_id: "pm", selected: true },
    { id: "E-7", name: "运维甲", role_id: "host_ops", selected: true },
  ]);
  expect(
    offered.seats.map((s) => [
      s.key,
      s.candidates.map((c) => c.id),
      s.selected,
    ]),
  ).toEqual([
    // C-1048: neither PM holds a seat anywhere: by employee number, and
    // PM Ops goes to the other PM.
    ["pm_office", ["E-4", "E-6"], "E-4"],
    ["pm_ops", ["E-4", "E-6"], "E-6"],
    ["host_ops", ["E-7"], "E-7"],
  ]);
  expect(
    (
      await call(h.port, "/api/project-new-staff?template=missing", {
        cookie: admin,
      })
    ).status,
  ).toBe(400);

  const base = { employees: ["E-1", "E-4", "E-6", "E-7"], host_ops: "E-7" };
  // No PM in the roster: refused before the command starts.
  const unchosen = await post(
    h,
    "/api/project-new",
    {
      name: "Demo",
      staff: {
        employees: ["E-1"],
        pm_office: null,
        pm_ops: null,
        host_ops: null,
      },
    },
    admin,
  );
  expect(unchosen.status).toBe(400);
  expect(unchosen.body).toContain("PM Office没有候选");
  const wrong = await post(
    h,
    "/api/project-new",
    { name: "Demo", staff: { ...base, pm_office: "E-7", pm_ops: null } },
    admin,
  );
  expect(wrong.status).toBe(400);
  expect(wrong.body).toContain("PM Office要 pm 角色的员工");
  expect(launches).toHaveLength(0);

  on(async (launch) => {
    const name = launch.args[0] as string;
    await writeProjectNewState(
      launch.dataDir,
      opened(launch.dataDir, name.toLowerCase(), name),
    );
  });
  // Roster and host operator as by default; PM Office chosen, PM Ops follows.
  const created = await post(
    h,
    "/api/project-new",
    { name: "Demo", staff: { ...base, pm_office: "E-6", pm_ops: null } },
    admin,
  );
  expect(created.status).toBe(200);
  expect(launches[0]?.args).toEqual([
    "Demo",
    "--template",
    "general",
    "--pm-office",
    "E-6",
  ]);
  // A changed roster and both PMs chosen are all passed.
  const shop = await post(
    h,
    "/api/project-new",
    {
      name: "Shop",
      staff: {
        employees: ["E-2"],
        pm_office: "E-4",
        pm_ops: "E-6",
        host_ops: "E-7",
      },
    },
    admin,
  );
  expect(shop.status).toBe(200);
  expect(launches[1]?.args).toEqual([
    "Shop",
    "--template",
    "general",
    "--employees",
    "E-2",
    "--pm-office",
    "E-4",
    "--pm-ops",
    "E-6",
    "--host-ops",
    "E-7",
  ]);
});

test("staffing on 重试: changeable until step 8 records it, then kept", async () => {
  const { h, launches, on } = await start();
  seedStaff(h);
  const admin = await owner(h);
  let state: ProjectNewState | undefined;
  on(async (launch) => {
    if (launches.length > 1) return;
    state = opened(launch.dataDir, "demo", "Demo");
    state.input.pm_office = "E-4";
    await writeProjectNewState(launch.dataDir, state);
  });
  await post(h, "/api/project-new", { name: "Demo" }, admin);
  const current = state as ProjectNewState;
  await record(h.dataDir, current, "project", "done", "项目 demo");
  await record(h.dataDir, current, "setup", "failed", "launch.yaml 缺启动配置");
  launches[0]?.end(1);
  await until(async () => !(await get(h, admin, "demo")).running);
  const stopped = await get(h, admin, "demo");
  expect(stopped.staff).toEqual({
    recorded: false,
    employees: null,
    pm_office: "E-4",
    pm_ops: null,
    host_ops: null,
  });
  const offered = await staffOf(h, admin, "/api/project-new/demo/staff");
  expect(offered.seats.map((s) => s.selected)).toEqual(["E-4", "E-6", "E-7"]);

  // The record's own choice is passed again; a new one replaces it.
  const retried = await post(
    h,
    "/api/project-new/demo/retry",
    {
      staff: {
        employees: ["E-1", "E-4", "E-6", "E-7"],
        pm_office: "E-6",
        pm_ops: null,
        host_ops: "E-7",
      },
    },
    admin,
  );
  expect(retried.status).toBe(200);
  expect(launches[1]?.args).toEqual([
    "--id",
    "demo",
    "Demo",
    "--pm-office",
    "E-6",
  ]);
  launches[1]?.end(1);
  await until(async () => !(await get(h, admin, "demo")).running);

  // Step 8 recorded the choice: a retry keeps it and refuses a change.
  current.outputs.staff = { add: ["E-1"], pm_office: "E-6", reasons: {} };
  await writeProjectNewState(h.dataDir, current);
  expect((await get(h, admin, "demo")).staff.recorded).toBe(true);
  const changed = await post(
    h,
    "/api/project-new/demo/retry",
    {
      staff: {
        employees: ["E-1"],
        pm_office: "E-4",
        pm_ops: null,
        host_ops: null,
      },
    },
    admin,
  );
  expect(changed.status).toBe(409);
  expect(changed.body).toContain("已经定了");
  expect(launches).toHaveLength(2);
  expect(
    (await post(h, "/api/project-new/demo/retry", { extra: 1 }, admin)).status,
  ).toBe(400);
  expect((await post(h, "/api/project-new/demo/retry", {}, admin)).status).toBe(
    200,
  );
  expect(launches[2]?.args).toEqual(["--id", "demo", "Demo"]);
  launches[2]?.end(0);
});

/**
 * C-1050 (V-3911 #1): E-4 is the only PM of the new project, so by default
 * E-4 is both PM Office and PM Ops. E-30 serves `other` only (dedicated) and
 * is its PM Office: chosen as PM Ops, E-30 joins and would outrank E-4 for
 * the PM Office the page still shows as E-4.
 */
function seedSplitPms(h: WebHarness) {
  h.store.createProject({ id: "other" as never, name: "Other" });
  const at = new Date().toISOString();
  const both = ["p-web", "other"];
  const people: [string, string, string, string[]][] = [
    ["E-1", "编码甲", "coder", both],
    ["E-4", "经理甲", "pm", both],
    ["E-7", "运维甲", "host_ops", both],
    ["E-30", "经理丙·专", "pm", ["other"]],
  ];
  h.store.uow.run((tx) => {
    for (const [id, name, role_id, projects] of people)
      tx.employees.put({
        id,
        name,
        title: role_id,
        bio: "",
        avatar: null,
        role_id,
        projects,
        launch_profile_ref: null,
        status: "active",
        created_at: at,
        updated_at: at,
      } as never);
    tx.assignments.put(
      "other" as never,
      {
        id: "A-30",
        scope: "standing",
        standing_mode: "office",
        role_id: "pm",
        role_version: 1,
        status: "active",
        runtime_state: "not_provisioned",
        machine_id: "local",
        runtime_ref: null,
        mcp_token_id: "other-office",
        employee_id: "E-30",
        created_at: at,
      } as never,
    );
  });
}

/** The seats `cardigan project new` decides from these flags (its step 8). */
function seatsFromArgs(
  h: WebHarness,
  project: string,
  args: readonly string[],
) {
  const flag = (name: string) => {
    const at = args.indexOf(`--${name}`);
    return at < 0 ? {} : { [name.replace("-", "_")]: args[at + 1] };
  };
  const employees = args.indexOf("--employees");
  const planned = planProjectNewStaff(
    {
      ...readProjectNewStaffFacts(h.store, project),
      roles: new Set(["coder", "pm", "host_ops"]),
    },
    {
      ...(employees < 0
        ? {}
        : { employees: String(args[employees + 1]).split(",") }),
      ...flag("pm-office"),
      ...flag("pm-ops"),
      ...flag("host-ops"),
    },
  );
  expect(planned.ok).toBe(true);
  return planned.ok ? planned.plan.seats : undefined;
}

test("staffing: a changed seat keeps the others as the page shows them", async () => {
  const { h, launches, on } = await start();
  seedSplitPms(h);
  const admin = await owner(h);
  const offered = await staffOf(
    h,
    admin,
    "/api/project-new-staff?template=general",
  );
  expect(offered.employees.map((e) => [e.id, e.selected])).toEqual([
    ["E-1", true],
    ["E-4", true],
    ["E-7", true],
    ["E-30", false],
  ]);
  expect(offered.seats.map((s) => s.selected)).toEqual(["E-4", "E-4", "E-7"]);
  on(async (launch) => {
    const name = launch.args[0] as string;
    await writeProjectNewState(
      launch.dataDir,
      opened(launch.dataDir, name.toLowerCase(), name),
    );
  });
  const roster = ["E-1", "E-4", "E-7"];

  // Nothing changed: no flags, the command decides as by default.
  expect(
    (
      await post(
        h,
        "/api/project-new",
        {
          name: "Same",
          staff: {
            employees: roster,
            pm_office: "E-4",
            pm_ops: "E-4",
            host_ops: "E-7",
          },
        },
        admin,
      )
    ).status,
  ).toBe(200);
  expect(launches[0]?.args).toEqual(["Same", "--template", "general"]);
  expect(seatsFromArgs(h, "same", launches[0]?.args ?? [])).toEqual({
    pm_office: "E-4",
    pm_ops: "E-4",
    host_ops: "E-7",
  });

  // Only PM Ops changed: the PM Office it would move is passed as well.
  expect(
    (
      await post(
        h,
        "/api/project-new",
        {
          name: "Demo",
          staff: {
            employees: roster,
            pm_office: "E-4",
            pm_ops: "E-30",
            host_ops: "E-7",
          },
        },
        admin,
      )
    ).status,
  ).toBe(200);
  expect(launches[1]?.args).toEqual([
    "Demo",
    "--template",
    "general",
    "--pm-office",
    "E-4",
    "--pm-ops",
    "E-30",
  ]);
  expect(seatsFromArgs(h, "demo", launches[1]?.args ?? [])).toEqual({
    pm_office: "E-4",
    pm_ops: "E-30",
    host_ops: "E-7",
  });

  // Each seat changed alone ends up as chosen.
  const choices = [
    { pm_office: "E-30", pm_ops: "E-4", host_ops: "E-7" },
    { pm_office: "E-30", pm_ops: "E-30", host_ops: "E-7" },
    { pm_office: "E-4", pm_ops: "E-4", host_ops: "E-7" },
  ];
  for (const [i, seats] of choices.entries()) {
    const name = `Pick${i}`;
    expect(
      (
        await post(
          h,
          "/api/project-new",
          { name, staff: { employees: roster, ...seats } },
          admin,
        )
      ).status,
    ).toBe(200);
    const args = launches.at(-1)?.args ?? [];
    expect(args[0]).toBe(name);
    expect(seatsFromArgs(h, name.toLowerCase(), args)).toEqual(seats);
  }
});

/**
 * C-1050 with C-1048's rule, on this host's standing seats: p-web plays the
 * primary cardigan (E-5 its external PM Office, E-6 PM Ops, E-7 主机运维),
 * sensen-godot has its own E-15, E-24, E-25.
 */
function seedThisHost(h: WebHarness) {
  h.store.createProject({ id: "sensen-godot" as never, name: "Sensen" });
  const at = new Date().toISOString();
  const people: [string, string, string, string][] = [
    ["E-1", "赵云", "coder", "p-web"],
    ["E-4", "诸葛亮", "pm", "p-web"],
    ["E-5", "张良", "pm", "p-web"],
    ["E-6", "王熙凤", "pm", "p-web"],
    ["E-7", "韩信", "host_ops", "p-web"],
    ["E-15", "萧何·森", "pm", "sensen-godot"],
    ["E-24", "庄周·森", "pm", "sensen-godot"],
    ["E-25", "后裔·森", "host_ops", "sensen-godot"],
  ];
  const seats: [string, string, string, string, boolean][] = [
    ["A-1415", "p-web", "E-5", "office", true],
    ["A-2833", "p-web", "E-6", "ops", false],
    ["A-2766", "p-web", "E-7", "host_ops", false],
    ["A-15", "sensen-godot", "E-15", "office", false],
    ["A-24", "sensen-godot", "E-24", "ops", false],
    ["A-25", "sensen-godot", "E-25", "host_ops", false],
  ];
  h.store.uow.run((tx) => {
    for (const [id, name, role_id, project] of people)
      tx.employees.put({
        id,
        name,
        title: role_id,
        bio: "",
        avatar: null,
        role_id,
        projects: [project],
        launch_profile_ref: null,
        status: "active",
        created_at: at,
        updated_at: at,
      } as never);
    for (const [id, project, employee_id, mode, external] of seats)
      tx.assignments.put(
        project as never,
        {
          id,
          scope: "standing",
          ...(mode === "host_ops"
            ? { role_id: "host_ops" }
            : { role_id: "pm", standing_mode: mode }),
          role_version: 1,
          status: "active",
          runtime_state: "not_provisioned",
          machine_id: "local",
          runtime_ref: null,
          mcp_token_id: `${id}-token`,
          employee_id,
          ...(external ? { external: true } : {}),
          created_at: at,
        } as never,
      );
  });
}

test("staffing on this host: E-4/E-6/E-7 by default; any change is kept", async () => {
  const { h, launches, on } = await start();
  seedThisHost(h);
  const admin = await owner(h);
  const offered = await staffOf(
    h,
    admin,
    "/api/project-new-staff?template=general",
  );
  expect(offered.employees.filter((e) => e.selected).map((e) => e.id)).toEqual([
    "E-1",
    "E-4",
    "E-5",
    "E-6",
    "E-7",
  ]);
  expect(offered.seats.map((s) => s.selected)).toEqual(["E-4", "E-6", "E-7"]);
  on(async (launch) => {
    const name = launch.args[0] as string;
    await writeProjectNewState(
      launch.dataDir,
      opened(launch.dataDir, name.toLowerCase(), name),
    );
  });
  const roster = ["E-1", "E-4", "E-5", "E-6", "E-7"];
  const defaults = { pm_office: "E-4", pm_ops: "E-6", host_ops: "E-7" };
  const choices = [
    defaults,
    { ...defaults, pm_office: "E-6" },
    { ...defaults, pm_office: "E-6", pm_ops: "E-4" },
    { ...defaults, pm_ops: "E-4" },
    { ...defaults, pm_ops: "E-15" },
    { ...defaults, pm_office: "E-15" },
    { ...defaults, host_ops: "E-25" },
  ];
  for (const [i, seats] of choices.entries()) {
    const name = `Host${i}`;
    expect(
      (
        await post(
          h,
          "/api/project-new",
          { name, staff: { employees: roster, ...seats } },
          admin,
        )
      ).status,
    ).toBe(200);
    const args = launches.at(-1)?.args ?? [];
    expect(args[0]).toBe(name);
    expect(seatsFromArgs(h, name.toLowerCase(), args)).toEqual(seats);
  }
  // Unchanged: a plain `cardigan project new`.
  expect(launches[0]?.args).toEqual(["Host0", "--template", "general"]);
});

test("C-1049: a project new already running elsewhere is shown running and not started again", async () => {
  const { h, launches, on } = await start();
  const admin = await owner(h);
  let state: ProjectNewState | undefined;
  on(async (launch) => {
    if (launches.length > 1) return;
    state = opened(launch.dataDir, "demo", "Demo");
    await writeProjectNewState(launch.dataDir, state);
  });
  await post(h, "/api/project-new", { name: "Demo" }, admin);
  const current = state as ProjectNewState;
  await record(h.dataDir, current, "project", "done", "项目 demo");
  await record(h.dataDir, current, "setup", "failed", "launch.yaml 缺启动配置");
  launches[0]?.end(1);
  await until(async () => !(await get(h, admin, "demo")).running);

  // A terminal run (here: this process) holds the command's lock.
  const terminal = await acquireProjectNewLock(h.dataDir, "demo");
  expect(terminal.ok).toBe(true);
  const view = await get(h, admin, "demo");
  expect(view.running).toBe(true);
  expect(statuses(view).setup).toBe("running");
  expect(view.steps[1]?.message).toBeNull();
  const refused = await post(h, "/api/project-new/demo/retry", {}, admin);
  expect(refused.status).toBe(409);
  expect(refused.body).toContain("正在新建，没有重复启动");
  expect(launches).toHaveLength(1);

  if (terminal.ok) await terminal.release();
  const stopped = await get(h, admin, "demo");
  expect(stopped.running).toBe(false);
  expect(statuses(stopped).setup).toBe("failed");
  expect(stopped.steps[1]?.message).toBe("launch.yaml 缺启动配置");
  expect((await post(h, "/api/project-new/demo/retry", {}, admin)).status).toBe(
    200,
  );
  expect(launches).toHaveLength(2);
  launches[1]?.end(0);
});

test("the command is the CLI beside this server", () => {
  expect(cliBinPath()).toMatch(/apps\/cli\/dist\/bin\.js$/u);
});
