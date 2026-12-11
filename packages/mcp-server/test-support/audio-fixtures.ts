/**
 * C-967: small but well-formed audio files for tests — a PCM WAV a browser
 * can play, and the first page of an Ogg Vorbis / Opus stream and an MP3
 * (ID3 tag plus frame header) with the fields an uploader reads.
 */

/** A PCM WAV of silence with a 16-bit `fmt ` chunk. */
export function wavBytes(
  seconds = 1,
  sampleRate = 44100,
  channels = 2,
  bitsPerSample = 16,
): Buffer {
  const blockAlign = channels * (bitsPerSample / 8);
  const data = Math.round(seconds * sampleRate) * blockAlign;
  const out = Buffer.alloc(44 + data);
  out.write("RIFF", 0, "latin1");
  out.writeUInt32LE(36 + data, 4);
  out.write("WAVE", 8, "latin1");
  out.write("fmt ", 12, "latin1");
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(channels, 22);
  out.writeUInt32LE(sampleRate, 24);
  out.writeUInt32LE(sampleRate * blockAlign, 28);
  out.writeUInt16LE(blockAlign, 32);
  out.writeUInt16LE(bitsPerSample, 34);
  out.write("data", 36, "latin1");
  out.writeUInt32LE(data, 40);
  return out;
}

/** An Ogg page whose single packet is `packet`. */
function oggPage(packet: Buffer): Buffer {
  const header = Buffer.alloc(27);
  header.write("OggS", 0, "latin1");
  header[5] = 0x02; // beginning of stream
  header[26] = 1; // one segment
  return Buffer.concat([header, Buffer.from([packet.length]), packet]);
}

/** The first page of an Ogg Vorbis stream (identification header). */
export function oggVorbisBytes(sampleRate = 44100, channels = 2): Buffer {
  const packet = Buffer.alloc(30);
  packet[0] = 0x01;
  packet.write("vorbis", 1, "latin1");
  packet.writeUInt32LE(0, 7);
  packet[11] = channels;
  packet.writeUInt32LE(sampleRate, 12);
  packet[29] = 1;
  return oggPage(packet);
}

/** The first page of an Ogg Opus stream (`OpusHead`). */
export function oggOpusBytes(inputRate = 48000, channels = 1): Buffer {
  const packet = Buffer.alloc(19);
  packet.write("OpusHead", 0, "latin1");
  packet[8] = 1;
  packet[9] = channels;
  packet.writeUInt32LE(inputRate, 12);
  return oggPage(packet);
}

/**
 * An MPEG-1 Layer III frame header at 128 kbit/s — after an ID3v2 tag of
 * `tag` bytes when `tag` is given. `rate` is 44100, 48000 or 32000.
 */
export function mp3Bytes(
  rate: 44100 | 48000 | 32000 = 44100,
  mono = false,
  tag?: number,
): Buffer {
  const frame = Buffer.alloc(417);
  frame[0] = 0xff;
  frame[1] = 0xfb;
  frame[2] = 0x90 | ({ 44100: 0, 48000: 1, 32000: 2 }[rate] << 2);
  frame[3] = mono ? 0xc4 : 0x44;
  if (tag === undefined) return frame;
  const id3 = Buffer.alloc(10 + tag);
  id3.write("ID3", 0, "latin1");
  id3[3] = 4;
  // Syncsafe size: 7 bits per byte.
  id3[6] = (tag >> 21) & 0x7f;
  id3[7] = (tag >> 14) & 0x7f;
  id3[8] = (tag >> 7) & 0x7f;
  id3[9] = tag & 0x7f;
  return Buffer.concat([id3, frame]);
}
