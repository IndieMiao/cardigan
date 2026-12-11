import { AUDIO_EXTENSIONS, isAudioMimeType } from "@cardigan/domain";
import { ToolError } from "./errors.js";

/**
 * C-967: the audio types every upload path accepts (wav, ogg, mp3). The
 * table lives in the domain so the Workbench offers the same list.
 */
export { AUDIO_EXTENSIONS };
export const isAudioMime = isAudioMimeType;

/** Bytes `sniffAudio` needs; a shorter file is judged by what it has. */
export const AUDIO_SNIFF_BYTES = 16;

const ascii = (bytes: Uint8Array, start: number, end: number) =>
  String.fromCharCode(...bytes.subarray(start, end));

/**
 * The format the first bytes show: `wav` for RIFF (or RF64) WAVE, `ogg` for
 * an Ogg page, `mp3` for an ID3 tag or an MPEG audio frame header. Anything
 * else is undefined. Nothing past the header is read or decoded.
 */
export function sniffAudio(
  head: Uint8Array,
): "wav" | "ogg" | "mp3" | undefined {
  if (
    head.length >= 12 &&
    ["RIFF", "RF64"].includes(ascii(head, 0, 4)) &&
    ascii(head, 8, 12) === "WAVE"
  )
    return "wav";
  if (head.length >= 4 && ascii(head, 0, 4) === "OggS") return "ogg";
  if (head.length >= 3 && ascii(head, 0, 3) === "ID3") return "mp3";
  if (head.length >= 3) {
    const [a = 0, b = 0, c = 0] = head;
    // Frame sync, then no reserved version, layer, bitrate or sample rate.
    if (
      a === 0xff &&
      (b & 0xe0) === 0xe0 &&
      (b & 0x18) !== 0x08 &&
      (b & 0x06) !== 0 &&
      (c & 0xf0) !== 0xf0 &&
      (c & 0x0c) !== 0x0c
    )
      return "mp3";
  }
  return undefined;
}

/**
 * Refuse an audio file whose content is not the claimed type. Other types
 * pass unchanged.
 */
export function checkAudioContent(mime: string, head: Uint8Array): void {
  const type = (mime.split(";")[0] ?? "").trim().toLowerCase();
  if (!isAudioMime(type)) return;
  const expected = AUDIO_EXTENSIONS[type];
  if (sniffAudio(head) !== expected)
    throw ToolError.validation(
      `File content is not ${expected} audio; the extension or type does not match the content`,
    );
}
