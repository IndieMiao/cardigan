import { createRoot } from "react-dom/client";
import { App } from "../src/App.js";
import type {
  AttachmentView,
  CardDetail,
  NeedsDecision,
  NeedsPage,
} from "../src/api.js";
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

// C-971 evidence only (from the C-967 fixture): one synthetic card with
// three sound effects (wav, ogg and an mp3 without recorded measurements), a
// screenshot and a PDF on two comments, a fourth sound uploaded on its own (a
// timeline system line), an open decision naming two sounds and the
// screenshot, and the same decision in Needs You. The capture script serves
// synthetic bytes for these paths; no backend, database or production data.
Date.now = () => Date.parse(NOW);
const uploaded = new Date(Date.parse(NOW) - 2 * 3600_000).toISOString();
type File = [string, string, string, number, string, AttachmentView["audio"]?];
const files: File[] = [
  [
    "F-1",
    "sfx-hit-melee-01.wav",
    "audio/wav",
    52_964,
    "近战命中，0.6 秒，单声道",
    { duration_seconds: 0.6, sample_rate: 44100, channels: 1 },
  ],
  [
    "F-2",
    "bgm-forest-loop-long-name-for-ellipsis.ogg",
    "audio/ogg",
    196_412,
    "森林背景循环，12 秒，首尾可无缝衔接",
    { duration_seconds: 12, sample_rate: 48000, channels: 2 },
  ],
  ["F-3", "ui-click.mp3", "audio/mpeg", 9_613, "", {}],
  ["F-4", "音效触发位置.png", "image/png", 402_653, "触发位置截图"],
  ["F-5", "音效清单.pdf", "application/pdf", 88_064, "清单与命名规则"],
  [
    "F-6",
    "sfx-coin-pickup.wav",
    "audio/wav",
    105_884,
    "",
    { duration_seconds: 1.2, sample_rate: 44100, channels: 1 },
  ],
];
const employee = {
  id: "E-9",
  name: "示例音效设计",
  title: "音效设计",
  avatar: null,
};
const attachments: AttachmentView[] = files.map(
  ([id, name, mime, size, note, audio]) => {
    const download_path = `/api/projects/p-1/attachments/${id}`,
      inline = mime.startsWith("image/");
    return {
      id,
      original_filename: name,
      ...(note ? { note } : {}),
      mime,
      size,
      sha256: id.slice(2).padStart(64, "0"),
      kind: "evidence",
      attach_to:
        id === "F-6"
          ? { kind: "card", id: "C-1" }
          : {
              kind: "timeline_entry",
              id: ["F-1", "F-2", "F-4"].includes(id) ? "C-1#3" : "C-1#2",
            },
      uploaded_by: "assignment:A-9",
      employee,
      uploader_role: "sound_designer",
      uploaded_at: uploaded,
      basis: null,
      supersedes: null,
      inline,
      download_path,
      thumbnail_path: inline ? `${download_path}/thumbnail` : null,
      preview_path: inline ? `${download_path}/thumbnail` : null,
      ...(audio ? { audio } : {}),
    };
  },
);
const pick = (...ids: string[]) =>
  attachments.filter((a) => ids.includes(a.id));
const question = "请你确认：近战命中音效用第一版小样";
const decision = {
  id: "Q-1",
  question,
  status: "open",
  decider: "human",
  blocking: false,
  options: [
    { key: "a", description: "用第一版", impact: "直接接入战斗" },
    { key: "b", description: "再出一版", impact: "多等一天" },
  ],
  recommended: "a",
  attachments: pick("F-1", "F-2", "F-4"),
} as unknown as CardDetail["decisions"][number];
const detail = cardDetail({
  card: { ...card, title: "音效附件合成卡片" },
  attachments,
  decisions: [decision],
  timeline: [
    timelineEntry({
      id: "C-1#5",
      event_seq: 5,
      type: "system",
      event_type: "attachment_uploaded",
      attachment_id: "F-6",
      author: "assignment:A-9",
      employee,
      body: "Attached F-6",
      created_at: uploaded,
    }),
    timelineEntry({
      id: "C-1#4",
      event_seq: 4,
      type: "decision_request",
      decision_id: "Q-1",
      author: "assignment:A-9",
      employee,
      body: question,
      created_at: uploaded,
    }),
    timelineEntry({
      id: "C-1#3",
      event_seq: 3,
      type: "comment",
      body: "命中与背景循环小样，附触发位置截图。",
      author: "assignment:A-9",
      employee,
      created_at: uploaded,
    }),
    timelineEntry({
      id: "C-1#2",
      event_seq: 2,
      type: "comment",
      body: "界面点击音和音效清单。",
      author: "assignment:A-9",
      employee,
      created_at: uploaded,
    }),
  ],
  counts: { timeline: 4, deliveries: 1, reviews: 0, open_decisions: 1 },
});
const needsDecision = {
  employee,
  author_role: "sound_designer",
  author_display: employee.name,
  id: "Q-1",
  question,
  context: "两版都按音频规范导出，区别在于尾音长度。",
  why: "等待拍板",
  status: "open",
  blocking: false,
  decider: "human",
  card_id: "C-1",
  affected_cards: ["C-1"],
  options: decision.options,
  recommended: "a",
  waited_ms: 25 * 60_000,
  trigger: null,
  category: "general",
  assignment_id: null,
  related_cards: [{ id: "C-1", title: "音效附件合成卡片" }],
  merge_confirmation: null,
  attachments: pick("F-1", "F-2", "F-4"),
} as unknown as NeedsDecision;
const needs = {
  decisions: [needsDecision],
  human_actions: [],
  incidents: [],
  pm_held_merges: [],
  attention: [],
  later: [],
  notices: [],
  notices_next_cursor: null,
} as unknown as NeedsPage;
const client = fakeClient({
  subscribe: (_project, callbacks) => {
    callbacks.status("live");
    return () => {};
  },
  card: async () => detail,
  needsYou: async () => needs,
});
const root = document.getElementById("root");
if (!root) throw new Error("Missing fixture root");
createRoot(root).render(<App client={client} />);
