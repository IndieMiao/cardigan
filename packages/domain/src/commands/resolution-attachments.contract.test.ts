import { expect, test } from "vitest";
import type {
  Actor,
  AttachmentTargetRef,
  HumanAction,
  HumanActionQuickResult,
} from "../entities.js";
import {
  completeHumanAction,
  MAX_RESOLUTION_ATTACHMENTS,
  recordDecision,
  requestDecision,
  requestHumanAction,
} from "../index.js";
import { prepareAttachment, uploadAttachment } from "./attachments.js";
import { postComment } from "./coordination.js";
import type { CommandState } from "./core.js";
import {
  actor,
  apply,
  fixture,
  human,
  id,
  ports,
  value,
} from "./test-fixtures.js";

/** C-899: supplement text and files on decision answers and action completions. */
const TEST_PLAIN_SUMMARY = {
  changed: "测试用的改动说明",
  impact: "测试用的影响说明",
  risk: "无",
};
const io = ports();
const coder = actor(1, "coder");
const office = actor(4, "pm");
const restarted: HumanActionQuickResult = {
  key: "restarted",
  label: "已重启",
  text: "已在主机上重启服务",
};
const errorOf = (result: { ok: boolean }) =>
  (result as { error?: { code: string; message: string } }).error;
const receipt = value(
  await prepareAttachment("b".repeat(64), new Uint8Array([1]), {
    put: async (sha256) => ({ storage_path: `attachments/${sha256}` }),
    get: async () => undefined,
  }),
);
function upload(
  state: CommandState,
  attach_to: AttachmentTargetRef,
  by: Actor = human,
  card_id = id("card", 1),
) {
  return uploadAttachment(
    state,
    by,
    { card_id, mime: "image/png", kind: "evidence", attach_to },
    receipt,
    io,
  );
}
function uploaded(
  state: CommandState,
  attach_to: AttachmentTargetRef,
  card_id = id("card", 1),
) {
  const effect = value(upload(state, attach_to, human, card_id));
  return { state: apply(state, effect), id: effect.data.id };
}
function action(state: CommandState, card_id = id("card", 1)) {
  const effect = value(
    requestHumanAction(
      state,
      coder,
      {
        card_id,
        instructions: "请重启服务",
        why_human: "需要所有者登录",
        expected_return: "重启结果",
        blocked_work_items: [],
        quick_results: [restarted],
      },
      io,
    ),
  );
  return { state: apply(state, effect), action: effect.data };
}
function decision(state: CommandState, card_id = id("card", 1)) {
  const effect = value(
    requestDecision(
      state,
      human,
      {
        card_id,
        category: "general",
        kind: "choose",
        question: "请你确认：继续",
        context: "需要选择",
        options: [{ key: "go", description: "继续", impact: "解除阻塞" }],
        recommended: "go",
        affected_cards: [card_id],
        affected_work_items: [],
        blocking: false,
        decider: "human",
        plain_summary: TEST_PLAIN_SUMMARY,
      },
      io,
    ),
  );
  return { state: apply(state, effect), decision: effect.data };
}
const complete = (
  state: CommandState,
  a: HumanAction,
  p: {
    text?: string;
    option?: string;
    supplement?: string;
    attachments?: readonly string[];
  },
  by: Actor = human,
) => completeHumanAction(state, by, { human_action_id: a.id, ...p }, io);
const answer = (
  state: CommandState,
  decision_id: string,
  attachments?: readonly string[],
  by: Actor = human,
) =>
  recordDecision(
    state,
    by,
    {
      decision_id: decision_id as never,
      option: "go",
      rationale: "可以继续",
      raw_quote: "继续",
      ...(attachments ? { attachments } : {}),
    },
    io,
  );

