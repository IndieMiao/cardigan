import {
  EMPLOYEE_STAFFING,
  type Employee,
  type EmployeeActor,
  type EmployeeCommandPorts,
  type EmployeeEffect,
  employeeDisplayName,
  employeeNameKey,
  employeeTextError,
} from "../employee.js";
import type { Result } from "../errors.js";
import { globalAdminError, globalEventActor } from "../global.js";
import { type EmployeeId, parseId } from "../ids.js";
import { transition } from "../transitions.js";
import { attempt, ensure, unwrap } from "./core.js";

export interface CreateEmployeeInput {
  readonly name: string;
  readonly title: string;
  readonly role_id: string;
  readonly projects?: Employee["projects"];
  readonly staffing?: Employee["staffing"];
  readonly bio?: string;
  readonly avatar?: string | null;
  readonly launch_profile_ref?: string | null;
}
export type UpdateEmployeeInput = Partial<
  Pick<
    Employee,
    | "name"
    | "title"
    | "role_id"
    | "bio"
    | "avatar"
    | "launch_profile_ref"
    | "projects"
    | "staffing"
  >
>;

function human(actor: EmployeeActor): void {
  ensure(actor.kind === "human", "forbidden_tool", "只有人可以管理员工");
  // C-987: only the administrator manages employees.
  ensure(
    globalAdminError(actor) === undefined,
    "forbidden_tool",
    "只有管理员可以管理员工",
  );
}

function field(
  value: unknown,
  label: string,
  limit?: number,
  required = false,
): asserts value is string {
  const error = employeeTextError(value, label, limit, required);
  ensure(error === undefined, "validation_failed", error ?? "员工字段不合法");
}

function validate(
  employee: Omit<Employee, "id"> & { readonly id?: EmployeeId },
  others: readonly Employee[],
  ports: EmployeeCommandPorts,
  checkProfile: boolean,
): void {
  if (employee.projects !== undefined) {
    ensure(
      Array.isArray(employee.projects),
      "validation_failed",
      "所属项目必须是列表",
    );
    for (const id of employee.projects) {
      field(id, "项目编号", undefined, true);
      ensure(id === id.trim(), "validation_failed", "项目编号不能含首尾空格");
    }
    ensure(
      new Set(employee.projects).size === employee.projects.length,
      "validation_failed",
      "所属项目不能重复",
    );
  }
  ensure(
    employee.staffing === undefined ||
      employee.staffing === null ||
      (EMPLOYEE_STAFFING as readonly unknown[]).includes(employee.staffing),
    "validation_failed",
    "新项目标记只能是 general（通用）、dedicated（专属）或留空（自动）",
  );
  field(employee.name, "名字", 40, true);
  field(employee.title, "职位", 40, true);
  field(employee.bio, "简介", 200);
  field(employee.role_id, "角色", undefined, true);
  ensure(
    /^[a-z0-9][a-z0-9._-]*$/u.test(employee.role_id),
    "validation_failed",
    "角色编号不合法",
  );
  if (employee.avatar !== null)
    field(employee.avatar, "头像引用", undefined, true);
  if (employee.avatar?.startsWith("library:")) {
    const occupant = others.find(
      (other) => other.id !== employee.id && other.avatar === employee.avatar,
    );
    ensure(
      !occupant,
      "validation_failed",
      `人物已被员工 ${occupant?.name}（${occupant?.id}）使用，在职和离职员工均占用人物`,
    );
  }
  if (employee.launch_profile_ref !== null) {
    field(employee.launch_profile_ref, "启动配置", undefined, true);
    ensure(
      !checkProfile ||
        ports.launch_profiles?.includes(employee.launch_profile_ref),
      "validation_failed",
      `启动配置 ${employee.launch_profile_ref} 不存在于 launch.yaml`,
    );
  }
  ensure(
    employee.status !== "active" ||
      !others.some(
        (other) =>
          other.id !== employee.id &&
          other.status === "active" &&
          employeeNameKey(other.name) === employeeNameKey(employee.name),
      ),
    "validation_failed",
    `在职员工已使用名字：${employee.name}`,
  );
}

function effect(
  employee: Employee,
  type: string,
  actor: EmployeeActor,
  ports: EmployeeCommandPorts,
  audit: Record<string, string> = {},
): EmployeeEffect {
  return {
    data: employee,
    employees: [employee],
    events: [
      {
        id: ports.ids.nextEventId(),
        seq: ports.ids.nextEventSequence(),
        type,
        actor: globalEventActor(actor),
        payload: { employee: { ...employee }, ...audit },
        created_at: employee.updated_at,
      },
    ],
  };
}

