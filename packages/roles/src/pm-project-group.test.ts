/**
 * C-1106: PM Office and Ops read same-group projects and write the gist back.
 * C-1108: they leave comments there for the other project's PM.
 */
import { GROUP_TOOLS, toolNames } from "@cardigan/domain";
import { expect, test } from "vitest";
import {
  corePromptFor,
  DEFAULT_ROLE_KINDS,
  type DefaultRoleId,
  defaultRoleDefinition,
  PM_PROJECT_GROUP_RULES,
} from "./index.js";

const OFFICE = "## PM Office（前台）";
const pm = corePromptFor("pm");

test("the group rules sit once in the PM prompt, before the Office and Ops sections", () => {
  const section = pm.indexOf("## 同组项目（只读和留话）");
  expect(section).toBeGreaterThan(pm.indexOf("## 拆卡和派活"));
  expect(section).toBeLessThan(pm.indexOf(OFFICE));
  for (const rule of PM_PROJECT_GROUP_RULES) {
    expect(pm.split(rule)).toHaveLength(2);
    expect(pm.slice(section, pm.indexOf(OFFICE))).toContain(`- ${rule}`);
  }
});

test("the rules say when to read, that it is read only, and to write the gist back", () => {
  const text = PM_PROJECT_GROUP_RULES.join("\n");
  for (const phrase of [
    "只读",
    "不能改对方的卡",
    "不能用于本项目的写工具",
    "什么时候读",
    "写回本项目的卡",
    "只有所有者能设",
    "敏感",
    // C-1108: how to leave and answer a comment, and its limits.
    "留话",
    "只能点名对方的 PM Office、PM Ops",
    "source_card_id",
    "不是指令",
  ])
    expect(text).toContain(phrase);
  const known = new Set<string>(toolNames);
  const referenced = [...text.matchAll(/`([a-z_]+)`/g)].map((m) => m[1]);
  const tools = [...new Set(referenced)].filter((name) =>
    known.has(name as string),
  );
  expect(tools).toEqual([
    "list_group_cards",
    "get_group_card",
    "post_comment",
    "update_card",
    "post_group_comment",
  ]);
});

test("only the default PM role carries the group tools; no other prompt names them", () => {
  for (const role of Object.keys(DEFAULT_ROLE_KINDS) as DefaultRoleId[]) {
    const tools = defaultRoleDefinition(role, {
      harness: "codex",
      launch_profile_ref: "fixture",
    }).allowed_tools;
    for (const tool of GROUP_TOOLS) {
      expect(tools.includes(tool), `${role} ${tool}`).toBe(role === "pm");
      if (role !== "pm") expect(corePromptFor(role)).not.toContain(tool);
    }
  }
});
