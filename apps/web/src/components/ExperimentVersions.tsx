import type { CardDetail, ExperimentVersionView } from "../api.js";
import { AttachmentList } from "./AttachmentGrid.js";
import { StatusTag } from "./Foundation.js";
import { IdTag } from "./IdTag.js";
import { DetailFact, DetailFacts } from "./layout/CardDetailLayout.js";

const short = (sha: string) => sha.slice(0, 12);

/** The owner's answer on one version, in the words the decision showed. */
function OwnerAnswer({ owner }: { owner: ExperimentVersionView["owner"] }) {
  if (!owner) return <>—</>;
  return (
    <>
      {owner.choice ? (
        owner.choice
      ) : (
        <StatusTag status={owner.status} subdued />
      )}
      {owner.words ? `：“${owner.words}”` : ""}{" "}
      <IdTag id={owner.decision_id} label="" />
    </>
  );
}

/**
 * C-1088: an experiment card's versions v1…vN — each report, its commit,
 * PM's acceptance, the owner's answer and the files (install package,
 * screenshots, patch). Older versions keep their files.
 */
export function ExperimentVersions({ detail }: { detail: CardDetail }) {
  const versions = detail.experiment_versions?.versions ?? [];
  if (!versions.length) return null;
  return (
    <section className="card-purpose" aria-label="实验版本">
      <h2>实验版本（{versions.length}）</h2>
      {versions.map((v) => (
        <article key={v.delivery_id} aria-label={`第 ${v.version} 版`}>
          <h3>
            v{v.version} <IdTag id={v.delivery_id} label="" />
          </h3>
          <DetailFacts compact>
            <DetailFact label="报告">{v.summary}</DetailFact>
            {v.head_sha && (
              <DetailFact
                label="提交"
                code
                truncate={
                  v.previous_head_sha
                    ? `${v.head_sha}（接着 ${v.previous_head_sha}）`
                    : v.head_sha
                }
              >
                {short(v.head_sha)}
                {v.previous_head_sha && v.previous_head_sha !== v.head_sha
                  ? `（接着 ${short(v.previous_head_sha)}）`
                  : ""}
              </DetailFact>
            )}
            <DetailFact label="PM 验收">
              {v.review ? (
                <>
                  <StatusTag status={v.review.verdict} subdued />{" "}
                  <IdTag id={v.review.id} label="" />
                </>
              ) : (
                "—"
              )}
            </DetailFact>
            <DetailFact label="所有者">
              <OwnerAnswer owner={v.owner} />
            </DetailFact>
          </DetailFacts>
          {v.attachments.length > 0 && (
            <AttachmentList
              attachments={v.attachments}
              label={`第 ${v.version} 版附件`}
              flow
            />
          )}
        </article>
      ))}
    </section>
  );
}
