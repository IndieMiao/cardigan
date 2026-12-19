import type {
  CardiganClient,
  ProjectNewInput,
  ProjectNewStaffInput,
  ProjectNewStaffOptions,
  ProjectNewStepStatus,
  ProjectNewView,
} from "../api.js";
import { ApiError } from "../api.js";

/**
 * C-1043: an in-memory stand-in for the “新建项目” API (tests and the
 * screenshot fixture). Records follow the twelve steps of
 * `cardigan project new`; the test moves them on with `advance`, `fail`,
 * `wait` and `finish`. Synthetic values only.
 */

export const PROJECT_NEW_STEP_LABELS: readonly (readonly [string, string])[] = [
  ["project", "建项目、登记代号"],
  ["setup", "角色和项目偏好"],
  ["github", "GitHub 仓库、部署密钥和检查工作流"],
  ["app", "GitHub App 覆盖仓库"],
  ["clone", "仓库克隆到主机"],
  ["repo", "登记仓库和基线"],
  ["merge_gate", "合并闸门"],
  ["employees", "员工加上本项目"],
  ["standing", "建常驻 PM Office、PM Ops、主机运维"],
  ["start", "启动常驻会话"],
  ["kickoff", "开工需求卡"],
  ["doctor", "project doctor"],
];

/**
 * Synthetic staffing (C-1045 defaults): general staff preselected, a
 * one-project employee left out; PM Office has no default (two PMs, neither
 * holds it elsewhere) unless `seeded`.
 */
export function projectNewStaffOptions(seeded = true): ProjectNewStaffOptions {
  return {
    employees: [
      { id: "E-1", name: "编码甲", role_id: "coder", selected: true },
      { id: "E-2", name: "审核乙", role_id: "reviewer", selected: true },
      { id: "E-3", name: "设计丙", role_id: "designer", selected: true },
      { id: "E-30", name: "编码丁·专", role_id: "coder", selected: false },
    ],
    seats: [
      {
        key: "pm_office",
        label: "PM Office",
        candidates: [
          { id: "E-4", name: "经理甲" },
          { id: "E-6", name: "经理乙" },
        ],
        selected: seeded ? "E-4" : null,
      },
      {
        key: "pm_ops",
        label: "PM Ops",
        candidates: [
          { id: "E-4", name: "经理甲" },
          { id: "E-6", name: "经理乙" },
        ],
        selected: "E-6",
      },
      {
        key: "host_ops",
        label: "主机运维",
        candidates: [{ id: "E-7", name: "运维甲" }],
        selected: "E-7",
      },
    ],
  };
}

const AT = "2026-01-01T00:00:00.000Z";

type Step = {
  status: ProjectNewStepStatus;
  message: string | null;
  at: string | null;
};
interface Mutable {
  project: string;
  name: string;
  code: string;
  repo_url: string | null;
  template: string | null;
  running: boolean;
  finished_at: string | null;
  error: string | null;
  install_url: string | null;
  staff: ProjectNewView["staff"];
  steps: Step[];
}

function freeze(record: Mutable): ProjectNewView {
  return {
    project: record.project,
    name: record.name,
    code: record.code,
    repo_url: record.repo_url,
    template: record.template,
    from: null,
    running: record.running,
    finished_at: record.finished_at,
    created_at: AT,
    updated_at: AT,
    error: record.error,
    install_url: record.install_url,
    staff: record.staff,
    steps: record.steps.map((step, i) => ({
      key: PROJECT_NEW_STEP_LABELS[i]?.[0] ?? String(i),
      label: PROJECT_NEW_STEP_LABELS[i]?.[1] ?? String(i),
      ...step,
    })),
  };
}

const idOf = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "") || "prj";

