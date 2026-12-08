import { createRoot } from "react-dom/client";
import { App } from "../src/App.js";
import type { AttachmentView, CardDetail } from "../src/api.js";
import {
  card,
  cardDetail,
  fakeClient,
  NOW,
  timelineEntry,
} from "../src/testing/fixtures.js";
import "@fontsource-variable/inter";
import "@fontsource-variable/noto-sans-sc";
import "@fontsource-variable/jetbrains-mono";
import "../src/components/ui/theme.css";

// C-904 evidence only: one synthetic card whose attachments arrive in the
// server's text order (ORDER BY id), with upload times that disagree with it,
// two files sharing a time, one without a time and one superseded file. The
// capture script serves synthetic image bytes; no backend, database or
// production data.
Date.now = () => Date.parse(NOW);
const ago = (minutes: number) =>
  new Date(Date.parse(NOW) - minutes * 60_000).toISOString();
// [id, name, mime, size, uploaded minutes ago (null: unknown), comment]
const files: [string, string, string, number, number | null, string][] = [
  ["attachment-10000", "fix-sort.patch", "text/x-patch", 18432, 60, "C-1#3"],
  [
    "attachment-10001",
    "after-1440-light.png",
    "image/png",
    402653,
    30,
    "C-1#3",
  ],
  [
    "attachment-1000",
    "before-1440-light.png",
    "image/png",
    554803,
    180,
    "C-1#2",
  ],
  [
    "attachment-12",
    "legacy-notes.json",
    "application/json",
    2304,
    null,
    "C-1#2",
  ],
  ["attachment-997", "draft-390-dark.png", "image/png", 897024, 240, "C-1#2"],
  [
    "attachment-998",
    "overview-390-dark.png",
    "image/png",
    1008538,
    300,
    "C-1#2",
  ],
  ["attachment-999", "measurements.txt", "text/plain", 4096, 60, "C-1#3"],
];
const employee = {
  id: "E-14",
  name: "薛宝钗",
  title: "前端工程师",
  avatar: null,
};
const attachments: AttachmentView[] = files.map(
  ([id, name, mime, size, minutes, entry]) => {
    const download_path = `/api/projects/p-1/attachments/${id}`,
      inline = mime.startsWith("image/");
    return {
      id,
      original_filename: name,
      mime,
      size,
      sha256: id.replace(/\D/g, "").padStart(64, "0"),
      kind: "evidence",
      attach_to: { kind: "timeline_entry", id: entry },
      uploaded_by: "assignment:A-9",
      employee,
      uploader_role: "frontend_engineer",
      uploaded_at: minutes === null ? null : ago(minutes),
      basis: null,
      supersedes: id === "attachment-1000" ? "attachment-997" : null,
      inline,
      download_path,
      thumbnail_path: inline ? `${download_path}/thumbnail` : null,
      preview_path: inline ? `${download_path}/thumbnail` : null,
    };
  },
);
const pick = (...ids: string[]) =>
  ids.flatMap((id) => attachments.filter((a) => a.id === id));
const decision = {
  id: "Q-1",
  question: "请你确认：附件页改为最新的排在最前面",
  status: "open",
  decider: "human",
  blocking: false,
  options: [
    { key: "new", description: "最新在前", impact: "附件页按上传时间倒序" },
    { key: "old", description: "保持原样", impact: "附件页按编号文本排序" },
  ],
  recommended: "new",
  attachments: pick("attachment-998", "attachment-10001", "attachment-999"),
} as unknown as CardDetail["decisions"][number];
const detail = cardDetail({
  card: { ...card, title: "附件排序合成卡片" },
  attachments,
  decisions: [decision],
  timeline: [
    timelineEntry({
      id: "C-1#4",
      event_seq: 4,
      type: "decision_request",
      decision_id: "Q-1",
      author: "assignment:A-9",
      employee,
      body: decision.question,
      created_at: ago(20),
    }),
    timelineEntry({
      id: "C-1#3",
      event_seq: 3,
      type: "comment",
      body: "排序后的截图、补丁与测量。",
      author: "assignment:A-9",
      employee,
      created_at: ago(30),
    }),
    timelineEntry({
      id: "C-1#2",
      event_seq: 2,
      type: "comment",
      body: "改动前的截图与旧记录。",
      author: "assignment:A-9",
      employee,
      created_at: ago(180),
    }),
  ],
  counts: { timeline: 3, deliveries: 0, reviews: 0, open_decisions: 1 },
});
const client = fakeClient({
  subscribe: (_project, callbacks) => {
    callbacks.status("live");
    return () => {};
  },
  card: async () => detail,
});
const root = document.getElementById("root");
if (!root) throw new Error("Missing fixture root");
createRoot(root).render(<App client={client} />);