test("a quick result with supplement and files records 选项文字 + 补充, the key and the files beside the entry", () => {
  const base = action(fixture());
  const file = uploaded(base.state, {
    kind: "human_action",
    id: base.action.id,
  });
  const done = value(
    complete(file.state, base.action, {
      option: "restarted",
      supplement: "  顺便清了缓存  ",
      attachments: [file.id],
    }),
  );
  expect(done.data.status).toBe("done");
  expect(done.data.result).toMatchObject({
    text: `${restarted.text}\n补充：顺便清了缓存`,
    option: "restarted",
    attachments: [file.id],
  });
  const entry = done.timeline.at(-1);
  expect(entry).toMatchObject({
    type: "human_action",
    human_action_id: base.action.id,
    body: `${restarted.text}\n补充：顺便清了缓存`,
    attachment_ids: [file.id],
  });
  expect(
    done.events.find((e) => e.type === "human_action_completed")?.payload,
  ).toMatchObject({ option: "restarted" });
});

test("without a supplement (or a blank one) a quick result is unchanged; a supplement needs an option", () => {
  const { state, action: a } = action(fixture());
  for (const supplement of [undefined, "", "   "]) {
    const done = value(
      complete(state, a, {
        option: "restarted",
        ...(supplement === undefined ? {} : { supplement }),
      }),
    );
    expect(done.data.result).toMatchObject({
      text: restarted.text,
      option: "restarted",
      attachments: [],
    });
    expect(done.timeline.at(-1)?.body).toBe(restarted.text);
    expect(done.timeline.at(-1)).not.toHaveProperty("attachment_ids");
  }
  const refused = complete(state, a, { text: "自由文字", supplement: "补充" });
  expect(errorOf(refused)?.code).toBe("validation_failed");
  expect(errorOf(refused)?.message).toContain("快捷选项");
});

test("a free-text completion takes files of the same card, uploaded to it or already on the card", () => {
  const base = action(fixture());
  const posted = value(
    postComment(
      base.state,
      coder,
      { card_id: id("card", 1), body: "截图" },
      io,
    ),
  );
  if (!posted.data) throw new Error("Missing comment");
  let state = apply(base.state, posted);
  const onComment = uploaded(state, {
    kind: "timeline_entry",
    id: posted.data.id,
  });
  const onAction = uploaded(onComment.state, {
    kind: "human_action",
    id: base.action.id,
  });
  state = onAction.state;
  const done = value(
    complete(state, base.action, {
      text: "已经处理好了",
      attachments: [onComment.id, onAction.id],
    }),
  );
  expect(done.data.result).toMatchObject({
    text: "已经处理好了",
    attachments: [onComment.id, onAction.id],
  });
  expect(done.data.result?.option).toBeUndefined();
  expect(done.timeline.at(-1)?.attachment_ids).toEqual([
    onComment.id,
    onAction.id,
  ]);
});

test("files of another card, another record, duplicates or too many are refused", () => {
  const first = action(fixture());
  const second = action(first.state);
  const ask = decision(second.state);
  const other = decision(ask.state, id("card", 2));
  let state = other.state;
  const forSecond = uploaded(state, {
    kind: "human_action",
    id: second.action.id,
  });
  const forDecision = uploaded(forSecond.state, {
    kind: "decision",
    id: ask.decision.id,
  });
  const otherCard = uploaded(
    forDecision.state,
    { kind: "decision", id: other.decision.id },
    id("card", 2),
  );
  state = otherCard.state;
  const own = uploaded(state, { kind: "human_action", id: first.action.id });
  state = own.state;

  const reasons = [
    [forSecond.id],
    [forDecision.id],
    [otherCard.id],
    [own.id, own.id],
  ].map(
    (attachments) =>
      errorOf(complete(state, first.action, { text: "完成", attachments }))
        ?.message,
  );
  expect(reasons[0]).toContain("另一条拍板或待办");
  expect(reasons[1]).toContain("另一条拍板或待办");
  expect(reasons[2]).toBe("Attachment belongs to another card");
  expect(reasons[3]).toContain("重复");

  expect(
    errorOf(answer(state, ask.decision.id, [forSecond.id]))?.message,
  ).toContain("另一条拍板或待办");
  expect(errorOf(answer(state, ask.decision.id, [otherCard.id]))?.code).toBe(
    "validation_failed",
  );

  const many: string[] = [];
  for (let i = 0; i <= MAX_RESOLUTION_ATTACHMENTS; i++) {
    const next = uploaded(state, { kind: "human_action", id: first.action.id });
    state = next.state;
    many.push(next.id);
  }
  expect(
    errorOf(complete(state, first.action, { text: "完成", attachments: many }))
      ?.message,
  ).toContain(`最多带 ${MAX_RESOLUTION_ATTACHMENTS} 个附件`);
  expect(
    complete(state, first.action, {
      text: "完成",
      attachments: many.slice(0, MAX_RESOLUTION_ATTACHMENTS),
    }).ok,
  ).toBe(true);
});

