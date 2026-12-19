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
  staffing?: Employee["staffing"],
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
    ...(staffing === undefined ? {} : { staffing }),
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
    primary: "cardigan",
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
    expect(p.reasons.pm_ops).toBe("在主项目 cardigan 当PM Ops");
    // Outside the primary project: most projects first, ties by number.
    const tie = plan(
      host({
        holdings: [
          { employee_id: "E-6", project_id: "sensen", seat: "pm_office" },
          { employee_id: "E-4", project_id: "sensen", seat: "pm_office" },
        ],
      }),
    );
    expect(tie.seats.pm_office).toBe("E-4");
    expect(tie.reasons.pm_office).toBe("已在 1 个项目当PM Office");
    // PM Ops avoids the Office's employee while someone else is there.
    expect(tie.seats.pm_ops).toBe("E-6");
    expect(tie.reasons.pm_ops).toBe("PM Office 之外唯一的 pm 员工");
    // C-1047: holding the seat in the primary project beats more projects.
    const primary = plan(
      host({
        holdings: [
          { employee_id: "E-6", project_id: "cardigan", seat: "pm_office" },
          { employee_id: "E-4", project_id: "sensen", seat: "pm_office" },
          { employee_id: "E-4", project_id: "other", seat: "pm_office" },
        ],
      }),
    );
    expect(primary.seats.pm_office).toBe("E-6");
    expect(primary.reasons.pm_office).toBe("在主项目 cardigan 当PM Office");
  });

  test("several PMs and nobody holds the seat anywhere: the one without another seat, then by number (C-1048)", () => {
    // Nobody holds anything: by number, Ops goes to the other PM.
    const none = plan(host({ holdings: [] }));
    expect(none.seats).toEqual({
      pm_office: "E-4",
      pm_ops: "E-6",
      host_ops: "E-7",
    });
    expect(none.reasons.pm_office).toBe(
      "候选 E-4 张良、E-6 萧何 都没在其它项目当PM Office，都没有其它常驻身份，按员工编号选 E-4 张良",
    );
    expect(none.reasons.pm_ops).toBe("PM Office 之外唯一的 pm 员工");
    // E-4 holds another seat elsewhere: E-6 wins despite the higher number.
    const busy = plan(
      host({
        holdings: [
          { employee_id: "E-4", project_id: "sensen", seat: "pm_ops" },
        ],
      }),
    );
    expect(busy.seats.pm_office).toBe("E-6");
    expect(busy.reasons.pm_office).toBe(
      "候选 E-4 张良、E-6 萧何 都没在其它项目当PM Office，选没有其它常驻身份的 E-6 萧何",
    );
    expect(busy.seats.pm_ops).toBe("E-4");
    // Everyone holds another seat: by number.
    const all = plan(
      host({
        holdings: [
          { employee_id: "E-6", project_id: "cardigan", seat: "pm_ops" },
          { employee_id: "E-4", project_id: "sensen", seat: "host_ops" },
        ],
      }),
    );
    expect(all.seats.pm_office).toBe("E-4");
    expect(all.reasons.pm_office).toBe(
      "候选 E-4 张良、E-6 萧何 都没在其它项目当PM Office，都有其它常驻身份，按员工编号选 E-4 张良",
    );
    // Several free ones: the lowest number among them.
    const three = plan(
      host({
        employees: [
          ...host().employees,
          employee(5, "陈平", "pm", ["cardigan"]),
        ],
        holdings: [
          { employee_id: "E-4", project_id: "cardigan", seat: "pm_ops" },
        ],
      }),
    );
    expect(three.seats.pm_office).toBe("E-5");
    expect(three.reasons.pm_office).toBe(
      "候选 E-4 张良、E-5 陈平、E-6 萧何 都没在其它项目当PM Office，没有其它常驻身份的 E-5 陈平、E-6 萧何 中按员工编号选 E-5 陈平",
    );
    // Seats in the new project itself are not "elsewhere".
    const own = plan(
      host({
        holdings: [{ employee_id: "E-4", project_id: "fresh", seat: "pm_ops" }],
      }),
    );
    expect(own.seats.pm_office).toBe("E-4");
  });

  test("external employees are never candidates, whatever they hold (C-1048)", () => {
    const p = plan(
      host({
        external: new Set(["E-4"]),
        holdings: [
          { employee_id: "E-4", project_id: "cardigan", seat: "pm_office" },
        ],
      }),
    );
    expect(p.seats.pm_office).toBe("E-6");
    expect(p.seats.pm_ops).toBe("E-6");
    expect(p.reasons.pm_office).toBe("本项目唯一的 pm 员工");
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
    const none = planProjectNewStaff(host(), { employees: ["E-1", "E-7"] });
    expect(none.ok).toBe(false);
    if (none.ok) return;
    // C-1043: the roster and the decided seats still come back for the page.
    expect(none.partial?.add).toEqual(["E-1", "E-7"]);
    expect(none.partial?.seats).toEqual({
      pm_office: undefined,
      pm_ops: undefined,
      host_ops: "E-7",
    });
    expect(none.problems[0]).toContain(
      "PM Office没有候选：在职的 pm 员工 E-4 张良（cardigan、sensen）、E-6 萧何（cardigan、sensen）、E-30 萧何·森（sensen） 都不在新项目的员工里",
    );
  });

  test("a host whose staff all serve its one project: they are the general staff", () => {
    const p = plan({
      project: "fresh",
      roles: ROLES,
      primary: "alpha",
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

  test("serving several projects without the primary one stays dedicated", () => {
    const facts = host();
    const smoke = {
      ...facts,
      projects: new Set(["cardigan", "sensen", "smoke"]),
      employees: facts.employees.map((e) =>
        e.id === "E-31"
          ? ({ ...e, projects: ["sensen", "smoke"] } as Employee)
          : e,
      ),
    };
    expect(plan(smoke).dedicated).toContain("E-31");
    expect(plan(smoke).add).not.toContain("E-31");
  });

  test("--employees parsing", () => {
    expect(parseEmployeeList(" E-1,E-2，E-1,, ")).toEqual(["E-1", "E-2"]);
  });
});

describe("explicit general / dedicated mark (C-1047)", () => {
  const mark = (
    facts: ProjectNewStaffFacts,
    marks: Record<string, Employee["staffing"]>,
  ): ProjectNewStaffFacts => ({
    ...facts,
    employees: facts.employees.map((e) =>
      Object.hasOwn(marks, e.id)
        ? ({ ...e, staffing: marks[e.id] } as Employee)
        : e,
    ),
  });

  test("the mark beats the inferred rule both ways", () => {
    const p = plan(mark(host(), { "E-31": "general", "E-8": "dedicated" }));
    expect(p.add).toEqual(["E-1", "E-4", "E-6", "E-7", "E-31"]);
    expect(p.dedicated).toEqual(["E-8", "E-30", "E-32"]);
    // null is the same as no mark.
    expect(plan(mark(host(), { "E-8": null })).add).toContain("E-8");
  });

  test("seat candidates come from the general staff; a dedicated PM never holds a seat by default", () => {
    const p = plan(mark(host(), { "E-4": "dedicated" }));
    expect(p.add).not.toContain("E-4");
    expect(p.seats.pm_office).toBe("E-6");
    // A sensen PM marked general joins and can hold a seat, after the
    // primary project's holder.
    const both = plan(mark(host(), { "E-30": "general" }));
    expect(both.add).toContain("E-30");
    expect(both.seats.pm_office).toBe("E-4");
    const only = plan(
      mark(host(), {
        "E-30": "general",
        "E-4": "dedicated",
        "E-6": "dedicated",
      }),
    );
    expect(only.seats).toMatchObject({ pm_office: "E-30", pm_ops: "E-30" });
    expect(only.reasons.pm_office).toBe("已在 1 个项目当PM Office");
  });

  test("--employees still overrides the marks", () => {
    const p = plan(mark(host(), { "E-1": "dedicated" }), {
      employees: ["E-1", "E-4", "E-6", "E-7"],
    });
    expect(p.add).toEqual(["E-1", "E-4", "E-6", "E-7"]);
  });
});

/**
 * The host as read on 12-19 (C-1047 / C-1048 sources): 31 active employees,
 * each serving exactly one project — cardigan (created first) has E-1..E-14,
 * sensen-godot its “·森” staff E-15..E-31. Standing seats as in production:
 * cardigan's Office is the external E-5 (so not a holding), E-6 its Ops, E-7
 * its host ops; sensen-godot E-15, E-24, E-25. `project new` with no options
 * must still plan.
 */
function localHost(): ProjectNewStaffFacts {
  const cardigan: [string, string][] = [
    ["赵云", "coder"],
    ["关羽", "coder"],
    ["张飞", "coder"],
    ["诸葛亮", "pm"],
    ["张良", "pm"],
    ["王熙凤", "pm"],
    ["韩信", "host_ops"],
    ["魏征", "reviewer"],
    ["包拯", "reviewer"],
    ["狄仁杰", "independent_reviewer"],
    ["李白", "test_reviewer"],
    ["杜甫", "acceptance"],
    ["鲁班", "designer"],
    ["顾恺之", "design_director"],
  ];
  const sensen: [string, string][] = [
    ["萧何·森", "pm"],
    ["王希孟·森", "coder"],
    ["墨子·森", "coder"],
    ["公输·森", "coder"],
    ["吴道子·森", "designer"],
    ["张择端·森", "designer"],
    ["李冰·森", "reviewer"],
    ["扁鹊·森", "reviewer"],
    ["华佗·森", "independent_reviewer"],
    ["庄周·森", "pm"],
    ["后裔·森", "host_ops"],
    ["孙武·森", "test_reviewer"],
    ["荀子·森", "acceptance"],
    ["韩非·森", "design_director"],
    ["蔡伦·森", "frontend_engineer"],
    ["毕昇·森", "coder"],
    ["祖冲之·森", "coder"],
  ];
  return {
    project: "fresh",
    // The built-in general template's ten roles.
    roles: new Set([
      "pm",
      "host_ops",
      "coder",
      "reviewer",
      "independent_reviewer",
      "test_reviewer",
      "acceptance",
      "designer",
      "design_director",
      "frontend_engineer",
    ]),
    projects: new Set(["cardigan", "sensen-godot"]),
    primary: "cardigan",
    employees: [
      ...cardigan.map(([name, role], i) =>
        employee(i + 1, name, role, ["cardigan"]),
      ),
      ...sensen.map(([name, role], i) =>
        employee(i + 15, name, role, ["sensen-godot"]),
      ),
    ],
    // readProjectNewStaffFacts: E-5's external Office makes E-5 external
    // and is left out of the holdings.
    external: new Set(["E-5"]),
    holdings: [
      { employee_id: "E-6", project_id: "cardigan", seat: "pm_ops" },
      { employee_id: "E-7", project_id: "cardigan", seat: "host_ops" },
      { employee_id: "E-15", project_id: "sensen-godot", seat: "pm_office" },
      { employee_id: "E-24", project_id: "sensen-godot", seat: "pm_ops" },
      { employee_id: "E-25", project_id: "sensen-godot", seat: "host_ops" },
    ],
  };
}

describe("this host's staff and standing seats (C-1047, C-1048)", () => {
  test("no options: cardigan's staff join, the “·森” staff stay out, all three seats are chosen", () => {
    const facts = localHost();
    expect(facts.employees).toHaveLength(31);
    const names = new Map(facts.employees.map((e) => [e.id, e.name]));
    expect([15, 24, 25].map((n) => facts.employees[n - 1]?.role_id)).toEqual([
      "pm",
      "pm",
      "host_ops",
    ]);
    const p = plan(facts);
    expect(p.add).toEqual(Array.from({ length: 14 }, (_, i) => `E-${i + 1}`));
    expect(p.add.filter((id) => names.get(id)?.includes("·森"))).toEqual([]);
    expect(p.dedicated).toEqual(
      Array.from({ length: 17 }, (_, i) => `E-${i + 15}`),
    );
    expect(p.seats).toEqual({
      pm_office: "E-4",
      pm_ops: "E-6",
      host_ops: "E-7",
    });
    expect(p.reasons).toEqual({
      pm_office:
        "候选 E-4 诸葛亮、E-6 王熙凤 都没在其它项目当PM Office，选没有其它常驻身份的 E-4 诸葛亮",
      pm_ops: "在主项目 cardigan 当PM Ops",
      host_ops: "在主项目 cardigan 当主机运维",
    });
  });

  test("without any holdings the seats still resolve among the general staff, by number", () => {
    const p = plan({ ...localHost(), holdings: [] });
    expect(p.seats).toEqual({
      pm_office: "E-4",
      pm_ops: "E-6",
      host_ops: "E-7",
    });
    expect(Object.values(p.reasons).join("\n")).not.toContain("·森");
  });
});
