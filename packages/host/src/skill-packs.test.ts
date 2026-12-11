import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { notices } from "@cardigan/domain";
import { Store } from "@cardigan/store";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  assignment as assignmentFixture,
  fixture,
} from "../../domain/src/commands/test-fixtures.js";
import {
  checkSkillPack,
  launchSkillPacks,
  loadSkillPacks,
  parseSkillPackCheck,
  parseSkillPacks,
  recordSkillPackProblems,
  SKILL_PACK_REJECTED,
  SKILL_PACKS_FILE,
  type SkillPackRegistration,
  skillPackPluginDir,
  skillPackRoot,
} from "./skill-packs.js";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "cg-skill-packs-"));
});
afterEach(async () => {
  await chmod(dir, 0o700).catch(() => {});
  await rm(dir, { recursive: true, force: true });
});

const SHA = "03c0d295b3e7ed5e0b5d51a37b34d178cd4d3a31";
const registration = (
  overrides: Partial<SkillPackRegistration> = {},
): SkillPackRegistration => ({
  name: "sound-effects",
  capability: "audio.sfx",
  source: "https://github.com/owoevan-dev/sfx-skill",
  path: "skills/sound-effects",
  version: SHA,
  sha256: "0".repeat(64),
  ...overrides,
});

/** Independent oracle: the `sha256sum` listing of the skill tree, hashed. */
async function digestOf(base: string): Promise<string> {
  const files: Buffer[] = [];
  const walk = async (relative: string) => {
    for (const entry of await readdir(join(base, relative), {
      withFileTypes: true,
    })) {
      const rel = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(rel);
      else files.push(Buffer.from(rel));
    }
  };
  await walk("");
  files.sort(Buffer.compare);
  const lines = await Promise.all(
    files.map(async (rel) => {
      const hex = createHash("sha256")
        .update(await readFile(join(base, rel.toString())))
        .digest("hex");
      return `${hex}  ${rel.toString()}\n`;
    }),
  );
  return createHash("sha256").update(lines.join("")).digest("hex");
}

/** `<root>/<version>/<name>/skills/<name>/` with SKILL.md and a script. */
async function install(root: string, pack = registration()) {
  const base = join(skillPackPluginDir(root, pack), "skills", pack.name);
  await mkdir(join(base, "scripts", "lib"), { recursive: true });
  await writeFile(
    join(base, "SKILL.md"),
    "---\nname: sound-effects\ndescription: Design game sound effects.\n---\nRun scripts/sfx.py.\n",
  );
  await writeFile(join(base, "scripts", "sfx.py"), "print('sfx')\n");
  await writeFile(join(base, "scripts", "lib", "Zeta.py"), "z = 1\n");
  await writeFile(join(base, "scripts", "lib", "alpha.py"), "a = 1\n");
  await writeFile(join(base, "icon.png"), Buffer.from([0x89, 0x50, 0, 255]));
  return base;
}

const local = () => ({ mode: "local" as const, dataDir: dir });

test("registrations parse strictly and never echo rejected input", () => {
  expect(parseSkillPacks("")).toEqual([]);
  expect(parseSkillPacks("skill_packs: []\n")).toEqual([]);
  const pack = registration({ sha256: "a".repeat(64) });
  expect(
    parseSkillPacks(
      `skill_packs:\n  - name: ${pack.name}\n    capability: ${pack.capability}\n    source: ${pack.source}\n    path: ${pack.path}\n    version: ${pack.version}\n    sha256: ${pack.sha256}\n`,
    ),
  ).toEqual([pack]);
  const { path: _, ...withoutPath } = pack;
  expect(
    parseSkillPacks(
      `skill_packs:\n  - {name: x, capability: a.b, source: "https://e.example/x", version: v0.4.0, sha256: "${"b".repeat(64)}"}\n`,
    ),
  ).toEqual([
    {
      ...withoutPath,
      name: "x",
      capability: "a.b",
      source: "https://e.example/x",
      version: "v0.4.0",
      sha256: "b".repeat(64),
    },
  ]);
  const entry = (patch: string) =>
    `skill_packs:\n  - {name: x, capability: a.b, source: "https://e.example/x", version: v1, sha256: "${"b".repeat(64)}", ${patch}}\n`;
  for (const source of [
    "other: 1\n",
    "skill_packs: {}\n",
    entry("token: secret-value"),
    entry('name: "../x"'),
    entry('name: "X"'),
    entry('capability: "bad cap"'),
    entry('source: "http://e.example/secret-value"'),
    entry('path: "../secret-value"'),
    entry('path: "/abs"'),
    entry('version: "../v"'),
    entry('version: "a/b"'),
    entry('sha256: "ABC"'),
    `skill_packs:\n  - {name: x, capability: a.b, source: "https://e.example/x", version: v1, sha256: "${"b".repeat(64)}"}\n  - {name: x, capability: c.d, source: "https://e.example/y", version: v2, sha256: "${"c".repeat(64)}"}\n`,
    "skill_packs: [\n",
  ]) {
    expect(() => parseSkillPacks(source)).toThrow(SKILL_PACKS_FILE);
    expect(() => parseSkillPacks(source)).not.toThrow("secret-value");
  }
});