test("a decision answer keeps its files on the resolution, the event and beside the answer in the timeline", () => {
  const ask = decision(fixture());
  const file = uploaded(ask.state, { kind: "decision", id: ask.decision.id });
  const done = value(answer(file.state, ask.decision.id, [file.id]));
  expect(done.data.status).toBe("resolved");
  expect(done.data.resolution?.attachments).toEqual([file.id]);
  expect(
    done.events.find((e) => e.type === "decision_resolved")?.payload,
  ).toMatchObject({ attachments: [file.id] });
  expect(
    done.timeline.find((e) => e.type === "decision_resolved"),
  ).toMatchObject({ decision_id: ask.decision.id, attachment_ids: [file.id] });
  // Without files nothing changes.
  const plain = value(answer(ask.state, ask.decision.id));
  expect(plain.data.resolution).not.toHaveProperty("attachments");
  expect(
    plain.timeline.find((e) => e.type === "decision_resolved"),
  ).not.toHaveProperty("attachment_ids");
});

test("only a human uploads to a pending decision or open action of the same card", () => {
  const ask = decision(fixture());
  const a = action(ask.state);
  const state = a.state;
  for (const target of [
    { kind: "decision", id: ask.decision.id },
    { kind: "human_action", id: a.action.id },
  ] as const) {
    expect(errorOf(upload(state, target, coder))?.code).toBe("forbidden_tool");
    expect(errorOf(upload(state, target, office))?.code).toBe("forbidden_tool");
    expect(errorOf(upload(state, target, human, id("card", 2)))?.message).toBe(
      "Attachment target belongs to another card",
    );
    expect(upload(state, target).ok).toBe(true);
  }
  // Settled records take no more files.
  const answered = apply(state, value(answer(state, ask.decision.id)));
  expect(
    errorOf(upload(answered, { kind: "decision", id: ask.decision.id }))?.code,
  ).toBe("illegal_transition");
  const completed = apply(
    state,
    value(complete(state, a.action, { option: "restarted" })),
  );
  expect(
    errorOf(upload(completed, { kind: "human_action", id: a.action.id }))?.code,
  ).toBe("illegal_transition");
});

test("files never widen who may answer or complete", () => {
  const ask = decision(fixture());
  const file = uploaded(ask.state, { kind: "decision", id: ask.decision.id });
  // Who may answer is the same with or without files.
  for (const by of [coder, actor(3, "pm"), office, human])
    expect(answer(file.state, ask.decision.id, [file.id], by).ok).toBe(
      answer(file.state, ask.decision.id, undefined, by).ok,
    );
  expect(
    errorOf(answer(file.state, ask.decision.id, [file.id], coder))?.code,
  ).toBe("forbidden_tool");

  const a = action(fixture());
  const external: Partial<HumanAction> = {
    triage: "host",
    host_operator: "external",
    host_assignment_id: id("assignment", 4),
    category: "credential",
  };
  const held: CommandState = {
    ...a.state,
    assignments: a.state.assignments.map((x) =>
      x.id === id("assignment", 4) && x.scope === "standing"
        ? { ...x, standing_mode: "office", external: true }
        : x,
    ),
    human_actions: a.state.human_actions.map((h) =>
      h.id === a.action.id ? { ...h, ...external } : h,
    ),
  };
  const onAction = uploaded(held, { kind: "human_action", id: a.action.id });
  expect(
    errorOf(
      complete(
        onAction.state,
        a.action,
        { option: "restarted", supplement: "补充", attachments: [onAction.id] },
        office,
      ),
    )?.code,
  ).toBe("unauthorized");
  expect(
    complete(onAction.state, a.action, {
      option: "restarted",
      supplement: "补充",
      attachments: [onAction.id],
    }).ok,
  ).toBe(true);
});
