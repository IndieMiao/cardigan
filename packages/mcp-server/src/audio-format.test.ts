import { expect, test } from "vitest";
import {
  mp3Bytes,
  oggOpusBytes,
  oggVorbisBytes,
  wavBytes,
} from "../test-support/audio-fixtures.js";
import { VIDEO_HEADS } from "../test-support/video-fixtures.js";
import {
  ATTACHMENT_EXTENSIONS,
  attachmentMimeForExtension,
} from "./attachments.js";
import { checkAudioContent, sniffAudio } from "./audio-format.js";

test("C-967: the first bytes name wav, ogg and mp3 (tagged or a bare frame)", () => {
  expect(sniffAudio(wavBytes(0.01))).toBe("wav");
  const rf64 = wavBytes(0.01);
  rf64.write("RF64", 0, "latin1");
  expect(sniffAudio(rf64)).toBe("wav");
  expect(sniffAudio(oggVorbisBytes())).toBe("ogg");
  expect(sniffAudio(oggOpusBytes())).toBe("ogg");
  expect(sniffAudio(mp3Bytes(44100, false, 20))).toBe("mp3");
  expect(sniffAudio(mp3Bytes(48000, true))).toBe("mp3");
  // RIFF that is not WAVE (AVI), a reserved MPEG layer, and other files.
  const avi = wavBytes(0.01);
  avi.write("AVI ", 8, "latin1");
  expect(sniffAudio(avi)).toBeUndefined();
  const reserved = mp3Bytes();
  reserved[1] = 0xf9;
  expect(sniffAudio(reserved)).toBeUndefined();
  for (const head of [
    VIDEO_HEADS.png,
    VIDEO_HEADS.mp4,
    VIDEO_HEADS.webm,
    Buffer.from("ID"),
    Buffer.alloc(0),
  ])
    expect(sniffAudio(head)).toBeUndefined();
});

test("C-967: content must match the claimed audio type; other types pass unchanged", () => {
  expect(() => checkAudioContent("audio/wav", wavBytes(0.01))).not.toThrow();
  expect(() => checkAudioContent("audio/ogg", oggOpusBytes())).not.toThrow();
  expect(() => checkAudioContent("AUDIO/MPEG", mp3Bytes())).not.toThrow();
  for (const [mime, content, name] of [
    ["audio/wav", mp3Bytes(), "wav"],
    ["audio/ogg", wavBytes(0.01), "ogg"],
    ["audio/mpeg", oggVorbisBytes(), "mp3"],
    ["audio/mpeg", VIDEO_HEADS.png, "mp3"],
  ] as const)
    expect(() => checkAudioContent(mime, content)).toThrow(
      `File content is not ${name} audio; the extension or type does not match the content`,
    );
  expect(() => checkAudioContent("image/png", mp3Bytes())).not.toThrow();
});

test("C-967: wav, ogg and mp3 join the attachment types; the others are unchanged", () => {
  expect(attachmentMimeForExtension(".WAV")).toBe("audio/wav");
  expect(attachmentMimeForExtension("ogg")).toBe("audio/ogg");
  expect(attachmentMimeForExtension("mp3")).toBe("audio/mpeg");
  expect(attachmentMimeForExtension("flac")).toBeUndefined();
  expect(Object.keys(ATTACHMENT_EXTENSIONS)).toEqual([
    "image/png",
    "image/jpeg",
    "image/gif",
    "image/webp",
    "image/avif",
    "image/svg+xml",
    "text/html",
    "text/markdown",
    "text/plain",
    "application/json",
    "application/pdf",
    "application/zip",
    "video/mp4",
    "video/quicktime",
    "video/webm",
    "video/x-m4v",
    "audio/wav",
    "audio/ogg",
    "audio/mpeg",
  ]);
});