function find(employees: readonly Employee[], id: EmployeeId): Employee {
  ensure(
    parseId("employee", id).ok,
    "validation_failed",
    "员工编号必须为 E-n（正整数）",
  );
  const employee = employees.find((value) => value.id === id);
  ensure(employee, "not_found", `员工 ${id} 不存在`);
  return employee;
}

export function createEmployee(
  employees: readonly Employee[],
  actor: EmployeeActor,
  input: CreateEmployeeInput,
  ports: EmployeeCommandPorts,
): Result<EmployeeEffect> {
  return attempt(() => {
    human(actor);
    const now = ports.clock.now();
    // Validate before allocating: a rejected command must not consume an ID.
    const employee: Omit<Employee, "id"> = {
      name: input.name,
      projects: input.projects === undefined ? [] : input.projects,
      ...(input.staffing ? { staffing: input.staffing } : {}),
      title: input.title,
      role_id: input.role_id,
      bio: input.bio ?? "",
      avatar: input.avatar ?? null,
      launch_profile_ref: input.launch_profile_ref ?? null,
      status: "active",
      created_at: now,
      updated_at: now,
    };
    validate(employee, employees, ports, true);
    return effect(
      {
        ...employee,
        id: ports.ids.nextEmployeeId(),
        name: employeeDisplayName(employee.name),
        title: employee.title.trim(),
        bio: employee.bio.trim(),
      },
      "employee_created",
      actor,
      ports,
    );
  });
}

export function updateEmployee(
  employees: readonly Employee[],
  actor: EmployeeActor,
  id: EmployeeId,
  input: UpdateEmployeeInput,
  ports: EmployeeCommandPorts,
): Result<EmployeeEffect> {
  return attempt(() => {
    human(actor);
    const previous = find(employees, id);
    const keys = Object.keys(input);
    ensure(keys.length > 0, "validation_failed", "至少指定一个员工修改字段");
    ensure(
      keys.every((key) =>
        [
          "name",
          "title",
          "role_id",
          "bio",
          "avatar",
          "launch_profile_ref",
          "projects",
          "staffing",
        ].includes(key),
      ),
      "validation_failed",
      "不支持修改员工编号、状态或审计字段",
    );
    const merged = { ...previous, ...input, updated_at: ports.clock.now() };
    // C-1047: clearing the mark (null) stores no field, like never marked.
    const { staffing, ...rest } = merged;
    const employee: Employee = staffing ? { ...rest, staffing } : rest;
    validate(
      employee,
      employees,
      ports,
      Object.hasOwn(input, "launch_profile_ref"),
    );
    const transfer = employee.role_id !== previous.role_id;
    if (transfer) {
      const facts = ports.roleTransferFacts?.(id, employee.role_id);
      ensure(
        facts?.role_enabled,
        "validation_failed",
        "目标角色须在至少一个项目中登记且启用",
      );
      ensure(
        !facts.has_unreleased_assignment && !facts.has_unfinished_run,
        "invariant_violation",
        "员工仍有未释放的指派或未结束的运行，请先完成运行并释放指派后再转岗",
      );
    }
    return effect(
      {
        ...employee,
        name: employeeDisplayName(employee.name),
        title: employee.title.trim(),
        bio: employee.bio.trim(),
      },
      transfer ? "employee_role_changed" : "employee_updated",
      actor,
      ports,
      transfer
        ? {
            from_role_id: previous.role_id,
            to_role_id: employee.role_id,
            ...("member_id" in actor && actor.member_id
              ? { changed_by_member_id: actor.member_id }
              : {}),
          }
        : {},
    );
  });
}

function changeStatus(
  employees: readonly Employee[],
  actor: EmployeeActor,
  id: EmployeeId,
  action: "activate" | "deactivate",
  ports: EmployeeCommandPorts,
): Result<EmployeeEffect> {
  return attempt(() => {
    human(actor);
    const previous = find(employees, id);
    if (previous.status === (action === "activate" ? "active" : "inactive")) {
      return { data: previous, employees: [], events: [] };
    }
    const employee = {
      ...previous,
      status: unwrap(transition("employee", previous.status, action)),
      updated_at: ports.clock.now(),
    };
    validate(employee, employees, ports, false);
    return effect(
      employee,
      action === "activate" ? "employee_activated" : "employee_deactivated",
      actor,
      ports,
    );
  });
}

export function activateEmployee(
  employees: readonly Employee[],
  actor: EmployeeActor,
  id: EmployeeId,
  ports: EmployeeCommandPorts,
): Result<EmployeeEffect> {
  return changeStatus(employees, actor, id, "activate", ports);
}
export function deactivateEmployee(
  employees: readonly Employee[],
  actor: EmployeeActor,
  id: EmployeeId,
  ports: EmployeeCommandPorts,
): Result<EmployeeEffect> {
  return changeStatus(employees, actor, id, "deactivate", ports);
}