export function projectNewApi(seed: readonly Partial<Mutable>[] = []) {
  const records: Mutable[] = [];
  const calls: {
    created: ProjectNewInput[];
    retried: string[];
    retriedStaff: (ProjectNewStaffInput | undefined)[];
    staffLoads: string[];
  } = { created: [], retried: [], retriedStaff: [], staffLoads: [] };
  let staffOptions = projectNewStaffOptions();
  const blank = (): Step[] =>
    PROJECT_NEW_STEP_LABELS.map(() => ({
      status: "pending",
      message: null,
      at: null,
    }));
  const add = (input: Partial<Mutable> & { project: string; name: string }) => {
    const record: Mutable = {
      code: "DEMO",
      repo_url: null,
      template: "general",
      running: true,
      finished_at: null,
      error: null,
      install_url: null,
      staff: {
        recorded: false,
        employees: null,
        pm_office: null,
        pm_ops: null,
        host_ops: null,
      },
      steps: blank(),
      ...input,
    };
    if (!record.steps.some((s) => s.status !== "pending") && record.running)
      (record.steps[0] as Step).status = "running";
    records.push(record);
    return record;
  };
  for (const item of seed)
    add({ project: "seed", name: "Seed", ...item } as Mutable);
  const find = (project: string) => {
    const record = records.find((r) => r.project === project);
    if (!record) throw new Error(`no record ${project}`);
    return record;
  };
  const current = (record: Mutable) =>
    record.steps.findIndex((s) => s.status !== "done");
  let refuse: string | undefined;
  const client: Partial<CardiganClient> = {
    projectTemplateChoices: async () => ({
      templates: [
        {
          id: "general",
          name: "通用",
          builtin: true,
          version: 1,
          status: "active",
          projects: [],
          updated_at: null,
        },
        {
          id: "web-app",
          name: "网页应用",
          builtin: false,
          version: 2,
          status: "active",
          projects: [],
          updated_at: AT,
        },
      ],
    }),
    projectNewList: async () => ({ projects: records.map(freeze) }),
    createProjectNew: async (input) => {
      calls.created.push(input);
      if (refuse) {
        const message = refuse;
        refuse = undefined;
        throw new ApiError(409, "project_new_rejected", message);
      }
      const record = add({
        project: idOf(input.name),
        name: input.name,
        code: input.code ?? "DEMO",
        repo_url: input.repo_url ?? null,
        template: input.template ?? "general",
        ...(input.staff
          ? {
              staff: {
                recorded: false,
                employees: input.staff.employees,
                pm_office: input.staff.pm_office,
                pm_ops: input.staff.pm_ops,
                host_ops: input.staff.host_ops,
              },
            }
          : {}),
      });
      return { project: freeze(record) };
    },
    projectNewStaff: async (target) => {
      calls.staffLoads.push(
        "project" in target ? `project:${target.project}` : target.template,
      );
      return staffOptions;
    },
    retryProjectNew: async (project, staff) => {
      calls.retried.push(project);
      calls.retriedStaff.push(staff);
      const record = find(project);
      record.running = true;
      record.error = null;
      const i = current(record);
      if (i >= 0) (record.steps[i] as Step).status = "running";
      return { project: freeze(record) };
    },
  };
  return {
    client,
    calls,
    /** What the staffing endpoint answers from now on. */
    setStaffOptions(options: ProjectNewStaffOptions) {
      staffOptions = options;
    },
    /** The next create is refused with this reason. */
    refuseNext(reason: string) {
      refuse = reason;
    },
    /** The running step is done; the next one runs. */
    advance(project: string, message = "好") {
      const record = find(project);
      const i = current(record);
      Object.assign(record.steps[i] as Step, {
        status: "done",
        message,
        at: AT,
      });
      const next = record.steps[i + 1];
      if (next) next.status = "running";
    },
    fail(project: string, reason: string) {
      const record = find(project);
      const i = current(record);
      Object.assign(record.steps[i] as Step, {
        status: "failed",
        message: reason,
        at: AT,
      });
      record.running = false;
    },
    wait(project: string, url: string, running = true) {
      const record = find(project);
      const i = current(record);
      (record.steps[i] as Step).status = "waiting";
      record.install_url = url;
      record.running = running;
    },
    finish(project: string) {
      const record = find(project);
      for (const step of record.steps)
        Object.assign(step, { status: "done", message: step.message ?? "好" });
      record.install_url = null;
      record.running = false;
      record.finished_at = AT;
      record.staff = { ...record.staff, recorded: true };
    },
  };
}
