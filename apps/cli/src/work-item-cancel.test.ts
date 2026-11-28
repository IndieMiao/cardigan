import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProjectId } from "@cardigan/domain";
import { loadCommandState } from "@cardigan/mcp-server";
import { Store } from "@cardigan/store";
import { afterEach, beforeEach, expect, test } from "vitest";
import { CLI_TOOLS } from "./command-access.js";
import { main } from "./index.js";
import type { CliIo } from "./io.js";
import {
  openHumanCardTemplates,
  registerTemplateRoles,
} from "./template-fixtures.js";

const project = "p-work-item-cancel" as ProjectId;
let dataDir: string;
let store: Store;
let output: string[];
let errors: string[];
let io: CliIo;

async function run(args: string[]): Promise<number> {
  output = [];
  errors = [];
  return main(args, io);
}
const snapshot = () => store.uow.read((tx) => loadCommandState(tx, project));

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "cardigan-work-item-cancel-"));
  io = {
    env: { CARDIGAN_DATA_DIR: dataDir },
    cwd: dataDir,
    platform: "linux",
    stdout: (line) => output.push(line),
    stderr: (line) => errors.push(line),
    signals: { on: () => undefined, off: () => undefined },
    spawnInherit: () => {
      throw new Error("work-item commands must not spawn");
    },
    captureCommand: async () => {
      throw new Error("work-item commands must not spawn");
    },
  };
  expect(await run(["project", "create", project, "--code", "TWC"])).toBe(0);
  const setup = Store.open({ dataDir });
  try {
    registerTemplateRoles(setup, project);
    openHumanCardTemplates(setup, project);
  } finally {
    setup.close();
  }
  expect(
    await run([
      "card",
      "create",
      "--template",
      "dev",
      "--title",
      "Superseded",
      "--goal",
      "Ship",
      "--acceptance",
      "Works",
      "--repo",
      "example/repo",
    ]),
  ).toBe(0);
  store = Store.open({ dataDir });
});

afterEach(() => {
  store?.close();
  rmSync(dataDir, { recursive: true, force: true });
});

test("C-853: help documents work-item cancel and Token mode maps it to update_work_item", async () => {
  expect(await run(["work-item", "--help"])).toBe(0);
  const help = output.join("\n");
  expect(help).toContain(
    "cardigan work-item cancel <W-n> --reason <理由> [--replaced-by <W-新>]",
  );
  expect(CLI_TOOLS["work-item cancel"]).toBe("update_work_item");
});

async function optionalProducer(title: string) {
  expect(
    await run([
      "work-item",
      "create",
      "C-1",
      "--title",
      title,
      "--role",
      "coder",
      "--kind",
      "produce",
      "--required",
      "off",
    ]),
  ).toBe(0);
  const item = snapshot().work_items.findLast((w) => w.title === title);
  if (!item) throw new Error(`missing ${title}`);
  return item;
}

test("C-853: the human cancels a superseded item; refusals name the condition and change nothing", async () => {
  const primary = snapshot().work_items.find(
    (w) => w.template_key === "development",
  );
  if (!primary) throw new Error("missing primary");
  const old = await optionalProducer("旧送签");
  const next = await optionalProducer("送签");

  const before = JSON.stringify(snapshot());
  expect(await run(["work-item", "cancel", old.id])).toBe(2);
  expect(errors.join("\n")).toContain("缺少 --reason");
  expect(
    await run(["work-item", "cancel", primary.id, "--reason", "不要了"]),
  ).not.toBe(0);
  expect(errors.join("\n")).toContain("主产出项");
  expect(JSON.stringify(snapshot())).toBe(before);

  expect(
    await run([
      "work-item",
      "cancel",
      old.id,
      "--reason",
      "已被新送签项取代",
      "--replaced-by",
      next.id,
    ]),
  ).toBe(0);
  expect(output.join("\n")).toBe(`已取消 ${old.id}（由 ${next.id} 取代）`);
  const after = snapshot();
  expect(after.work_items.find((w) => w.id === old.id)).toMatchObject({
    status: "cancelled",
    required: false,
    replaced_by_work_item_id: next.id,
  });
  expect(
    after.events.some(
      (e) =>
        e.type === "work_item_cancelled" &&
        (e.payload as { work_item_id?: string }).work_item_id === old.id,
    ),
  ).toBe(true);
  expect(after.timeline.at(-1)?.body).toContain("已被新送签项取代");
});
