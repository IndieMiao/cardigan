/**
 * C-967: what the uploader's browser measures about an audio file before it
 * is sent — the sample rate and channels its header states (wav `fmt `,
 * the Ogg Vorbis / Opus identification header, the first MP3 frame) and the
 * duration an `<audio>` element reads. The host stores these with the
 * attachment and never decodes the audio itself.
 */
export interface AudioMeasurements {
  readonly duration_seconds?: number;
  readonly sample_rate?: number;
  readonly channels?: number;
}

/** The server's bounds (domain `audioMetadata`). */
const MAX_SECONDS = 7 * 24 * 60 * 60;
const MAX_SAMPLE_RATE = 768_000;
const MAX_CHANNELS = 64;

/** Enough for the headers of ordinary files; a larger ID3 tag is skipped. */
const HEAD_BYTES = 64 * 1024;

async function bytes(file: Blob, start: number, end: number) {
  return new Uint8Array(await file.slice(start, end).arrayBuffer());
}
const text = (b: Uint8Array, i: number, n: number) =>
  String.fromCharCode(...b.subarray(i, i + n));
const u16le = (b: Uint8Array, i: number) =>
  (b[i] ?? 0) | ((b[i + 1] ?? 0) << 8);
const u32le = (b: Uint8Array, i: number) =>
  (u16le(b, i) + (u16le(b, i + 2) << 16)) >>> 0;

interface Header {
  readonly sample_rate?: number;
  readonly channels?: number;
  /** Only wav states its length in the header. */
  readonly duration_seconds?: number;
}

/** RIFF chunks from offset 12: `fmt ` gives the format, `data` the length. */
function wavHeader(b: Uint8Array): Header {
  let rate: number | undefined;
  let channels: number | undefined;
  let byteRate: number | undefined;
  let data: number | undefined;
  for (let i = 12; i + 8 <= b.length; ) {
    const id = text(b, i, 4);
    const size = u32le(b, i + 4);
    if (id === "fmt " && i + 24 <= b.length) {
      channels = u16le(b, i + 10);
      rate = u32le(b, i + 12);
      byteRate = u32le(b, i + 16);
    }
    if (id === "data") {
      data = size;
      break;
    }
    i += 8 + size + (size % 2);
  }
  return {
    ...(rate ? { sample_rate: rate } : {}),
    ...(channels ? { channels } : {}),
    ...(byteRate && data !== undefined && data !== 0xffffffff
      ? { duration_seconds: data / byteRate }
      : {}),
  };
}

/** The first Ogg page's packet: Vorbis or Opus identification header. */
function oggHeader(b: Uint8Array): Header {
  const segments = b[26] ?? 0;
  const p = 27 + segments;
  if (b[p] === 0x01 && text(b, p + 1, 6) === "vorbis") {
    const channels = b[p + 11] ?? 0;
    const rate = u32le(b, p + 12);
    return {
      ...(rate ? { sample_rate: rate } : {}),
      ...(channels ? { channels } : {}),
    };
  }
  if (text(b, p, 8) === "OpusHead") {
    const channels = b[p + 9] ?? 0;
    // Opus always decodes at 48 kHz; the header's rate is the original's.
    return { sample_rate: 48000, ...(channels ? { channels } : {}) };
  }
  return {};
}

const MPEG_RATES: Readonly<Record<number, readonly number[]>> = {
  3: [44100, 48000, 32000],
  2: [22050, 24000, 16000],
  0: [11025, 12000, 8000],
};

/** The first MPEG audio frame header at or after `from`. */
function mp3Header(b: Uint8Array, from: number): Header {
  for (let i = from; i + 4 <= b.length; i++) {
    const b1 = b[i + 1] ?? 0;
    const b2 = b[i + 2] ?? 0;
    if (b[i] !== 0xff || (b1 & 0xe0) !== 0xe0) continue;
    const version = (b1 >> 3) & 0x03;
    const layer = (b1 >> 1) & 0x03;
    const bitrate = b2 >> 4;
    const rateIndex = (b2 >> 2) & 0x03;
    if (version === 1 || layer === 0 || bitrate === 15 || rateIndex === 3)
      continue;
    const rate = MPEG_RATES[version]?.[rateIndex];
    const mode = (b[i + 3] ?? 0) >> 6;
    return {
      ...(rate ? { sample_rate: rate } : {}),
      channels: mode === 3 ? 1 : 2,
    };
  }
  return {};
}

