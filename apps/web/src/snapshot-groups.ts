import { waitsOnOwner } from "@cardigan/domain";
import type { CardView } from "./api.js";
import type { ProjectRole } from "./current-member.js";

export const SNAPSHOT_GROUPS = [
  { value: "human", label: "等你处理" },
  { value: "agent", label: "等 Agent 处理" },
  { value: "progress", label: "进行中" },
  { value: "review", label: "审核与待合并" },
  { value: "blocked", label: "阻塞" },
] as const;

/**
 * C-988 (ADR 0013 §8): whether "等你处理" can mean this person for this card:
 * never for an observer; for a member not on a sensitive card (its items are
 * the administrator's).
 */
export function waitsOnViewer(
  card: Pick<CardView, "sensitive">,
  role: ProjectRole,
): boolean {
  return role === "owner" || (role === "member" && !card.sensitive);
}

/** Match the existing snapshot read model; these groups may overlap. */
export function inSnapshotGroup(
  card: Pick<
    CardView,
    "status" | "next_owners" | "waiting_on" | "hold" | "sensitive"
  >,
  group: string,
  role: ProjectRole = "owner",
): boolean {
  if (card.hold && ["human", "agent", "progress", "review"].includes(group))
    return false;
  switch (group) {
    case "human":
      return (
        waitsOnViewer(card, role) &&
        (card.next_owners.some((o) => o.kind === "human") ||
          card.waiting_on.some(waitsOnOwner))
      );
    case "agent":
      return card.next_owners.some(
        (o) => o.kind === "role" || o.kind === "assignment",
      );
    case "progress":
      return card.status === "in_progress";
    case "review":
      return card.status === "review" || card.status === "awaiting_merge";
    case "blocked":
      return card.waiting_on.some(
        (w) => w.kind === "blocked" || w.kind === "review",
      );
    default:
      return true;
  }
}
