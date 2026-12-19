import type { Employee } from "@cardigan/domain";
import { describe, expect, test } from "vitest";
import {
  type ProjectNewStaffFacts,
  parseEmployeeList,
  planProjectNewStaff,
} from "./project-new-staff.js";

const at = "2026-12-19T00:00:00.000Z";
function employee(
  n: number,
  name: string,
  role: string,
  projects: readonly string[],
  status: Employee["status"] = "active",
): Employee {
  return {
    id: `E-${n}`,
    name,
    title: role,
    bio: "",
    avatar: null,
    role_id: role,
    projects,
    launch_profile_ref: null,
    status,
    created_at: at,
    updated_at: at,
  } as unknown as Employee;
}

const ROLES = new Set(["pm", "host_ops", "coder", "reviewer"]);

/** Like the real host: general staff on cardigan and sensen, sensen's own “·森” staff. */
function host(extra: Partial<ProjectNewStaffFacts> = {}): ProjectNewStaffFacts {
  return {
    project: "fresh",
    roles: ROLES,
    employees: [
      employee(1, "赵云", "coder", ["cardigan", "sensen"]),
      employee(4, "张良", "pm", ["cardigan", "sensen"]),
      employee(6, "萧何", "pm", ["cardigan", "sensen"]),
      employee(7, "韩信", "host_ops", ["cardigan", "sensen"]),
      employee(8, "魏征", "reviewer", ["cardigan", "sensen"]),
      employee(9, "离职的", "coder", ["cardigan", "sensen"], "inactive"),
      employee(10, "全员", "coder", []),
      employee(11, "画师", "designer", ["cardigan", "sensen"]),
      employee(30, "萧何·森", "pm", ["sensen"]),
      employee(31, "王希孟·森", "coder", ["sensen"]),
      employee(32, "后裔·森", "host_ops", ["sensen"]),
    ],
    external: new Set(),
    holdings: [
      { employee_id: "E-4", project_id: "cardigan", seat: "pm_office" },
      { employee_id: "E-6", project_id: "cardigan", seat: "pm_ops" },
      { employee_id: "E-7", project_id: "cardigan", seat: "host_ops" },
      { employee_id: "E-30", project_id: "sensen", seat: "pm_office" },
      { employee_id: "E-6", project_id: "sensen", seat: "pm_ops" },
      { employee_id: "E-32", project_id: "sensen", seat: "host_ops" },
    ],
    ...extra,
  };
}

function plan(facts: ProjectNewStaffFacts, choice = {}) {
  const result = planProjectNewStaff(facts, choice);
  if (!result.ok) throw new Error(result.problems.join("\n"));
  return result.plan;
}

