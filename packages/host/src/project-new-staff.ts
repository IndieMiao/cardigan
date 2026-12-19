import {
  type Employee,
  employeeInProject,
  employeeNameKey,
} from "@cardigan/domain";
import { listRoleVersions, type Store } from "@cardigan/store";

/**
 * C-1045 / C-1047: who `cardigan project new` adds to the new project (step
 * employees) and who holds its standing seats (step standing). One pure
 * planner shared by the command and the Workbench page (C-1043), so both
 * offer the same defaults.
 *
 * Default roster: active employees whose role the new project has and who
 * are *general*. An explicit mark on the employee (`staffing`: general or
 * dedicated) decides; without one, serving the host's primary project (the
 * first one created, cardigan on the original host) means general and
 * anything else — e.g. sensen's “·森” staff, however many projects they
 * serve — means dedicated. Employees with an empty project list already
 * serve every project and need no change. `employees` replaces the default
 * roster.
 *
 * Default seat holder, per seat: among active, non-external employees of the
 * seat's role who will serve the new project, the one holding the same seat
 * in the primary project, then the one holding it in the most other projects
 * (ties: lower employee number); with nobody holding it elsewhere, the only
 * candidate, else (C-1048) the candidate holding no other standing seat in
 * any other project, then the lower employee number. Seats held through an
 * external assignment are not holdings and external employees are never
 * candidates. PM Ops
 * avoids the PM Office's employee while another candidate exists. Explicit
 * seats are always used (and added).
 */

export const STANDING_SEATS = [
  { key: "pm_office", flag: "pm-office", label: "PM Office", role: "pm" },
  { key: "pm_ops", flag: "pm-ops", label: "PM Ops", role: "pm" },
  { key: "host_ops", flag: "host-ops", label: "主机运维", role: "host_ops" },
] as const;
export type StandingSeat = (typeof STANDING_SEATS)[number]["key"];

export interface ProjectNewStaffChoice {
  /** Exactly these employees join (plus explicit seat holders). */
  readonly employees?: readonly string[];
  readonly pm_office?: string;
  readonly pm_ops?: string;
  readonly host_ops?: string;
}

export interface ProjectNewStaffFacts {
  readonly project: string;
  /** Active roles of the new project. */
  readonly roles: ReadonlySet<string>;
  /**
   * Projects on the host; memberships of removed projects are not counted.
   * Omitted: every listed membership counts.
   */
  readonly projects?: ReadonlySet<string>;
  /**
   * C-1047: the host's primary project, the first created besides the new
   * one. Omitted (no other project): unmarked employees count as general.
   */
  readonly primary?: string;
  readonly employees: readonly Employee[];
  /** Employees bound to an external standing assignment anywhere. */
  readonly external: ReadonlySet<string>;
  /** Standing seats held in other projects. */
  readonly holdings: readonly {
    readonly employee_id: string;
    readonly project_id: string;
    readonly seat: StandingSeat;
  }[];
}

export interface ProjectNewStaffPlan {
  /** Employee IDs to add the project to, by employee number. */
  readonly add: readonly string[];
  /** Employees of the project's roles left out as dedicated. */
  readonly dedicated: readonly string[];
  readonly seats: Readonly<Record<StandingSeat, string | undefined>>;
  /** Why each seat got its holder, for the command output. */
  readonly reasons: Readonly<Record<StandingSeat, string | undefined>>;
}

export type ProjectNewStaffResult =
  | { readonly ok: true; readonly plan: ProjectNewStaffPlan }
  | {
      readonly ok: false;
      readonly problems: readonly string[];
      /**
       * When only some seats had no default (no candidate among the
       * roster): the roster and the seats that were decided, the rest
       * undefined; the Workbench page (C-1043) preselects these and asks
       * for the rest.
       */
      readonly partial?: ProjectNewStaffPlan;
    };

const number = (id: string) => Number(id.replace(/^E-/u, "")) || 0;
const byNumber = (a: { id: string }, b: { id: string }) =>
  number(a.id) - number(b.id) || a.id.localeCompare(b.id);
export const seatSpec = (seat: StandingSeat) =>
  STANDING_SEATS.find((s) => s.key === seat) as (typeof STANDING_SEATS)[number];
export const describeEmployee = (e: {
  readonly id: string;
  readonly name: string;
}) => `${e.id} ${e.name}`;

/** Split a `--employees` value: comma separated, blanks dropped, no repeats. */
export function parseEmployeeList(value: string): string[] {
  return [
    ...new Set(
      value
        .split(/[,，]/u)
        .map((item) => item.trim())
        .filter(Boolean),
    ),
  ];
}

/** By ID, or by an active employee's display name (like `--employee`). */
function findEmployee(employees: readonly Employee[], reference: string) {
  return (
    employees.find((e) => e.id === reference) ??
    employees.find(
      (e) =>
        e.status === "active" &&
        employeeNameKey(e.name) === employeeNameKey(reference),
    )
  );
}

