import type { WorkItem } from "../entities.js";
import { hostOpsPending } from "../host-ops.js";
import { isAdminActor } from "../human-identity.js";
import type { WorkItemId } from "../ids.js";
import { transition } from "../transitions.js";
import { type CommandDraft, ensure, unwrap } from "./core.js";
import { isPmOps } from "./delegation.js";
import { syncRiskTagMerge } from "./merge.js";
import { invalidateReviewReuse } from "./review-reuse.js";
import { isSystemIndependentReview } from "./system-verifiers.js";
import { resolveCardTemplate } from "./templates.js";
import { settleVerifiedDelivery } from "./verifier-settlement.js";
import { requireNoWaitCycle } from "./work-wait-cycles.js";

export interface CancelWorkItemInput {
  /** Why the item is no longer needed; recorded on the event and timeline. */
  readonly reason?: string;
  /** C-853: the same-card, same-kind item that takes over this obligation. */
  readonly replaced_by_work_item_id?: WorkItemId;
}

const RUN_FINISHED = ["completed", "failed", "cancelled"];

/**
 * C-853: the human or standing PM Ops retires a work item that is no longer
 * needed — typically one superseded by a newly created item — so it stops
 * counting in the merge gates. Only an item with nothing in flight qualifies:
 * no current delivery, no unfinished or queued Run, no open decision, not a
 * passed verifier (that would bypass review), not the template's primary
 * producer or a required template item. PM Ops must make a required item
 * optional first; the human may cancel it with a reason. The item's
 * Assignments are released; dependents drop the item or follow its
 * replacement.
 */
