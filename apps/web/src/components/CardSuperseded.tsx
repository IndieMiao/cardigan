import type { CardView } from "../api.js";
import { routeHash } from "../route.js";

export function CardSuperseded({
  card,
  projectId,
}: {
  card: Pick<CardView, "resolution" | "superseded_by">;
  projectId?: string;
}) {
  if (card.resolution !== "superseded") return null;
  const label = card.superseded_by
    ? `已被 ${card.superseded_by} 取代`
    : "已被取代";
  return (
    <span className="card-superseded-notice">
      {projectId && card.superseded_by ? (
        <a
          href={routeHash({
            kind: "card",
            projectId,
            cardId: card.superseded_by,
          })}
        >
          {label}
        </a>
      ) : (
        label
      )}
    </span>
  );
}

/** C-1087: “已采纳→C-n” on an experiment card another card adopted. */
export function CardAdopted({
  card,
  projectId,
}: {
  card: Pick<CardView, "adoption">;
  projectId?: string;
}) {
  const adopted = card.adoption?.card_id;
  if (!adopted) return null;
  const label = `已采纳→${adopted}`;
  return (
    <span className="card-superseded-notice">
      {projectId ? (
        <a href={routeHash({ kind: "card", projectId, cardId: adopted })}>
          {label}
        </a>
      ) : (
        label
      )}
    </span>
  );
}
