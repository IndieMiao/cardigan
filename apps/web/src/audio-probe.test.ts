/**
 * C-967: the browser reads an audio file's sample rate, channels (and a
 * wav's length) from its header before upload; nothing is decoded.
 */
import { expect, test } from "vitest";
import { audioHeader, measureAudio } from "./audio-probe.js";

const ascii = (view: Uint8Array, at: number, text: string) => {
  for (let i = 0; i < text.length; i++) view[at + i] = text.charCodeAt(i);
};

function wav(seconds: number, rate: number, channels: number, extra = 0) {
  const block = channels * 2;
  const data = Math.round(seconds * rate) * block;
  const out = new Uint8Array(44 + extra + data);
  const v = new DataView(out.buffer);
  ascii(out, 0, "RIFF");
  v.setUint32(4, 36 + extra + data, true);
  ascii(out, 8, "WAVE");
  let at = 12;
  if (extra) {
    // A LIST chunk before `fmt ` (as some editors write).
    ascii(out, at, "LIST");
    v.setUint32(at + 4, extra - 8, true);
    at += extra;
  }
  ascii(out, at, "fmt ");
  v.setUint32(at + 4, 16, true);
  v.setUint16(at + 8, 1, true);
  v.setUint16(at + 10, channels, true);
  v.setUint32(at + 12, rate, true);
  v.setUint32(at + 16, rate * block, true);
  v.setUint16(at + 20, block, true);
  v.setUint16(at + 22, 16, true);
  ascii(out, at + 24, "data");
  v.setUint32(at + 28, data, true);
  return out;
}

function ogg(packet: Uint8Array) {
  const out = new Uint8Array(28 + packet.length);
  ascii(out, 0, "OggS");
  out[26] = 1;
  out[27] = packet.length;
  out.set(packet, 28);
  return out;
}
function vorbis(rate: number, channels: number) {
  const p = new Uint8Array(30);
  p[0] = 1;
  ascii(p, 1, "vorbis");
  p[11] = channels;
  new DataView(p.buffer).setUint32(12, rate, true);
  return ogg(p);
}
function opus(channels: number) {
  const p = new Uint8Array(19);
  ascii(p, 0, "OpusHead");
  p[9] = channels;
  new DataView(p.buffer).setUint32(12, 44100, true);
  return ogg(p);
}
function mp3(header: number[], tag?: number) {
  const frame = new Uint8Array(64);
  frame.set(header);
  if (tag === undefined) return frame;
  const out = new Uint8Array(10 + tag + frame.length);
  ascii(out, 0, "ID3");
  out[3] = 4;
  out[6] = (tag >> 21) & 0x7f;
  out[7] = (tag >> 14) & 0x7f;
  out[8] = (tag >> 7) & 0x7f;
  out[9] = tag & 0x7f;
  out.set(frame, 10 + tag);
  return out;
}
const blob = (bytes: Uint8Array) => new Blob([bytes]);

test("C-967: wav states its rate, channels and length, even after other chunks", async () => {
  expect(await audioHeader(blob(wav(1.5, 22050, 1)), "audio/wav")).toEqual({
    sample_rate: 22050,
    channels: 1,
    duration_seconds: 1.5,
  });
  expect(await audioHeader(blob(wav(0.25, 48000, 2, 40)), "audio/wav")).toEqual(
    { sample_rate: 48000, channels: 2, duration_seconds: 0.25 },
  );
});

test("C-967: Ogg Vorbis and Opus state rate and channels (Opus decodes at 48 kHz)", async () => {
  expect(await audioHeader(blob(vorbis(44100, 2)), "audio/ogg")).toEqual({
    sample_rate: 44100,
    channels: 2,
  });
  expect(await audioHeader(blob(opus(1)), "audio/ogg")).toEqual({
    sample_rate: 48000,
    channels: 1,
  });
});

test("C-967: MP3 reads the first frame, after an ID3 tag of any size", async () => {
  // MPEG-1 Layer III, 128 kbit/s, 44.1 kHz, joint stereo.
  expect(
    await audioHeader(blob(mp3([0xff, 0xfb, 0x90, 0x44])), "audio/mpeg"),
  ).toEqual({ sample_rate: 44100, channels: 2 });
  // MPEG-2, 24 kHz, mono, behind a tag larger than the first read.
  expect(
    await audioHeader(
      blob(mp3([0xff, 0xf3, 0x94, 0xc4], 70 * 1024)),
      "audio/mpeg",
    ),
  ).toEqual({ sample_rate: 24000, channels: 1 });
});

test("C-967: unreadable or out-of-range headers measure nothing rather than block the upload", async () => {
  expect(await audioHeader(blob(new Uint8Array(8)), "audio/mpeg")).toEqual({});
  expect(await audioHeader(blob(new Uint8Array(40)), "audio/ogg")).toEqual({});
  // No document here: the duration comes from the wav header alone.
  expect(await measureAudio(blob(wav(2, 8000, 1)), "audio/wav")).toEqual({
    duration_seconds: 2,
    sample_rate: 8000,
    channels: 1,
  });
  // 200 channels is beyond what the server takes: left out.
  expect(await measureAudio(blob(vorbis(44100, 200)), "audio/ogg")).toEqual({
    sample_rate: 44100,
  });
});
