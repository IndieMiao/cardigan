/** C-748: PM Office reads the story card before saying a proposal still waits. */
import { toolNames } from "@cardigan/domain";
import { expect, test } from "vitest";
import {
  corePromptFor,
  DEFAULT_ROLE_KINDS,
  type DefaultRoleId,
  PM_OFFICE_STORY_DRAFT_RULE,
  PM_OFFICE_STORY_PROPOSAL_RULES,
  PM_OFFICE_STORY_REVISION_RULE,
} from "./index.js";

const OFFICE = "## PM Office（前台）";
const OPS = "## PM Ops（后台）";
const pm = corePromptFor("pm");
const officeSection = pm.slice(pm.indexOf(OFFICE), pm.indexOf(OPS));

test("the proposal check rule sits in the PM Office section once", () => {
  expect(PM_OFFICE_STORY_PROPOSAL_RULES).toHaveLength(1);
  for (const rule of PM_OFFICE_STORY_PROPOSAL_RULES) {
    expect(pm.split(rule)).toHaveLength(2);
    expect(officeSection).toContain(`- ${rule}`);
    expect(pm.slice(pm.indexOf(OPS))).not.toContain(rule);
  }
});

test("the rule reads the story card first and drops confirmed proposals", () => {
  const text = PM_OFFICE_STORY_PROPOSAL_RULES.join("\n");
  for (const phrase of [
    "“某拆解方案在等你确认”之前",
    "读需求卡最新状态",
    "已确认拆解方案第 N 版",
    "不再催",
  ])
    expect(text).toContain(phrase);
  const known = new Set<string>(toolNames);
  const referenced = [...text.matchAll(/`([a-z_]+)`/g)].map((m) => m[1]);
  // An existing read tool and the event it shows; no new tool or permission.
  expect(referenced).toEqual(["get_card", "story_proposal_confirmed"]);
  expect(known.has("get_card")).toBe(true);
});

test.each(
  (Object.keys(DEFAULT_ROLE_KINDS) as DefaultRoleId[]).filter(
    (role) => role !== "pm",
  ),
)("%s core prompt does not carry the Office proposal rule", (role) => {
  const prompt = corePromptFor(role);
  for (const rule of PM_OFFICE_STORY_PROPOSAL_RULES)
    expect(prompt).not.toContain(rule);
});

test("C-1074: a draft proposal names the open questions and never defaults them for the owner", () => {
  expect(pm.split(PM_OFFICE_STORY_DRAFT_RULE)).toHaveLength(2);
  expect(officeSection).toContain(`- ${PM_OFFICE_STORY_DRAFT_RULE}`);
  for (const phrase of [
    "可以先交方案草稿",
    "写明哪几题待所有者回答或点“按推荐”",
    "不写“你不回就按推荐做”",
    "未答题不会按默认",
    "方案确认仍由人做",
    "点“按推荐”也算回答",
  ])
    expect(PM_OFFICE_STORY_DRAFT_RULE).toContain(phrase);
  // The old wording that let a draft settle unanswered questions is gone.
  expect(pm).not.toContain("未答项按默认");
  const known = new Set<string>(toolNames);
  const referenced = [
    ...PM_OFFICE_STORY_DRAFT_RULE.matchAll(/`([a-z_]+)[`(]/g),
  ].map((m) => m[1]);
  expect(referenced).toEqual(["post_comment", "get_card"]);
  for (const tool of referenced) expect(known.has(tool as string)).toBe(true);
});

test("C-1090: Office appends after a confirmation and withdraws a version instead of displacing it", () => {
  expect(pm.split(PM_OFFICE_STORY_REVISION_RULE)).toHaveLength(2);
  expect(officeSection).toContain(`- ${PM_OFFICE_STORY_REVISION_RULE}`);
  expect(pm.slice(pm.indexOf(OPS))).not.toContain(
    PM_OFFICE_STORY_REVISION_RULE,
  );
  for (const phrase of [
    "确认后只能追加",
    "直接改卡",
    "只列要新开的子卡",
    "写明原因",
  ])
    expect(PM_OFFICE_STORY_REVISION_RULE).toContain(phrase);
  const known = new Set<string>(toolNames);
  const referenced = [
    ...PM_OFFICE_STORY_REVISION_RULE.matchAll(/`([a-z_]+)`/g),
  ].map((m) => m[1]);
  expect(referenced).toEqual(["get_card", "withdraw_story_proposal"]);
  for (const tool of referenced) expect(known.has(tool as string)).toBe(true);
});
