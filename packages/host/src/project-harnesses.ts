import { employeeInProject, type ProjectId } from "@cardigan/domain";
import {
  getHarnessAdapter,
  HARNESSES,
  type Harness,
  type LaunchConfig,
} from "@cardigan/roles";
import { listRoleVersions, type Store } from "@cardigan/store";

/** C-1061: one harness the project's launch profiles start Runs with. */
export interface ProjectHarnessUse {
  readonly harness: Harness;
  readonly binary: string;
  readonly versionArgs: readonly string[];
  /** Launch profiles using this harness, with the roles that launch through each. */
  readonly profiles: readonly {
    readonly profile: string;
    readonly roles: readonly string[];
  }[];
}

/**
 * Harnesses a work-item Run of `project` may be launched with on `machine`:
 * each enabled non-standing role, through the launch profile of every active
 * employee serving it (the role's own profile when none does). The same
 * profile choice as assignment (employee override, else role) decides the
 * harness. Roles whose required machine tags the machine lacks never run
 * there; profiles absent from launch.yaml are the project doctor's finding.
 */
export function projectHarnessUses(
  store: Store,
  project: ProjectId,
  launch: Pick<LaunchConfig, "profiles"> | undefined,
  machine?: string,
): readonly ProjectHarnessUse[] {
  if (!launch) return [];
  const uses = new Map<Harness, Map<string, Set<string>>>();
  store.uow.read((tx) => {
    const registered = machine ? tx.machines.get(project, machine) : undefined;
    const roles = [
      ...new Map(
        listRoleVersions(tx, project).map((role) => [role.role_id, role]),
      ).values(),
    ].filter(
      (role) =>
        role.status !== "inactive" &&
        role.kind !== "standing" &&
        (!registered ||
          (role.required_machine_tags ?? []).every((tag) =>
            registered.tags.includes(tag),
          )),
    );
    const employees = tx.employees
      .list()
      .filter((e) => e.status === "active" && employeeInProject(e, project));
    for (const role of roles) {
      const staff = employees.filter((e) => e.role_id === role.role_id);
      const refs = staff.length
        ? staff.map((e) => e.launch_profile_ref ?? role.launch_profile_ref)
        : [role.launch_profile_ref];
      for (const ref of refs) {
        const profile = Object.hasOwn(launch.profiles, ref)
          ? launch.profiles[ref]
          : undefined;
        if (!profile) continue;
        const profiles = uses.get(profile.harness) ?? new Map();
        uses.set(profile.harness, profiles);
        const names = profiles.get(ref) ?? new Set<string>();
        profiles.set(ref, names);
        names.add(role.role_id);
      }
    }
  });
  return HARNESSES.filter((h) => uses.has(h)).map((harness) => {
    const { binary, versionArgs } = getHarnessAdapter(harness);
    return {
      harness,
      binary,
      versionArgs,
      profiles: [...(uses.get(harness) ?? [])]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([profile, roles]) => ({ profile, roles: [...roles].sort() })),
    };
  });
}

/** Uses without the verified `harness.<id>` capability dispatch requires. */
export function missingProjectHarnesses(
  uses: readonly ProjectHarnessUse[],
  capabilities: readonly {
    readonly key: string;
    readonly version: string | null;
    readonly available: boolean;
  }[],
): readonly ProjectHarnessUse[] {
  return uses.filter(
    (use) =>
      !capabilities.some(
        (c) => c.key === `harness.${use.harness}` && c.available && c.version,
      ),
  );
}

/** What is missing and how to supply it; identity fields only, never output. */
export function missingHarnessGuidance(
  missing: readonly ProjectHarnessUse[],
  context: {
    readonly user?: string | undefined;
    readonly path?: string | undefined;
    readonly recheck: string;
  },
): string {
  const account = context.user ? `worker 账号 ${context.user}` : "worker 账号";
  const lines = missing.map(
    (use) =>
      `缺 ${use.harness}（命令 ${use.binary}）：${use.profiles
        .map((p) => `启动配置 ${p.profile}（角色 ${p.roles.join("、")}）`)
        .join(
          "、",
        )}要用它，${account} 上 ${[use.binary, ...use.versionArgs].join(" ")} 没有读到版本。`,
  );
  const binaries = missing.map((use) => use.binary).join("、");
  return [
    ...lines,
    `修复：在 worker 上把 ${binaries} 装进该账号 PATH${context.path ? `（${context.path}）` : ""}里的目录；同机已有账号能用时，照它在本账号 ~/.local/bin 放同样的 root 持有链接（已配对机器可重跑 worker add 打印的设备命令）。然后重跑 ${context.recheck}。`,
  ].join("\n");
}
