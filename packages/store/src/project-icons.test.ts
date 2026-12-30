import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROJECT_DEFAULT_ICONS, projectIconViews } from "@cardigan/domain";
import { expect, test } from "vitest";
import { defaultMigrationsDir, listMigrations, migrate } from "./migrate.js";
import { Store } from "./store.js";
import { withTempStore } from "./test-support.js";

test("C-1104: a project stores one emoji icon, refuses anything else and clears back to none", () => {
  withTempStore((store) => {
    store.createProject({ id: "p-a" });
    expect(store.getProject("p-a")?.icon).toBeUndefined();
    expect(store.setProjectIcon("p-a", " 🦊 ")).toMatchObject({
      ok: true,
      value: { id: "p-a", icon: "🦊" },
    });
    expect(store.getProject("p-a")?.icon).toBe("🦊");
    expect(store.setProjectIcon("p-a", "👨‍👩‍👧").ok).toBe(true);
    for (const bad of ["", "ab", "🦊🐳", "circle:red", "1"]) {
      const result = store.setProjectIcon("p-a", bad);
      expect(result.ok, bad).toBe(false);
      expect(result.ok === false && result.error.code).toBe(
        "validation_failed",
      );
    }
    expect(store.getProject("p-a")?.icon).toBe("👨‍👩‍👧");
    expect(store.setProjectIcon("p-a", null)).toMatchObject({ ok: true });
    expect(store.getProject("p-a")?.icon).toBeUndefined();
    expect(store.setProjectIcon("p-missing", "🦊")).toMatchObject({
      ok: false,
      error: { code: "not_found" },
    });
  });
});

test("C-1104: unset projects read distinct defaults in creation order; the default is never stored", () => {
  let tick = 0;
  const clock = {
    now: () => `2026-01-01T00:00:${String(tick).padStart(2, "0")}.000Z`,
  };
  withTempStore(
    (store) => {
      for (const id of ["p1", "p2", "p3", "p4", "p5", "p6", "p7"]) {
        store.createProject({ id });
        tick += 1;
      }
      const views = projectIconViews(store.listProjects());
      expect([...views.values()].map((v) => v.icon)).toEqual(
        PROJECT_DEFAULT_ICONS.slice(0, 7),
      );
      expect(
        store.database
          .prepare("SELECT COUNT(*) AS n FROM projects WHERE icon IS NOT NULL")
          .get(),
      ).toEqual({ n: 0 });
      store.setProjectIcon("p3", "🎮");
      const after = projectIconViews(store.listProjects());
      expect(after.get("p3")).toEqual({ icon: "🎮", icon_is_default: false });
      expect(after.get("p4")).toEqual(views.get("p4"));
      // Archiving keeps the position, so no other default moves.
      store.setProjectArchived("p1", "2026-02-01T00:00:00.000Z");
      expect(projectIconViews(store.listProjects()).get("p2")).toEqual(
        views.get("p2"),
      );
    },
    { clock },
  );
});

test("C-1104: the icon migration adds an empty column to existing projects and a pre-migration database refuses writes", () => {
  const dir = mkdtempSync(join(tmpdir(), "project-icons-migration-"));
  try {
    const migrations = listMigrations(defaultMigrationsDir);
    const icons = migrations.find((m) => m.name === "project_icons");
    if (!icons) throw new Error("Missing migration");
    const file = (version: number, name: string) =>
      join(dir, `${String(version).padStart(4, "0")}_${name}.sql`);
    for (const m of migrations.filter((m) => m.version < icons.version))
      writeFileSync(file(m.version, m.name), m.sql);
    const store = Store.open({
      dbPath: join(dir, "copy.db"),
      migrationsDir: dir,
    });
    try {
      store.createProject({ id: "p-old", code: "OLD" });
      expect(store.getProject("p-old")).toMatchObject({ code: "OLD" });
      expect(store.getProject("p-old")?.icon).toBeUndefined();
      expect(store.setProjectIcon("p-old", "🦊")).toMatchObject({
        ok: false,
        error: { code: "validation_failed" },
      });
      writeFileSync(file(icons.version, icons.name), icons.sql);
      expect(migrate(store.database, dir)).toEqual([
        { version: icons.version, name: icons.name },
      ]);
      expect(migrate(store.database, dir)).toEqual([]);
      expect(
        store.database.prepare("SELECT id, code, icon FROM projects").all(),
      ).toEqual([{ id: "p-old", code: "OLD", icon: null }]);
      expect(store.setProjectIcon("p-old", "🦊").ok).toBe(true);
      expect(store.getProject("p-old")).toMatchObject({
        code: "OLD",
        icon: "🦊",
      });
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