export function cancelWorkItem(
  d: CommandDraft,
  item: WorkItem,
  p: CancelWorkItemInput,
): WorkItem {
  const human = isAdminActor(d.actor);
  ensure(
    human || isPmOps(d),
    "forbidden_tool",
    "只有人或常驻 PM Ops 可以取消工作项",
  );
  const reason = typeof p.reason === "string" ? p.reason.trim() : "";
  ensure(reason, "validation_failed", "取消工作项须写明理由（reason）");
  ensure(
    item.status !== "cancelled",
    "illegal_transition",
    `${item.id} 已经取消`,
  );
  const card = d.card(item.card_id);
  const template = resolveCardTemplate(d, card);
  ensure(
    !(
      item.kind === "produce" &&
      item.template_key !== undefined &&
      item.template_key === template.primary_work_item_key
    ),
    "illegal_transition",
    `${item.id} 是卡片模板的主产出项，不能取消；派错时请用替换主产出项`,
  );
  ensure(
    !(item.required && isSystemIndependentReview(template, item)),
    "illegal_transition",
    `${item.id} 是系统补充的必需独立复核项，不能取消；请用 replace_verification_work_item 替换，同卡已有指向同一产出项的必需独立复核项时，把它填进 replacement_work_item_id 登记为替换`,
  );
  ensure(
    !(item.template_key !== undefined && item.required),
    "illegal_transition",
    `${item.id} 是卡片模板固定的必需项，不能取消；需要换人时请用替换验证项`,
  );
  ensure(
    !item.required || human,
    "illegal_transition",
    `${item.id} 是必需项：PM Ops 须先把它改为非必需再取消`,
  );
  ensure(
    !(item.kind === "verify" && item.status === "passed"),
    "illegal_transition",
    `${item.id} 已通过，不能取消已通过的验证项`,
  );
  ensure(
    item.status !== "waiting_decision",
    "illegal_transition",
    `${item.id} 正在等待拍板，请先处理拍板再取消`,
  );
  const current = d
    .list("deliveries")
    .filter((v) => v.work_item_id === item.id && v.status !== "superseded");
  ensure(
    !current.length,
    "illegal_transition",
    `${item.id} 有当前交付 ${current.map((v) => v.id).join("、")}，不能取消`,
  );
  const reviewers = d
    .list("work_items")
    .filter(
      (w) =>
        w.kind === "verify" &&
        w.target_work_item_id === item.id &&
        w.status !== "cancelled" &&
        !w.replaced_by_work_item_id,
    );
  ensure(
    !reviewers.length,
    "illegal_transition",
    `仍有验证项 ${reviewers.map((w) => w.id).join("、")} 审核 ${item.id}，请先取消或替换这些验证项`,
  );
  const owners = d
    .list("assignments")
    .filter((a) => a.scope === "work_item" && a.work_item_id === item.id);
  const ownerIds = new Set(owners.map((a) => a.id));
  const open = d
    .list("runs")
    .filter(
      (r) =>
        ownerIds.has(r.assignment_id) &&
        (r.inactivity_stop ||
          r.dispatch_stop ||
          !RUN_FINISHED.includes(r.status)),
    );
  ensure(
    !open.length,
    "illegal_transition",
    `${item.id} 还有在跑或排队的 Run ${open.map((r) => r.id).join("、")}，请先结束或取消后再取消工作项`,
  );
  const active = owners.filter((a) => a.status !== "released");
  for (const a of active)
    ensure(
      !hostOpsPending(d.state.events, a.id),
      "illegal_transition",
      `${a.id} 有进行中的主机操作，请等它结束后再取消 ${item.id}`,
    );
  const next =
    p.replaced_by_work_item_id === undefined
      ? undefined
      : d.list("work_items").find((w) => w.id === p.replaced_by_work_item_id);
  if (p.replaced_by_work_item_id !== undefined) {
    ensure(next, "not_found", `取代项 ${p.replaced_by_work_item_id} 不存在`);
    ensure(
      next.card_id === item.card_id && next.id !== item.id,
      "validation_failed",
      "取代项必须是同卡的另一个工作项",
    );
    ensure(
      next.kind === item.kind,
      "validation_failed",
      "取代项必须与被取消项同为产出项或同为验证项",
    );
    ensure(
      next.status !== "cancelled" && !next.replaced_by_work_item_id,
      "illegal_transition",
      `取代项 ${next.id} 已取消或已被替换`,
    );
  }

  for (const a of active) {
    d.put("assignments", {
      ...a,
      status: unwrap(transition("assignment", a.status, "release")),
      runtime_state: unwrap(transition("runtime", a.runtime_state, "release")),
      released_at: d.now,
    });
    d.emit(
      "assignment_released",
      card.id,
      {
        assignment_id: a.id,
        worktree_path: a.worktree_path ?? null,
        branch: a.branch ?? null,
        token_id: a.mcp_token_id,
        runtime_ref: a.runtime_ref ? { ...a.runtime_ref } : null,
        work_item_cancelled: item.id,
      },
      { type: "status_change", body: `Released ${a.id}` },
    );
  }

  const cancelled = d.move(d.work(item.id), "cancel");
  d.put("work_items", {
    ...cancelled,
    required: false,
    ...(next ? { replaced_by_work_item_id: next.id } : {}),
  });
  // Dependencies keep referring to the active obligation, never to a
  // cancelled item that can no longer complete.
  const dependents: WorkItemId[] = [];
  for (const w of d.list("work_items"))
    if (
      w.card_id === card.id &&
      w.id !== item.id &&
      w.status !== "cancelled" &&
      w.depends_on.includes(item.id)
    ) {
      d.put("work_items", {
        ...w,
        depends_on: [
          ...new Set(
            w.depends_on.flatMap((id) =>
              id !== item.id ? [id] : next && next.id !== w.id ? [next.id] : [],
            ),
          ),
        ],
      });
      dependents.push(w.id);
    }
  if (next && dependents.length)
    requireNoWaitCycle(
      d.list("work_items").filter((w) => w.card_id === card.id),
      next.id,
    );

  const operator = d.actor.kind === "assignment" ? d.actor.assignment_id : "人";
  const released = active.map((a) => a.id);
  d.emit(
    "work_item_cancelled",
    card.id,
    {
      work_item_id: item.id,
      reason,
      replaced_by_work_item_id: next?.id ?? null,
      previous_status: item.status,
      previous_required: item.required,
      released_assignments: released,
      dependents,
    },
    {
      type: "status_change",
      work_item_id: item.id,
      body: [
        `${operator} 取消了 ${item.id}${next ? `（由 ${next.id} 取代）` : ""}：${reason}。`,
        released.length ? `已释放 ${released.join("、")}。` : "",
        dependents.length
          ? `${dependents.join("、")} 的依赖已${next ? `改为 ${next.id}` : `去掉 ${item.id}`}。`
          : "",
      ].join(""),
      refs: [
        { kind: "work_item", id: item.id },
        ...(next ? [{ kind: "work_item" as const, id: next.id }] : []),
      ],
    },
  );
  invalidateReviewReuse(d);
  // C-864: the cancelled verifier no longer counts; its target's current
  // delivery is accepted when every remaining required verifier has passed.
  if (item.kind === "verify" && item.target_work_item_id)
    settleVerifiedDelivery(d, item.target_work_item_id, {
      cancelled_work_item_id: item.id,
    });
  if (item.required) syncRiskTagMerge(d, d.card(card.id));
  return d.work(item.id);
}