/**
 * Check one explicit seat holder; the reason names the flag, the employee and
 * what is wrong with it.
 */
export function checkSeatEmployee(
  facts: Pick<ProjectNewStaffFacts, "employees" | "external">,
  seat: StandingSeat,
  reference: string,
): { ok: true; employee: Employee } | { ok: false; problem: string } {
  const spec = seatSpec(seat);
  const employee = findEmployee(facts.employees, reference);
  const flag = `--${spec.flag} ${reference}`;
  if (!employee) return { ok: false, problem: `${flag}：没有这个员工` };
  if (employee.status !== "active")
    return {
      ok: false,
      problem: `${flag}：${describeEmployee(employee)} 不是在职员工`,
    };
  if (employee.role_id !== spec.role)
    return {
      ok: false,
      problem: `${flag}：${describeEmployee(employee)} 的角色是 ${employee.role_id}，${spec.label}要 ${spec.role} 角色的员工`,
    };
  if (facts.external.has(employee.id))
    return {
      ok: false,
      problem: `${flag}：${describeEmployee(employee)} 是外接员工，不能当内部常驻身份`,
    };
  return { ok: true, employee };
}

/**
 * C-1047: the employee's mark, or inferred from serving the primary project.
 * Only meaningful for employees not yet serving the new project.
 */
export function isGeneral(
  facts: Pick<ProjectNewStaffFacts, "primary">,
  employee: Employee,
): boolean {
  if (employee.staffing === "general") return true;
  if (employee.staffing === "dedicated") return false;
  return (
    facts.primary === undefined ||
    (employee.projects ?? []).includes(facts.primary as never)
  );
}

