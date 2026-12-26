import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Actor,
  type CardId,
  type ProjectId,
  postComment,
  type StoryDiscussion,
  type TimelineEntryId,
} from "@cardigan/domain";
import { loadCommandState, persistEffect, unwrap } from "@cardigan/mcp-server";
import { Store } from "@cardigan/store";
import { afterEach, beforeEach, expect, test } from "vitest";
import { main } from "./index.js";
import type { CliIo } from "./io.js";
import { registerTemplateRoles } from "./template-fixtures.js";

const project = "p-card-story" as ProjectId;
const story = "C-1" as CardId;
let dataDir: string;
let output: string[];
let errors: string[];
let io: CliIo;

async function run(args: string[]): Promise<number> {
  output = [];
  errors = [];
  return main([...args, "--project", project], io);
}

function withStore<T>(read: (store: Store) => T): T {
  const store = Store.open({ dataDir });
  try {
    return read(store);
  } finally {
    store.close();
  }
}

/** The standing PM Office asks and proposes; only the human answers. */
function office(story_discussion: StoryDiscussion): TimelineEntryId {
  return withStore((store) =>
    store.uow.run((tx) => {
      const state = loadCommandState(tx, project);
      const assignment = state.assignments.find((a) => a.scope === "standing");
      const role = state.roles.find((r) => r.role_id === "pm");
      if (!assignment || !role) throw new Error("missing PM Office");
      const actor: Actor = {
        kind: "assignment",
        project_id: project,
        assignment_id: assignment.id,
        ...role,
      };
      const effect = unwrap(
        postComment(
          state,
          actor,
          { card_id: story, body: "澄清", story_discussion },
          { clock: { now: () => new Date().toISOString() }, ids: tx.ids },
        ),
      );
      persistEffect(tx, project, effect);
      if (!effect.data) throw new Error("missing entry");
      return effect.data.id;
    }),
  );
}

const storyState = () =>
  withStore((store) =>
    store.uow.read(
      (tx) =>
        loadCommandState(tx, project).cards.find((c) => c.id === story)?.story,
    ),
  );

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "cardigan-card-story-"));
  io = {
    env: { CARDIGAN_DATA_DIR: dataDir },
    cwd: dataDir,
    platform: "linux",
    stdout: (line) => output.push(line),
    stderr: (line) => errors.push(line),
    signals: { on: () => undefined, off: () => undefined },
    spawnInherit: () => {
      throw new Error("card commands must not spawn");
    },
    captureCommand: async () => {
      throw new Error("card commands must not spawn");
    },
  };
  output = [];
  errors = [];
  expect(await main(["project", "create", project, "--code", "TCS"], io)).toBe(
    0,
  );
  withStore((store) => {
    // The story's decomposition role comments on the card.
    store.uow.run((tx) =>
      tx.roles.put(project, {
        role_id: "pm",
        role_version: 1,
        capabilities: [],
        allowed_tools: ["post_comment", "submit_review"],
      }),
    );
    registerTemplateRoles(store, project);
  });
  expect(
    await run(["card", "create", "--title", "Need", "--goal", "Need"]),
  ).toBe(0);
  expect(await run(["pm", "create", "--office"])).toBe(0);
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

test("C-1074: the CLI refuses to confirm while questions wait, and takes the recommendation per question or per group", async () => {
  const first = office({
    action: "ask",
    questions: [
      { question: "布局？", recommended: "单列", impact: "便于阅读" },
      { question: "顺序？", recommended: "按时间", impact: "新内容在后" },
    ],
  });
  const second = office({
    action: "ask",
    questions: [{ question: "颜色？", recommended: "灰", impact: "沿用主题" }],
  });
  office({
    action: "propose",
    children: [
      {
        title: "Part",
        template_id: "general",
        goal: "Part goal",
        acceptance_criteria: ["Part works"],
        owner_role: "coder",
      },
    ],
  });

  expect(await run(["card", "story", "C-1", "confirm", "--version", "1"])).toBe(
    2,
  );
  expect(errors.join("\n")).toContain(
    `还有 3 道澄清题待你回答，请回答或选“按推荐”后再确认：${first} 第 1 题「布局？」；${first} 第 2 题「顺序？」；${second} 第 1 题「颜色？」`,
  );

  expect(
    await run([
      "card",
      "story",
      "C-1",
      "recommend",
      "--group",
      first,
      "--number",
      "2",
    ]),
  ).toBe(0);
  expect(
    await run([
      "card",
      "story",
      "C-1",
      "answer",
      "--group",
      first,
      "--number",
      "1",
      "--text",
      "两列",
    ]),
  ).toBe(0);
  expect(await run(["card", "story", "C-1", "confirm", "--version", "1"])).toBe(
    2,
  );
  expect(errors.join("\n")).toContain(`还有 1 道澄清题待你回答`);
  expect(
    await run(["card", "story", "C-1", "recommend", "--group", second]),
  ).toBe(0);
  expect(
    storyState()?.question_groups?.map((g) =>
      g.questions.map((q) => [q.resolution?.source, q.resolution?.value]),
    ),
  ).toEqual([
    [
      ["answer", "两列"],
      ["accepted_default", "按时间"],
    ],
    [["accepted_default", "灰"]],
  ]);

  expect(await run(["card", "story", "C-1", "confirm", "--version", "1"])).toBe(
    0,
  );
  expect(output.join("\n")).toBe("已确认 C-1 拆解方案第 1 版，开出 C-2");
  expect(storyState()?.proposals?.[0]?.confirmed?.card_ids).toEqual(["C-2"]);
});

test("C-1074: story subcommands check their own flags before touching the store", async () => {
  for (const args of [
    ["card", "story", "C-1"],
    ["card", "story", "C-1", "skip"],
    ["card", "story", "C-1", "confirm", "--version", "0"],
    ["card", "story", "C-1", "confirm", "--version", "1", "--group", "C-1#2"],
    ["card", "story", "C-1", "recommend", "--group", "C-1"],
    ["card", "story", "C-1", "answer", "--group", "C-1#2", "--number", "1"],
  ])
    expect(await run(args)).toBe(2);
  expect(storyState()?.question_groups).toBeUndefined();
});

test("C-1090: the CLI withdraws an unconfirmed version, which can then no longer be confirmed", async () => {
  office({
    action: "propose",
    children: [
      {
        title: "Part",
        template_id: "general",
        goal: "Part goal",
        acceptance_criteria: ["Part works"],
        owner_role: "coder",
      },
    ],
  });
  expect(
    await run(["card", "story", "C-1", "withdraw", "--version", "1"]),
  ).toBe(2);
  expect(
    await run([
      "card",
      "story",
      "C-1",
      "withdraw",
      "--version",
      "1",
      "--reason",
      "旧思路",
    ]),
  ).toBe(0);
  expect(output.join("\n")).toBe("已撤回 C-1 拆解方案第 1 版");
  expect(storyState()?.proposals?.[0]?.withdrawn).toMatchObject({
    reason: "旧思路",
  });
  expect(await run(["card", "story", "C-1", "confirm", "--version", "1"])).toBe(
    2,
  );
  expect(errors.join("\n")).toContain("拆解方案第 1 版已撤回，不能确认");
  expect(storyState()?.proposals?.[0]?.confirmed).toBeUndefined();
});
