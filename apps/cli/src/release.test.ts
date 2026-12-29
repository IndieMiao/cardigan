import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  externalReleases,
  type ProjectId,
  recordDecision,
  requestDecision,
} from "@cardigan/domain";
import { loadCommandState } from "@cardigan/mcp-server";
import { Store } from "@cardigan/store";
import { afterEach, beforeEach, expect, test } from "vitest";
import { cliTool } from "./command-access.js";
import { humanActor, runCommand } from "./host.js";
import { main } from "./index.js";
import type { CliIo } from "./io.js";

const project = "p-release" as ProjectId;
const commit = "6077f54".padEnd(40, "0");
let dataDir: string, store: Store, io: CliIo;
let output: string[], errors: string[];
const snapshot = () => store.uow.read((tx) => loadCommandState(tx, project));
async function run(args: string[], env: Record<string, string> = {}) {
  output = [];
  errors = [];
  return main(args, { ...io, env: { ...io.env, ...env } });
}

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "cardigan-cli-release-"));
  io = {
    env: { CARDIGAN_DATA_DIR: dataDir },
    cwd: dataDir,
    platform: "linux",
    stdout: (line) => output.push(line),
    stderr: (line) => errors.push(line),
    signals: { on: () => undefined, off: () => undefined },
    spawnInherit: () => {
      throw new Error("must not spawn");
    },
    captureCommand: async () => {
      throw new Error("must not spawn");
    },
  };
  expect(await run(["project", "create", project, "--code", "TREL"])).toBe(0);
  store = Store.open({ dataDir });
});
afterEach(() => {
  store?.close();
  rmSync(dataDir, { recursive: true, force: true });
});

function approvedDeploy(): string {
  const actor = humanActor(project, store);
  const decision = runCommand(store, {
    project_id: project,
    actor,
    reduce: (s, a, p) =>
      requestDecision(
        s,
        a,
        {
          category: "general",
          kind: "choose",
          question: "请你确认：发布 v30 到生产环境",
          context: "部署 6077f54",
          options: [
            { key: "approve_deploy", description: "发布", impact: "上线" },
          ],
          recommended: "approve_deploy",
          affected_cards: [],
          affected_work_items: [],
          blocking: false,
          decider: "human",
          plain_summary: { changed: "发布", impact: "上线", risk: "无" },
        },
        p,
      ),
  });
  runCommand(store, {
    project_id: project,
    actor,
    reduce: (s, a, p) =>
      recordDecision(
        s,
        a,
        {
          decision_id: decision.id,
          option: "approve_deploy",
          rationale: "可以发",
          raw_quote: "可以发",
        },
        p,
      ),
  });
  return decision.id;
}

test("C-1102: release record registers an external release once for the human only", async () => {
  expect(cliTool("release record")).toBeNull();
  const decision = approvedDeploy();
  const args = [
    "release",
    "record",
    "v30",
    "--commit",
    commit,
    "--decision",
    decision,
    "--at",
    "2026-01-02T16:00:00+08:00",
    "--target",
    "production",
    "--project",
    project,
  ];
  const before = snapshot();
  for (const bad of [
    ["release", "record"],
    ["release", "list", "v30"],
    args.filter((a) => a !== "--target" && a !== "production"),
    [...args.slice(0, -2), "--project", project, "--project", project],
    args.map((a) => (a.startsWith("2026-01-02") ? "昨天" : a)),
    args.map((a) => (a === commit ? "6077f54" : a)),
  ])
    expect(await run(bad), bad.join(" ")).toBe(2);
  // Token mode (an Agent) is refused before any write.
  expect(await run(args, { CARDIGAN_TOKEN: "agent-token" })).not.toBe(0);
  expect(snapshot()).toEqual(before);

  expect(await run(args)).toBe(0);
  expect(output.join("\n")).toContain("已登记");
  expect(externalReleases(snapshot().events)).toMatchObject([
    {
      version: "v30",
      commit,
      decision_id: decision,
      released_at: "2026-01-02T08:00:00.000Z",
      target: "production",
      recorded_by: "human:M-1",
    },
  ]);
  const recorded = snapshot();
  // The same release again changes nothing; a different one is refused.
  expect(await run(args)).toBe(0);
  expect(output.join("\n")).toContain("已登记过，未改动");
  expect(snapshot().events.length).toBe(recorded.events.length);
  expect(
    await run(args.map((a) => (a === "production" ? "staging" : a))),
  ).not.toBe(0);
  expect(snapshot().events.length).toBe(recorded.events.length);
});