export function planProjectNewStaff(
  facts: ProjectNewStaffFacts,
  choice: ProjectNewStaffChoice = {},
): ProjectNewStaffResult {
  const { project, roles } = facts;
  const problems: string[] = [];
  const serving = (e: Employee) => employeeInProject(e, project);
  const others = (e: Employee) =>
    (e.projects ?? []).filter(
      (p) => p !== project && (facts.projects?.has(p) ?? true),
    );
  const active = facts.employees
    .filter((e) => e.status === "active")
    .sort(byNumber);

  const joining = new Map<string, Employee>();
  const dedicated: string[] = [];
  if (choice.employees !== undefined) {
    for (const reference of choice.employees) {
      const employee = findEmployee(facts.employees, reference);
      if (!employee) problems.push(`--employees：没有员工 ${reference}`);
      else if (employee.status !== "active")
        problems.push(
          `--employees：${describeEmployee(employee)} 不是在职员工`,
        );
      else if (!roles.has(employee.role_id))
        problems.push(
          `--employees：${describeEmployee(employee)} 的角色 ${employee.role_id} 不在本项目`,
        );
      else if (!serving(employee)) joining.set(employee.id, employee);
    }
  } else {
    const pool = active.filter((e) => roles.has(e.role_id) && !serving(e));
    for (const employee of pool) {
      if (isGeneral(facts, employee)) joining.set(employee.id, employee);
      else dedicated.push(employee.id);
    }
  }

  const seats: Record<StandingSeat, string | undefined> = {
    pm_office: undefined,
    pm_ops: undefined,
    host_ops: undefined,
  };
  const reasons: Record<StandingSeat, string | undefined> = {
    pm_office: undefined,
    pm_ops: undefined,
    host_ops: undefined,
  };
  for (const spec of STANDING_SEATS) {
    const reference = choice[spec.key];
    if (reference === undefined) continue;
    const checked = checkSeatEmployee(facts, spec.key, reference);
    if (!checked.ok) {
      problems.push(checked.problem);
      continue;
    }
    seats[spec.key] = checked.employee.id;
    reasons[spec.key] = `--${spec.flag} 指定`;
    if (!serving(checked.employee))
      joining.set(checked.employee.id, checked.employee);
  }
  if (problems.length) return { ok: false, problems };

  for (const spec of STANDING_SEATS) {
    if (seats[spec.key] !== undefined) continue;
    let candidates = active.filter(
      (e) =>
        e.role_id === spec.role &&
        !facts.external.has(e.id) &&
        (serving(e) || joining.has(e.id)),
    );
    let apart = false;
    if (spec.key === "pm_ops" && seats.pm_office !== undefined) {
      const others = candidates.filter((e) => e.id !== seats.pm_office);
      apart = others.length > 0 && others.length < candidates.length;
      if (others.length) candidates = others;
    }
    const held = (e: Employee) =>
      new Set(
        facts.holdings
          .filter(
            (h) =>
              h.employee_id === e.id &&
              h.seat === spec.key &&
              h.project_id !== project,
          )
          .map((h) => h.project_id),
      ).size;
    const inPrimary = (e: Employee) =>
      facts.primary !== undefined &&
      facts.holdings.some(
        (h) =>
          h.employee_id === e.id &&
          h.seat === spec.key &&
          h.project_id === facts.primary,
      );
    const ranked = candidates
      .map((e) => ({ e, count: held(e), primary: inPrimary(e) }))
      .filter((r) => r.count > 0)
      .sort(
        (a, b) =>
          Number(b.primary) - Number(a.primary) ||
          b.count - a.count ||
          byNumber(a.e, b.e),
      );
    const top = ranked[0];
    if (top) {
      seats[spec.key] = top.e.id;
      reasons[spec.key] = top.primary
        ? `在主项目 ${facts.primary} 当${spec.label}`
        : `已在 ${top.count} 个项目当${spec.label}`;
      continue;
    }
    if (candidates.length === 1) {
      const only = candidates[0] as Employee;
      seats[spec.key] = only.id;
      reasons[spec.key] = apart
        ? `PM Office 之外唯一的 ${spec.role} 员工`
        : `本项目唯一的 ${spec.role} 员工`;
      continue;
    }
    if (candidates.length > 1) {
      // C-1048: nobody held this seat elsewhere. Prefer whoever holds no
      // other standing seat in any other project, then the lower number.
      const busy = (e: Employee) =>
        facts.holdings.some(
          (h) => h.employee_id === e.id && h.project_id !== project,
        );
      const free = candidates.filter((e) => !busy(e));
      const pick = (free[0] ?? candidates[0]) as Employee;
      seats[spec.key] = pick.id;
      const all = `候选 ${candidates.map(describeEmployee).join("、")} 都没在其它项目当${spec.label}`;
      reasons[spec.key] =
        free.length === 0
          ? `${all}，都有其它常驻身份，按员工编号选 ${describeEmployee(pick)}`
          : free.length === candidates.length
            ? `${all}，都没有其它常驻身份，按员工编号选 ${describeEmployee(pick)}`
            : free.length === 1
              ? `${all}，选没有其它常驻身份的 ${describeEmployee(pick)}`
              : `${all}，没有其它常驻身份的 ${free.map(describeEmployee).join("、")} 中按员工编号选 ${describeEmployee(pick)}`;
      continue;
    }
    const anywhere = active.filter(
      (e) => e.role_id === spec.role && !facts.external.has(e.id),
    );
    // No such employee at all: the legacy unnamed seat decides (createStandingPm).
    if (anywhere.length)
      problems.push(
        `${spec.label}没有候选：在职的 ${spec.role} 员工 ${anywhere.map((e) => `${describeEmployee(e)}（${others(e).join("、") || "所有项目"}）`).join("、")} 都不在新项目的员工里；用 --${spec.flag} <E-n> 指定，或用 --employees 把他们列进来`,
      );
  }
  const plan: ProjectNewStaffPlan = {
    add: [...joining.values()].sort(byNumber).map((e) => e.id),
    dedicated,
    seats,
    reasons,
  };
  if (problems.length) return { ok: false, problems, partial: plan };
  return { ok: true, plan };
}

/** Read the planner's facts for `project` from the store, in one read. */
export function readProjectNewStaffFacts(
  store: Store,
  project: string,
): ProjectNewStaffFacts {
  return store.uow.read((tx) => {
    const roles = new Set(
      listRoleVersions(tx, project as never)
        .filter((role) => role.status !== "inactive")
        .map((role) => role.role_id as string),
    );
    const holdings: {
      employee_id: string;
      project_id: string;
      seat: StandingSeat;
    }[] = [];
    const external = new Set<string>(
      (tx.employees.assignmentActivity?.() ?? [])
        .filter((a) => a.has_external_standing_assignment)
        .map((a) => a.employee_id),
    );
    // Ordered by creation: the first other project is the primary one.
    const projects = store.listProjects().map((p) => p.id as string);
    const primary = projects.find((id) => id !== project);
    for (const id of projects) {
      for (const a of tx.assignments.list(id)) {
        if (a.scope !== "standing" || !a.employee_id) continue;
        if (a.external && a.status !== "released") external.add(a.employee_id);
        if (a.status !== "active" || id === project || a.external) continue;
        const seat: StandingSeat | undefined =
          a.role_id === "host_ops"
            ? "host_ops"
            : a.role_id === "pm" && a.standing_mode === "office"
              ? "pm_office"
              : a.role_id === "pm" && a.standing_mode === "ops"
                ? "pm_ops"
                : undefined;
        if (seat)
          holdings.push({ employee_id: a.employee_id, project_id: id, seat });
      }
    }
    return {
      project,
      roles,
      projects: new Set(projects),
      ...(primary === undefined ? {} : { primary }),
      employees: tx.employees.list(),
      external,
      holdings,
    };
  });
}