describe("project new staffing (C-1045)", () => {
  test("default roster: general staff of the project's roles; one-project staff, inactive and other roles stay out", () => {
    const p = plan(host());
    expect(p.add).toEqual(["E-1", "E-4", "E-6", "E-7", "E-8"]);
    expect(p.dedicated).toEqual(["E-30", "E-31", "E-32"]);
  });

  test("default seats: the employee holding the same seat elsewhere, most projects first; ties by employee number", () => {
    const p = plan(host());
    expect(p.seats).toEqual({
      pm_office: "E-4",
      pm_ops: "E-6",
      host_ops: "E-7",
    });
    expect(p.reasons.pm_ops).toBe("已在 2 个项目当PM Ops");
    // A dedicated holder never wins: it does not join by default.
    const tie = plan(
      host({
        holdings: [
          { employee_id: "E-6", project_id: "cardigan", seat: "pm_office" },
          { employee_id: "E-4", project_id: "sensen", seat: "pm_office" },
        ],
      }),
    );
    expect(tie.seats.pm_office).toBe("E-4");
    // PM Ops avoids the Office's employee while someone else is there.
    expect(tie.seats.pm_ops).toBe("E-6");
    expect(tie.reasons.pm_ops).toBe("PM Office 之外唯一的 pm 员工");
  });

  test("several PMs and nobody holds the seat anywhere: no guess, the candidates are listed", () => {
    const result = planProjectNewStaff(host({ holdings: [] }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems.join("\n")).toContain(
      "PM Office选不出来：候选 E-4 张良、E-6 萧何 都没在其它项目当PM Office；用 --pm-office <E-n> 指定",
    );
    // C-1043: the roster and the decided seats still come back for the page.
    expect(result.partial?.add).toEqual(["E-1", "E-4", "E-6", "E-7", "E-8"]);
    expect(result.partial?.seats).toEqual({
      pm_office: undefined,
      pm_ops: undefined,
      host_ops: "E-7",
    });
  });

  test("explicit seats are used and join the project; wrong ones say why", () => {
    const p = plan(host(), { pm_office: "E-30", host_ops: "韩信" });
    expect(p.seats.pm_office).toBe("E-30");
    expect(p.seats.host_ops).toBe("E-7");
    expect(p.reasons.pm_office).toBe("--pm-office 指定");
    expect(p.add).toContain("E-30");
    expect(p.seats.pm_ops).toBe("E-6");

    const wrong = planProjectNewStaff(host({ external: new Set(["E-6"]) }), {
      pm_office: "E-99",
      pm_ops: "E-6",
      host_ops: "E-4",
    });
    expect(wrong.ok).toBe(false);
    if (wrong.ok) return;
    expect(wrong.problems).toEqual([
      "--pm-office E-99：没有这个员工",
      "--pm-ops E-6：E-6 萧何 是外接员工，不能当内部常驻身份",
      "--host-ops E-4：E-4 张良 的角色是 pm，主机运维要 host_ops 角色的员工",
    ]);
    const inactive = planProjectNewStaff(host(), { pm_office: "E-9" });
    expect(inactive.ok || inactive.problems).toEqual([
      "--pm-office E-9：E-9 离职的 不是在职员工",
    ]);
  });

  test("--employees replaces the default roster; seats come from it", () => {
    const p = plan(host(), { employees: ["E-30", "E-31", "E-32"] });
    expect(p.add).toEqual(["E-30", "E-31", "E-32"]);
    expect(p.dedicated).toEqual([]);
    expect(p.seats).toEqual({
      pm_office: "E-30",
      pm_ops: "E-30",
      host_ops: "E-32",
    });
    const bad = planProjectNewStaff(host(), {
      employees: ["E-11", "E-77", "E-9"],
    });
    expect(bad.ok || bad.problems).toEqual([
      "--employees：E-11 画师 的角色 designer 不在本项目",
      "--employees：没有员工 E-77",
      "--employees：E-9 离职的 不是在职员工",
    ]);
    // A roster without any PM lists where the PMs are.
    const none = planProjectNewStaff(host(), { employees: ["E-1"] });
    expect(none.ok).toBe(false);
    if (none.ok) return;
    expect(none.problems[0]).toContain(
      "PM Office没有候选：在职的 pm 员工 E-4 张良（cardigan、sensen）、E-6 萧何（cardigan、sensen）、E-30 萧何·森（sensen） 都不在新项目的员工里",
    );
  });

  test("a host whose staff all serve its one project: they are the general staff", () => {
    const p = plan({
      project: "fresh",
      roles: ROLES,
      employees: [
        employee(1, "a", "coder", ["alpha"]),
        employee(2, "b", "pm", ["alpha"]),
        employee(3, "c", "host_ops", ["alpha"]),
      ],
      external: new Set(),
      holdings: [],
    });
    expect(p.add).toEqual(["E-1", "E-2", "E-3"]);
    expect(p.seats).toEqual({
      pm_office: "E-2",
      pm_ops: "E-2",
      host_ops: "E-3",
    });
  });

  test("no PM employee at all leaves the seat to the legacy unnamed PM", () => {
    const p = plan({
      project: "fresh",
      roles: ROLES,
      employees: [],
      external: new Set(),
      holdings: [],
    });
    expect(p.seats).toEqual({
      pm_office: undefined,
      pm_ops: undefined,
      host_ops: undefined,
    });
  });

  test("memberships of projects no longer on the host do not make staff general", () => {
    const facts = host();
    const smoke = {
      ...facts,
      projects: new Set(["cardigan", "sensen"]),
      employees: facts.employees.map((e) =>
        e.id === "E-31"
          ? ({ ...e, projects: ["sensen", "smoke-gone"] } as Employee)
          : e,
      ),
    };
    expect(plan(smoke).dedicated).toContain("E-31");
    expect(plan({ ...smoke, projects: undefined }).add).toContain("E-31");
  });

  test("--employees parsing", () => {
    expect(parseEmployeeList(" E-1,E-2，E-1,, ")).toEqual(["E-1", "E-2"]);
  });
});