/** The header facts of a wav, ogg or mp3 file; empty when unreadable. */
export async function audioHeader(file: Blob, mime: string): Promise<Header> {
  try {
    const head = await bytes(file, 0, HEAD_BYTES);
    const type = mime.toLowerCase().split(";")[0]?.trim();
    if (type === "audio/wav") return wavHeader(head);
    if (type === "audio/ogg") return oggHeader(head);
    if (type === "audio/mpeg") {
      if (text(head, 0, 3) !== "ID3") return mp3Header(head, 0);
      // ID3v2: syncsafe size after the 10-byte header, plus a footer flag.
      const size =
        ((head[6] ?? 0) << 21) |
        ((head[7] ?? 0) << 14) |
        ((head[8] ?? 0) << 7) |
        (head[9] ?? 0);
      const start = 10 + size + ((head[5] ?? 0) & 0x10 ? 10 : 0);
      return start + 4 <= head.length
        ? mp3Header(head, start)
        : mp3Header(await bytes(file, start, start + HEAD_BYTES), 0);
    }
  } catch {
    // An unreadable file is sent without measurements.
  }
  return {};
}

const loadedMetadata = (element: HTMLAudioElement, ms: number) =>
  new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => done(new Error("timeout")), ms);
    const done = (error?: Error) => {
      clearTimeout(timer);
      element.removeEventListener("loadedmetadata", onOk);
      element.removeEventListener("error", onError);
      if (error) reject(error);
      else resolve();
    };
    const onOk = () => done();
    const onError = () => done(new Error("error"));
    element.addEventListener("loadedmetadata", onOk);
    element.addEventListener("error", onError);
  });

/** The duration an `<audio>` element reads; undefined when it cannot. */
async function elementDuration(
  file: Blob,
  timeoutMs: number,
): Promise<number | undefined> {
  if (
    typeof document === "undefined" ||
    typeof URL.createObjectURL !== "function"
  )
    return undefined;
  const url = URL.createObjectURL(file);
  const element = document.createElement("audio");
  try {
    element.preload = "metadata";
    element.src = url;
    await loadedMetadata(element, timeoutMs);
    return Number.isFinite(element.duration) ? element.duration : undefined;
  } catch {
    return undefined;
  } finally {
    element.removeAttribute("src");
    URL.revokeObjectURL(url);
  }
}

/**
 * Measure an audio file before upload. Fields the browser cannot read are
 * left out; the upload goes ahead either way.
 */
export async function measureAudio(
  file: Blob,
  mime: string,
  timeoutMs = 10_000,
): Promise<AudioMeasurements> {
  const header = await audioHeader(file, mime);
  const duration =
    (await elementDuration(file, timeoutMs)) ?? header.duration_seconds;
  // Only values the server accepts; a damaged header must not block the
  // upload itself.
  const within = (value: number | undefined, max: number) =>
    value !== undefined && Number.isFinite(value) && value >= 0 && value <= max;
  const integer = (value: number | undefined, max: number) =>
    within(value, max) && Number.isInteger(value) && (value as number) > 0;
  return {
    ...(duration !== undefined && within(duration, MAX_SECONDS)
      ? { duration_seconds: Math.round(duration * 1000) / 1000 }
      : {}),
    ...(integer(header.sample_rate, MAX_SAMPLE_RATE)
      ? { sample_rate: header.sample_rate }
      : {}),
    ...(integer(header.channels, MAX_CHANNELS)
      ? { channels: header.channels }
      : {}),
  };
}