test("the host file is optional, read only from the host config directory and only when safe", async () => {
  expect(await loadSkillPacks(dir)).toEqual([]);
  const file = join(dir, SKILL_PACKS_FILE);
  await writeFile(file, "skill_packs: []\n", { mode: 0o600 });
  expect(await loadSkillPacks(dir)).toEqual([]);
  await chmod(file, 0o666);
  await expect(loadSkillPacks(dir)).rejects.toThrow("无法安全读取");
  await rm(file);
  await writeFile(join(dir, "elsewhere.yaml"), "skill_packs: []\n");
  await symlink(join(dir, "elsewhere.yaml"), file);
  await expect(loadSkillPacks(dir)).rejects.toThrow("无法安全读取");
});

test("the on-machine check hashes the skill tree exactly like the sha256sum listing", async () => {
  const root = skillPackRoot(local());
  const base = await install(root);
  const result = await checkSkillPack(local(), root, registration());
  expect(result).toEqual({ status: "ok", sha256: await digestOf(base) });
  // The documented operator command gives the same digest (GNU coreutils).
  let shell: string | undefined;
  try {
    shell = execFileSync(
      "sh",
      [
        "-c",
        "find . -type f -printf '%P\\n' | LC_ALL=C sort | xargs -d '\\n' sha256sum | sha256sum",
      ],
      { cwd: base, encoding: "utf8" },
    ).split(" ")[0];
  } catch {
    shell = undefined;
  }
  if (shell !== undefined)
    expect(result).toEqual({ status: "ok", sha256: shell });
  // Any change in content changes the digest.
  await writeFile(join(base, "scripts", "sfx.py"), "print('changed')\n");
  const changed = await checkSkillPack(local(), root, registration());
  expect(changed).toEqual({ status: "ok", sha256: await digestOf(base) });
  expect(changed).not.toEqual(result);
});

test("the on-machine check refuses a missing pack, extra plugin parts, links and an Agent-writable copy", async () => {
  const root = skillPackRoot(local());
  const pack = registration();
  expect(await checkSkillPack(local(), root, pack)).toEqual({
    status: "missing",
  });
  const base = await install(root);
  const plugin = skillPackPluginDir(root, pack);
  // A hook beside the skill would ride along with the plugin: refused.
  await mkdir(join(plugin, "hooks"));
  expect(await checkSkillPack(local(), root, pack)).toEqual({
    status: "layout",
  });
  await rm(join(plugin, "hooks"), { recursive: true });
  await mkdir(join(plugin, "skills", "other"));
  expect(await checkSkillPack(local(), root, pack)).toEqual({
    status: "layout",
  });
  await rm(join(plugin, "skills", "other"), { recursive: true });
  await symlink("/etc/hostname", join(base, "linked"));
  expect(await checkSkillPack(local(), root, pack)).toEqual({
    status: "unsafe",
  });
  await rm(join(base, "linked"));
  await rm(join(base, "SKILL.md"));
  expect(await checkSkillPack(local(), root, pack)).toEqual({
    status: "layout",
  });
  await install(root);
  // Isolated accounts: a copy the Run account owns could be swapped.
  const strict = {
    mode: "agent-ssh",
    dataDir: dir,
    agentRoot: dir,
  } as unknown as Parameters<typeof checkSkillPack>[0];
  const script = (await import("./skill-packs.js")).SKILL_PACK_CHECK_SCRIPT;
  const output = execFileSync(
    "python3",
    ["-I", "-B", "-c", script, root, pack.version, pack.name, "1"],
    { encoding: "utf8" },
  );
  expect(parseSkillPackCheck(output)).toEqual({ status: "writable" });
  expect(skillPackRoot(strict)).toBe(join(dir, "libexec", "skill-packs"));
});

test("check output is parsed from one fixed line only", () => {
  expect(parseSkillPackCheck(`skill-pack ok ${"a".repeat(64)}\n`)).toEqual({
    status: "ok",
    sha256: "a".repeat(64),
  });
  expect(parseSkillPackCheck("skill-pack missing\n")).toEqual({
    status: "missing",
  });
  for (const output of [
    "",
    "skill-pack ok abc",
    `noise\nskill-pack ok ${"a".repeat(64)}`,
    "skill-pack other",
  ])
    expect(parseSkillPackCheck(output)).toEqual({ status: "failed" });
});

