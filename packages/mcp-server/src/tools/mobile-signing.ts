import type { Readable } from "node:stream";
import type { AttachmentStore } from "@cardigan/domain";
import { z } from "zod";
import { ToolError } from "../errors.js";
import {
  type ChainCandidate,
  type ChainGrant,
  chainCurrent,
  prepareReleaseChain,
  signedIntake,
} from "./release-chain-signing.js";
import type { SigningScope } from "./signing-scope.js";
import { defineTool, type ToolContext } from "./types.js";

export type { SigningScope } from "./signing-scope.js";
export interface MobileSigningOptions {
  openMobileArtifact?: (
    scope: SigningScope,
    id: string,
    current: () => void,
  ) => Promise<{ size: number; sha256: string; stream: Readable }>;
  /** `chain`: the release chain this service attests is approved right now (C-612). */
  signMobile?: (
    scope: SigningScope,
    current: () => void,
    chain?: string,
  ) => Promise<unknown>;
  /** C-612: register and approve this Run's release-chain candidate (idempotent). */
  chainSigning?: (
    scope: SigningScope,
    candidate: ChainCandidate,
    current: () => void,
  ) => Promise<ChainGrant>;
  readonly dataDir?: string;
  readonly attachmentStore?: AttachmentStore;
}
const signedReceipt = (
  r: unknown,
): r is { status: "signed"; request_id: string; sha256: string } =>
  typeof r === "object" &&
  r !== null &&
  (r as { status?: unknown }).status === "signed" &&
  typeof (r as { request_id?: unknown }).request_id === "string" &&
  typeof (r as { sha256?: unknown }).sha256 === "string";
/** The part of the signing scope that failed (C-965). */
export type SigningDenial =
  | "tool"
  | "assignment"
  | "work_item"
  | "card"
  | "run"
  | "candidate";
const denied = (check?: SigningDenial, reason?: string) =>
  new ToolError(
    "unauthorized",
    reason ? `当前任务未获移动签名授权：${reason}` : "当前任务未获移动签名授权",
    check ? { check } : undefined,
  );
/** C-965: a closed card stops signing; review and other open states do not. */
const CLOSED_CARD: Readonly<Record<string, string>> = {
  done: "已完成",
  cancelled: "已取消",
};

