/**
 * C-1010: the first page (the cards board) must not statically pull in what
 * only other pages or dialogs use. Walks the static imports from `main.tsx`;
 * `import()` and type-only imports do not count.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { expect, test } from "vitest";

const src = dirname(fileURLToPath(import.meta.url));

function staticImports(file: string): string[] {
  const source = ts.createSourceFile(
    file,
    readFileSync(file, "utf8"),
    ts.ScriptTarget.Latest,
    false,
    file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const specifiers: string[] = [];
  for (const node of source.statements) {
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause;
      if (clause?.isTypeOnly) continue;
      const named = clause?.namedBindings;
      if (
        clause &&
        !clause.name &&
        named &&
        ts.isNamedImports(named) &&
        named.elements.length > 0 &&
        named.elements.every((element) => element.isTypeOnly)
      )
        continue;
      specifiers.push((node.moduleSpecifier as ts.StringLiteral).text);
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      !node.isTypeOnly
    )
      specifiers.push((node.moduleSpecifier as ts.StringLiteral).text);
  }
  return specifiers;
}

function resolveLocal(from: string, specifier: string): string | undefined {
  const base = specifier.startsWith("@/")
    ? resolve(src, specifier.slice(2))
    : specifier.startsWith(".")
      ? resolve(dirname(from), specifier)
      : undefined;
  if (!base) return undefined;
  const stem = base.replace(/\.js$/, "");
  return [`${stem}.tsx`, `${stem}.ts`, base].find(
    (candidate) => existsSync(candidate) && !candidate.endsWith(".js"),
  );
}

function entryGraph() {
  const seen = new Map<string, string | undefined>();
  const packages = new Set<string>();
  const queue = [resolve(src, "main.tsx")];
  seen.set(queue[0] as string, undefined);
  while (queue.length) {
    const file = queue.shift() as string;
    if (!/\.tsx?$/.test(file)) continue;
    for (const specifier of staticImports(file)) {
      const local = resolveLocal(file, specifier);
      if (!local) {
        if (!specifier.startsWith(".") && !specifier.startsWith("@/"))
          packages.add(specifier);
        continue;
      }
      if (seen.has(local)) continue;
      seen.set(local, file);
      queue.push(local);
    }
  }
  const chain = (file: string) => {
    const path: string[] = [];
    for (let at: string | undefined = file; at; at = seen.get(at))
      path.unshift(relative(src, at));
    return path.join(" → ");
  };
  return { files: [...seen.keys()], packages, chain };
}

test("C-1010 the entry keeps markdown, detail, settings and the create form out", () => {
  const { files, packages, chain } = entryGraph();
  expect(packages.has("markdown-it")).toBe(false);
  for (const lazy of [
    "markdown.ts",
    "components/layout/CardDetailLayout.tsx",
    "components/layout/SettingsLayout.tsx",
    "components/CommentBox.tsx",
    "components/CreateCardDialog.tsx",
  ]) {
    const hit = files.find((file) => relative(src, file) === lazy);
    expect(hit && chain(hit), lazy).toBeUndefined();
  }
  // The drawer frame itself stays, so its first frame has the final width.
  expect(
    files.some(
      (file) =>
        relative(src, file) === "components/layout/CardDetailDrawerLayout.tsx",
    ),
  ).toBe(true);
});
