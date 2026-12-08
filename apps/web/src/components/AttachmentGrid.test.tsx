// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import type { AttachmentView } from "../api.js";
import { attachment } from "../testing/fixtures.js";
import { AttachmentGrid, newestFirst } from "./AttachmentGrid.js";
import { DecisionAttachments } from "./DecisionAttachments.js";

afterEach(cleanup);

const file = (id: string, uploaded_at?: string | null, mime = "text/plain") =>
  attachment({
    id,
    mime,
    uploaded_at,
    inline: mime.startsWith("image/"),
    thumbnail_path: null,
    download_path: `/api/projects/p-1/attachments/${id}`,
  });

const ids = (list: readonly AttachmentView[]) => list.map((a) => a.id);

const tileIds = (root: ParentNode = document) =>
  [...root.querySelectorAll<HTMLElement>("[data-ui=attachment-tile]")].map(
    (tile) => tile.dataset.attachmentId ?? tile.id,
  );

test("C-904: the newest upload comes first", () => {
  expect(
    ids(
      newestFirst([
        file("attachment-1", "2026-12-01T08:00:00Z"),
        file("attachment-3", "2026-12-03T08:00:00Z"),
        file("attachment-2", "2026-12-02T08:00:00Z"),
      ]),
    ),
  ).toEqual(["attachment-3", "attachment-2", "attachment-1"]);
});

test("C-904: equal or missing times fall back to the id number, largest first", () => {
  const same = "2026-12-01T08:00:00Z";
  expect(
    ids(
      newestFirst([
        file("attachment-999", same),
        file("attachment-10000", same),
        file("attachment-1000", same),
      ]),
    ),
  ).toEqual(["attachment-10000", "attachment-1000", "attachment-999"]);
  expect(
    ids(
      newestFirst([
        file("attachment-999"),
        file("attachment-10000", null),
        file("attachment-50", "not a time"),
      ]),
    ),
  ).toEqual(["attachment-10000", "attachment-999", "attachment-50"]);
  // Files with a known time come before files without one.
  expect(
    ids(
      newestFirst([
        file("attachment-10000"),
        file("attachment-2", "2026-12-01T08:00:00Z"),
        file("attachment-999", "2026-12-02T08:00:00Z"),
      ]),
    ),
  ).toEqual(["attachment-999", "attachment-2", "attachment-10000"]);
});

test("C-904: the attachments tab shows the newest first, previews or not", () => {
  render(
    <AttachmentGrid
      attachments={[
        file("attachment-999", "2026-12-01T08:00:00Z", "image/png"),
        file("attachment-10000", "2026-12-02T08:00:00Z", "text/plain"),
        file("attachment-10001", "2026-12-02T08:00:00Z", "image/png"),
        file("attachment-7", "2026-11-30T08:00:00Z", "text/plain"),
      ]}
    />,
  );
  expect(tileIds()).toEqual([
    "attachment-10001",
    "attachment-10000",
    "attachment-999",
    "attachment-7",
  ]);
});

test("C-904: superseded files are also listed newest first", () => {
  render(
    <AttachmentGrid
      attachments={[
        file("attachment-1", "2026-12-01T08:00:00Z"),
        file("attachment-2", "2026-12-02T08:00:00Z"),
        {
          ...file("attachment-3", "2026-12-03T08:00:00Z"),
          supersedes: "attachment-1",
        },
        {
          ...file("attachment-4", "2026-12-04T08:00:00Z"),
          supersedes: "attachment-2",
        },
      ]}
    />,
  );
  const old = document.querySelector("details");
  expect(old?.querySelector("summary")?.textContent).toBe("已取代的附件（2）");
  expect(tileIds(old ?? document)).toEqual(["attachment-2", "attachment-1"]);
});

test("C-904: attachments shown inside a decision keep their given order", () => {
  render(
    <DecisionAttachments
      attachments={[
        file("attachment-1", "2026-12-01T08:00:00Z", "image/png"),
        file("attachment-3", "2026-12-03T08:00:00Z", "image/png"),
        file("attachment-2", "2026-12-02T08:00:00Z", "image/png"),
      ]}
    />,
  );
  expect(tileIds()).toEqual(["attachment-1", "attachment-3", "attachment-2"]);
});