function signingScope(
  ctx: ToolContext,
  platform: SigningScope["platform"],
): SigningScope {
  ctx.revalidateToken?.();
  const { actor, token } = ctx.identity;
  if (!actor.allowed_tools.includes("request_mobile_signature"))
    throw denied("tool", "当前角色没有移动签名工具");
  return ctx.store.uow.read((tx) => {
    const p = actor.project_id;
    const a = tx.assignments.get(p, actor.assignment_id);
    if (a?.status !== "active" || a.scope !== "work_item")
      throw denied("assignment", "指派不是进行中的产出项指派");
    if (
      a.runtime_state !== "running" ||
      a.role_version !== token.role_version ||
      !a.runtime_ref ||
      a.runtime_ref.machine_id !== a.machine_id
    )
      throw denied("assignment", `指派 ${a.id} 当前没有与本令牌对应的运行会话`);
    const w = tx.work_items.get(p, a.work_item_id);
    if (w?.kind !== "produce" || w.assignment_id !== a.id)
      throw denied("work_item", `${a.work_item_id} 不是本指派负责的产出项`);
    if (w.status !== "in_progress")
      throw denied(
        "work_item",
        `产出项 ${w.id} 状态为 ${w.status}，须为进行中（in_progress）`,
      );
    const card = tx.cards.get(p, w.card_id);
    if (!card || CLOSED_CARD[card.status])
      throw denied(
        "card",
        card
          ? `卡 ${card.id} ${CLOSED_CARD[card.status]}（${card.status}），不能再送签`
          : `卡 ${w.card_id} 不存在`,
      );
    const runs = tx.runs
      .list(p)
      .filter((r) => r.assignment_id === a.id && r.status === "running");
    const r = runs[0];
    if (runs.length !== 1 || !r)
      throw denied(
        "run",
        runs.length
          ? `指派 ${a.id} 同时有 ${runs.length} 个运行中的 Run`
          : `指派 ${a.id} 没有运行中的 Run`,
      );
    if (r.pending_finish || r.dispatch_stop || r.inactivity_stop)
      throw denied("run", `Run ${r.id} 正在结束`);
    if (r.role_version !== token.role_version)
      throw denied("run", `Run ${r.id} 的角色版本与当前令牌不符`);
    // C-965: a Run continued in a session launched by an earlier Run has no
    // launch record of its own; the session's launch Run vouches for the
    // process, its UID and the token, as long as that session still runs.
    const generation = a.runtime_ref.launch_generation;
    if (!generation) throw denied("run", `指派 ${a.id} 的当前会话没有启动记录`);
    if (r.launch_publication && r.id !== generation.run_id)
      throw denied(
        "run",
        `Run ${r.id} 不是本会话的 Run：它自己启动过会话，指派当前会话由 ${generation.run_id} 启动`,
      );
    const dispatched = r.recovery_runtime?.launch_generation;
    if (
      dispatched &&
      (dispatched.run_id !== generation.run_id ||
        dispatched.generation !== generation.generation)
    )
      throw denied(
        "run",
        `Run ${r.id} 不是本会话的 Run：它派发到 ${dispatched.run_id} 启动的会话，指派当前会话由 ${generation.run_id} 启动`,
      );
    const launch =
      r.id === generation.run_id ? r : tx.runs.get(p, generation.run_id);
    const published = launch?.launch_publication;
    if (launch?.assignment_id !== a.id || !published)
      throw denied(
        "run",
        `会话启动 Run ${generation.run_id} 的启动记录缺失或不属于指派 ${a.id}`,
      );
    if (published.phase !== "started")
      throw denied(
        "run",
        `会话已换或正在停止：${launch.id} 启动的会话处于 ${published.phase}`,
      );
    if (published.generation !== generation.generation)
      throw denied(
        "run",
        `会话已换：指派当前会话的启动代次与 ${launch.id} 的启动记录不符`,
      );
    if (published.token_id !== token.id)
      throw denied("run", `当前令牌不是会话启动 Run ${launch.id} 签发的那一份`);
    const process = published.process;
    if (
      !process ||
      !Number.isSafeInteger(process.uid) ||
      process.uid <= 0 ||
      published.target.machine_id !== a.machine_id ||
      published.target.project_id !== p
    )
      throw denied(
        "run",
        `会话启动 Run ${launch.id} 的进程或机器记录与当前指派不符`,
      );
    return {
      project: p,
      worker_uid: process.uid,
      machine: a.machine_id,
      card: w.card_id,
      assignment: a.id,
      run: r.id,
      platform,
    };
  });
}
export function mobileAccess(
  ctx: ToolContext,
  platform: SigningScope["platform"],
) {
  const scope = signingScope(ctx, platform);
  const current = () => {
    const fresh = signingScope(ctx, platform);
    if (
      fresh.run !== scope.run ||
      fresh.worker_uid !== scope.worker_uid ||
      fresh.machine !== scope.machine ||
      fresh.card !== scope.card
    )
      throw denied("run", `Run ${scope.run} 已不是当前运行的 Run`);
  };
  return { scope, current };
}
export function mobileSigningTool(options: MobileSigningOptions) {
  return defineTool({
    name: "request_mobile_signature",
    description:
      "Request the one approved APK or iOS archive for the current Run. Approval is the operator's per-candidate approval or, for an Android test package, the card's approved release chain: the chain's unsigned package stored on this card is registered and approved automatically for this Run, and once signed the signed APK is stored on the card by the server (release_chain.signed_attachment_id, digest computed by the server; no download, re-upload or read-back needed; signed_intake=retry means call again). A receipt with local_handoff means the signer runs on this worker's machine and left the same signed APK at local_handoff.path, readable by this worker only under a name disclosed only in this receipt, and removed after about an hour: read it there and verify sha256 instead of downloading; if it is gone or differs, download. Call this tool directly, not through a shell or HTTP client. It returns within seconds: status=queued (not yet claimed, no request_id), pending (claimed under request_id, with phase), unconfirmed (claimed, the attempt ended without a result, e.g. a server restart; the next call continues the same request_id), or signed (a receipt re-validated against the ledger, with a read-only download for this Run). Keep this Run open and call again with the same platform about every poll_after_seconds. Repeated calls never sign twice: an input transfer cut off before dispatch is resent under the same request_id, a dispatched request is only looked up. An error means the request was refused before any claim: stop and report. Never publishes.",
    input: z.object({ platform: z.enum(["android", "ios"]) }).strict(),
    handler: async ({ platform }, ctx) => {
      if (!options.signMobile)
        throw new ToolError("illegal_transition", "移动签名未启用");
      const { scope, current } = mobileAccess(ctx, platform);
      const chain = await prepareReleaseChain(options, ctx, scope, current);
      // A chain-derived grant is attested only while its chain stays approved,
      // re-checked at the host's commit fence; without it the host refuses.
      const fence = chain ? chainCurrent(ctx, scope, chain, current) : current;
      let result: unknown;
      try {
        result = await options.signMobile(
          scope,
          fence,
          chain?.chain.decision_id,
        );
        fence();
      } catch {
        // C-965: say which part failed. A scope lost mid-request names the
        // card, work item or Run; otherwise the host's candidate ledger
        // refused before any claim.
        current();
        if (chain)
          try {
            fence();
          } catch {
            throw new ToolError(
              "illegal_transition",
              `签名未放行：发布链 ${chain.chain.decision_id} 已不再批准`,
              { check: "candidate" satisfies SigningDenial },
            );
          }
        throw new ToolError(
          "illegal_transition",
          "签名未放行：卡、产出项和 Run 均符合，签名主机没有放行本 Run 的候选。请主机操作员核对本 Run 是否有已登记并批准、未撤销、未过期的候选（show），或发布链授权是否仍有效",
          { check: "candidate" satisfies SigningDenial },
        );
      }
      if (
        !chain ||
        !signedReceipt(result) ||
        result.request_id !== chain.request_id
      )
        return result;
      return {
        ...result,
        release_chain: await signedIntake(
          options,
          ctx,
          scope,
          fence,
          chain,
          result,
        ),
      };
    },
  });
}
