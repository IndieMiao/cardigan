// @vitest-environment jsdom
/**
 * C-967: wav, ogg and mp3 in the upload rules and the comment box (measured,
 * sent inline), and played in place — with their duration — in the card's
 * attachments, comments and decisions.
 */
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { ApiError, describeError, type UploadAttachmentInput } from "../api.js";
import {
  attachmentRefKind,
  checkUpload,
  UPLOAD_ACCEPT,
  uploadMime,
  uploadProblem,
} from "../attachment-refs.js";
import { attachment, fakeClient } from "../testing/fixtures.js";
import { AttachmentList } from "./AttachmentGrid.js";
import { CommentBox } from "./CommentBox.js";
import { DecisionAttachments } from "./DecisionAttachments.js";
import { formatAudioDuration } from "./ui/audio-player.js";

vi.mock("../audio-probe.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../audio-probe.js")>()),
  measureAudio: vi.fn(async () => ({
    duration_seconds: 2.5,
    sample_rate: 44100,
    channels: 2,
  })),
}));

// C-971: the progress slider measures its thumb.
vi.stubGlobal(
  "ResizeObserver",
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
);

afterEach(() => {
  cleanup();
});

const MIB = 1024 * 1024;
const file = (name: string, type: string, size: number) =>
  ({ name, type, size }) as File;

test("C-967: wav, ogg and mp3 are accepted by type or extension within the ordinary limit", () => {
  expect(uploadMime(file("hit.wav", "audio/wav", 1))).toBe("audio/wav");
  // Firefox names wav `audio/x-wav`; the extension decides.
  expect(uploadMime(file("hit.WAV", "audio/x-wav", 1))).toBe("audio/wav");
  expect(uploadMime(file("loop.ogg", "", 1))).toBe("audio/ogg");
  expect(uploadMime(file("bgm.mp3", "audio/mpeg", 1))).toBe("audio/mpeg");
  expect(
    uploadProblem(file("bgm.mp3", "audio/mpeg", 10 * MIB)),
  ).toBeUndefined();
  expect(uploadProblem(file("bgm.mp3", "audio/mpeg", 10 * MIB + 1))).toBe(
    "超过 10 MiB",
  );
  // Audio keeps the ordinary limit, not the video one.
  expect(
    checkUpload(file("long.wav", "audio/wav", 20 * MIB), {
      maxBytes: 10 * MIB,
      videoMaxBytes: 1024 * MIB,
      video: true,
    }),
  ).toEqual({ reason: "超过 10 MiB", oversize: true });
  expect(uploadProblem(file("a.flac", "audio/flac", 10))).toBe(
    "不支持这种类型，可以上传图片、视频（mp4、mov、webm、m4v）、音频（wav、ogg、mp3）、PDF、txt/log、md、json、html、zip",
  );
  for (const accepted of ["audio/wav", ".wav", "audio/ogg", ".ogg", ".mp3"])
    expect(UPLOAD_ACCEPT.split(",")).toContain(accepted);
  expect(attachmentRefKind("audio/mpeg")).toBe("audio");
  expect(attachmentRefKind("audio/flac")).toBe("file");
  expect(
    describeError(
      new ApiError(
        400,
        "validation_failed",
        "File content is not mp3 audio; the extension or type does not match the content",
      ),
    ),
  ).toContain("文件内容与扩展名不符，不是 mp3 音频");
});