test("C-968 launch: installs a verified pack, leaves undeclared work items alone, refuses a digest mismatch", async () => {
  const root = skillPackRoot(local());
  const base = await install(root);
  const good = registration({ sha256: await digestOf(base) });
  const config = join(dir, "config");
  await mkdir(config, { mode: 0o700 });
  const write = (packs: readonly SkillPackRegistration[]) =>
    writeFile(
      join(config, SKILL_PACKS_FILE),
      `skill_packs:\n${packs
        .map(
          (p) =>
            `  - {name: ${p.name}, capability: ${p.capability}, source: "${p.source}", version: ${p.version}, sha256: "${p.sha256}"}\n`,
        )
        .join("")}`,
      { mode: 0o600 },
    );
  await write([good]);
  const input = (capabilities?: string[]) => ({
    configDir: config,
    execution: local(),
    machine_id: "local",
    requirements: capabilities ? { capabilities } : undefined,
  });

  // 装: the declared capability (with a version constraint) gets the pack.
  expect(await launchSkillPacks(input(["audio.sfx>=1", "godot"]))).toEqual({
    packs: [
      {
        name: "sound-effects",
        capability: "audio.sfx",
        version: SHA,
        plugin_dir: skillPackPluginDir(root, good),
      },
    ],
    problems: [],
  });

  // 不装: no capability, or another one; the configuration is not even read.
  const load = vi.fn(loadSkillPacks);
  const check = vi.fn(checkSkillPack);
  for (const capabilities of [undefined, [], ["godot"]]) {
    expect(
      await launchSkillPacks({ ...input(capabilities), load, check }),
    ).toEqual({ packs: [], problems: [] });
  }
  expect(load).toHaveBeenCalledTimes(1); // only for ["godot"]
  expect(check).not.toHaveBeenCalled();

  // 摘要不符: registered digest differs from the installed copy.
  await write([good, registration({ name: "other", sha256: "f".repeat(64) })]);
  await install(root, registration({ name: "other" }));
  const mismatch = await launchSkillPacks(input(["audio.sfx"]));
  expect(mismatch.packs.map((p) => p.name)).toEqual(["sound-effects"]);
  expect(mismatch.problems).toEqual([
    {
      name: "other",
      capability: "audio.sfx",
      notice: expect.stringContaining("摘要不符（登记 ffffffffffff，实际 "),
    },
  ]);
  expect(mismatch.problems[0]?.notice).toContain("本次 Run 未装");

  // Tampering after registration is caught on the next launch.
  await writeFile(join(base, "SKILL.md"), "---\nname: sound-effects\n---\nx\n");
  const tampered = await launchSkillPacks(input(["audio.sfx"]));
  expect(tampered.packs).toEqual([]);
  expect(tampered.problems.map((p) => p.name)).toEqual([
    "sound-effects",
    "other",
  ]);

  // A failing check or an invalid configuration installs nothing.
  expect(
    await launchSkillPacks({
      ...input(["audio.sfx"]),
      check: async () => {
        throw new Error("ssh down");
      },
    }),
  ).toMatchObject({
    packs: [],
    problems: [
      { name: "sound-effects", notice: expect.stringContaining("核验未完成") },
      { name: "other", notice: expect.stringContaining("核验未完成") },
    ],
  });
  await writeFile(join(config, SKILL_PACKS_FILE), "skill_packs: 1\n");
  expect(await launchSkillPacks(input(["audio.sfx"]))).toEqual({
    packs: [],
    problems: [{ notice: expect.stringContaining("本次 Run 未装任何技能包") }],
  });
});

test("C-968 a refused pack becomes one Needs You notice per Run", async () => {
  const store = Store.open({ dataDir: dir });
  const project = "skills";
  try {
    store.createProject({ id: project, name: "Skills", code: "SKL" });
    const state = fixture();
    const card = state.cards[0];
    if (!card) throw new Error("fixture missing");
    store.uow.run((tx) =>
      tx.cards.put(project, { ...card, project_id: project }),
    );
    const owner = assignmentFixture(1);
    const record = (run_id: string) =>
      recordSkillPackProblems(store, {
        project,
        card_id: card.id,
        run_id: run_id as never,
        assignment_id: owner.id,
        problems: [{ name: "x", capability: "a.b", notice: "技能包 x 未装。" }],
        now: "2026-12-11T00:00:00.000Z",
      });
    record("R-1");
    record("R-1");
    record("R-2");
    const events = store.uow.read((tx) =>
      tx.events
        .listAfter(project, card.id, 0)
        .filter((e) => e.type === SKILL_PACK_REJECTED),
    );
    expect(events).toHaveLength(2);
    const view = notices({
      ...state,
      project_id: project,
      events,
    } as typeof state);
    expect(view).toMatchObject([
      { card_id: card.id, body: "技能包 x 未装。" },
      { card_id: card.id, body: "技能包 x 未装。" },
    ]);
  } finally {
    store.close();
  }
});
