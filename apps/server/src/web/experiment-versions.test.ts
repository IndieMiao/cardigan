import type { Attachment, Delivery } from "@cardigan/domain";
import { expect, test } from "vitest";
import {
  fixture,
  id,
} from "../../../../packages/domain/src/commands/test-fixtures.js";
import { cardSectionPayload } from "./card-sections.js";
import { cardDetail } from "./read.js";

const report = (n: number, previous?: string): Delivery =>
  ({
    id: `D-${n}`,
    work_item_id: id("work_item", 1),
    run_id: id("run", 1),
    kind: "doc",
    summary: `实验报告第 ${n} 版`,
    subject: { kind: "doc_version", value: `report-${n}` },
    status: n === 2 ? "submitted" : "superseded",
    requested_verifiers: [],
    attachments: [],
    known_gaps: [],
    evidence: [
      {
        kind: "commit",
        details: {
          experiment: {
            version: 1,
            start_sha: "1".repeat(40),
            head_sha: String(4 + n).repeat(40),
            commits: n,
            ref: "refs/cardigan/experiments/C-1/W-1",
            ...(previous ? { previous_head_sha: previous } : {}),
          },
        },
      },
    ],
  }) as unknown as Delivery;
const apk = (n: number): Attachment =>
  ({
    id: `attachment-${n}`,
    sha256: String(n).padStart(64, "0"),
    mime: "application/vnd.android.package-archive",
    size: 10,
    card_id: id("card", 1),
    original_filename: `app-v${n}.apk`,
    uploaded_by: "assignment:A-1",
    storage_path: `blobs/${n}`,
    attach_to: { kind: "delivery", id: `D-${n}` },
    kind: "artifact",
  }) as unknown as Attachment;

test("C-1088: an experiment card's detail and overview carry its versions with their files; other cards do not", () => {
  const base = fixture();
  const state = {
    ...base,
    cards: base.cards.map((c) =>
      c.id === id("card", 1)
        ? { ...c, template: "experiment", template_version: 2 }
        : c,
    ),
    deliveries: [report(1), report(2, "5".repeat(40))],
    reviews: [
      {
        id: "V-1",
        delivery_id: "D-1",
        target_sha: "report-1",
        work_item_id: id("work_item", 3),
        run_id: id("run", 3),
        kind: "product",
        issues: [],
        verdict: "pass",
        blocking: false,
        recheck_required: false,
      },
    ] as never,
    attachments: [apk(1), apk(2)],
  };
  const detail = cardDetail(state, id("card", 1));
  const versions = detail?.experiment_versions?.versions;
  expect(
    versions?.map((v) => [
      v.version,
      v.delivery_id,
      v.previous_head_sha,
      v.review?.verdict,
      v.attachments.map((a) => [a.original_filename, a.download_path]),
    ]),
  ).toEqual([
    [
      1,
      "D-1",
      undefined,
      "pass",
      [
        [
          "app-v1.apk",
          `/api/projects/${state.project_id}/attachments/attachment-1`,
        ],
      ],
    ],
    [
      2,
      "D-2",
      "5".repeat(40),
      undefined,
      [
        [
          "app-v2.apk",
          `/api/projects/${state.project_id}/attachments/attachment-2`,
        ],
      ],
    ],
  ]);
  // The overview read keeps them (the page renders them without records).
  if (!detail) throw new Error("Missing detail");
  expect(
    (cardSectionPayload(detail, "overview") as typeof detail)
      .experiment_versions,
  ).toEqual(detail.experiment_versions);
  expect(cardDetail(state, id("card", 2))).not.toHaveProperty(
    "experiment_versions",
  );
});