test("C-967: the comment box measures an audio file and sends it inline with its measurements", async () => {
  const uploads: UploadAttachmentInput[] = [];
  const client = fakeClient({
    addComment: async (_p, _c, input) => ({
      id: "C-1#9",
      body: input.body,
      created_at: "2026-01-01",
    }),
    uploadAttachment: async (_p, _c, input) => {
      uploads.push(input);
      return { id: `attachment-${10 + uploads.length}` };
    },
  });
  render(
    <CommentBox
      client={{ ...client, attachmentMaxBytes: () => 10 * MIB }}
      projectId="p-1"
      cardId="C-1"
    />,
  );
  const input = screen.getByLabelText("评论正文") as HTMLTextAreaElement;
  act(() => input.focus());
  fireEvent.change(
    document.querySelector('input[type="file"]') as HTMLInputElement,
    {
      target: {
        files: [new File(["RIFF"], "命中.wav", { type: "audio/wav" })],
      },
    },
  );
  fireEvent.change(input, { target: { value: "音效小样" } });
  fireEvent.click(screen.getByRole("button", { name: "发表评论" }));
  await waitFor(() => expect(uploads).toHaveLength(1));
  expect(uploads[0]).toMatchObject({
    file: btoa("RIFF"),
    mime: "audio/wav",
    original_filename: "命中.wav",
    audio: { duration_seconds: 2.5, sample_rate: 44100, channels: 2 },
  });
  expect(uploads[0]).not.toHaveProperty("upload_id");
  expect(uploads[0]).not.toHaveProperty("video");
});

const sound = (overrides: Parameters<typeof attachment>[0] = {}) =>
  attachment({
    id: "attachment-21",
    original_filename: "命中.wav",
    mime: "audio/wav",
    size: 66_000,
    inline: false,
    thumbnail_path: null,
    download_path: "/api/projects/p-1/attachments/attachment-21",
    audio: { duration_seconds: 3.4, sample_rate: 44100, channels: 1 },
    ...overrides,
  });

test("C-967: the attachment tiles play audio in place with its duration, never automatically", () => {
  render(<AttachmentList attachments={[sound()]} />);
  const tile = document.querySelector(
    '[data-ui="attachment-tile"]',
  ) as HTMLElement;
  expect(tile.dataset.kind).toBe("media");
  // C-971: own controls; the element underneath has none.
  expect(screen.getByRole("button", { name: "播放 命中.wav" })).toBeTruthy();
  const player = tile.querySelector("audio") as HTMLAudioElement;
  expect(player.getAttribute("src")).toBe(
    "/api/projects/p-1/attachments/attachment-21",
  );
  expect(player.hasAttribute("controls")).toBe(false);
  expect(player.hasAttribute("autoplay")).toBe(false);
  expect(player.getAttribute("preload")).toBe("metadata");
  expect(tile.querySelector(".ui-audio-player-time")?.textContent).toBe(
    "0.0 / 3.4 秒",
  );
});

test("C-967: without a recorded duration the tile shows the player's own once read", () => {
  render(<AttachmentList attachments={[sound({ audio: {} })]} />);
  expect(document.querySelector(".ui-audio-player-time")?.textContent).toBe(
    "0.0 秒",
  );
  const player = document.querySelector("audio") as HTMLAudioElement;
  Object.defineProperty(player, "duration", { value: 65.2 });
  fireEvent.loadedMetadata(player);
  expect(document.querySelector(".ui-audio-player-time")?.textContent).toBe(
    "0:00 / 1:05",
  );
});

test("C-967: a decision's audio attachment plays in place too; other files are unchanged", () => {
  render(
    <DecisionAttachments
      attachments={[
        sound(),
        attachment({
          id: "attachment-22",
          original_filename: "说明.pdf",
          mime: "application/pdf",
          inline: false,
          thumbnail_path: null,
        }),
      ]}
    />,
  );
  const list = screen.getByRole("list", { name: "拍板附件" });
  expect(list.querySelectorAll("audio")).toHaveLength(1);
  expect(
    within(list).getByRole("button", { name: "播放 命中.wav" }),
  ).toBeTruthy();
  expect(list.textContent).toContain("PDF");
});

test("C-967: short sounds show tenths of a second, longer ones minutes", () => {
  expect(formatAudioDuration(0.23)).toBe("0.2 秒");
  expect(formatAudioDuration(0.6)).toBe("0.6 秒");
  expect(formatAudioDuration(9.94)).toBe("9.9 秒");
  expect(formatAudioDuration(9.96)).toBe("0:10");
  expect(formatAudioDuration(65.2)).toBe("1:05");
  expect(formatAudioDuration(3725)).toBe("1:02:05");
});
