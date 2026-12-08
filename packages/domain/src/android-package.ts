/**
 * C-925: the native ABIs an Android package (APK) carries, read from the
 * `lib/<abi>/` entries of its ZIP central directory. No aapt2 and no IO here
 * (§20.2): callers hand in bytes, or a reader for a stored file.
 *
 * `undefined` means "not an APK" (no ZIP central directory, or no
 * `AndroidManifest.xml` at its root); an empty list is an APK without native
 * libraries, which installs on any architecture.
 */

/** The capability of an Android emulator the machine itself hosts. */
export const ANDROID_EMULATOR = "android.emulator";

/** End of central directory record without comment. */
const EOCD_BYTES = 22;
/** The EOCD record may be followed by a comment of at most 0xffff bytes. */
export const ZIP_TAIL_BYTES = EOCD_BYTES + 0xffff;
/** A central directory beyond this is not read (APKs list far fewer entries). */
export const MAX_ZIP_CENTRAL_DIRECTORY_BYTES = 16 * 1024 * 1024;
const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_HEADER_SIGNATURE = 0x02014b50;
const CENTRAL_HEADER_BYTES = 46;
const ABI_NAME = /^[a-z0-9_-]{1,32}$/u;

const u16 = (b: Uint8Array, at: number) =>
  (b[at] as number) | ((b[at + 1] as number) << 8);
const u32 = (b: Uint8Array, at: number) => u16(b, at) + u16(b, at + 2) * 65536;

export interface ZipCentralDirectory {
  readonly offset: number;
  readonly size: number;
}

/**
 * Where the central directory of a ZIP file of `fileSize` bytes lies, from
 * its last `min(fileSize, ZIP_TAIL_BYTES)` bytes. ZIP64 archives and
 * directories larger than `MAX_ZIP_CENTRAL_DIRECTORY_BYTES` are not read.
 */
export function zipCentralDirectory(
  tail: Uint8Array,
  fileSize: number,
): ZipCentralDirectory | undefined {
  if (tail.length < EOCD_BYTES || tail.length > fileSize) return undefined;
  const tailStart = fileSize - tail.length;
  for (let i = tail.length - EOCD_BYTES; i >= 0; i--) {
    if (u32(tail, i) !== EOCD_SIGNATURE) continue;
    // The record's comment must end exactly at the end of the file.
    if (i + EOCD_BYTES + u16(tail, i + 20) !== tail.length) continue;
    const size = u32(tail, i + 12),
      offset = u32(tail, i + 16);
    if (size === 0xffffffff || offset === 0xffffffff) return undefined;
    if (size > MAX_ZIP_CENTRAL_DIRECTORY_BYTES || offset + size > tailStart + i)
      return undefined;
    return { offset, size };
  }
  return undefined;
}

/** The ABIs of an APK's central directory; see the module comment. */
export function apkAbisFromCentralDirectory(
  directory: Uint8Array,
): readonly string[] | undefined {
  const abis = new Set<string>();
  let manifest = false;
  let at = 0;
  while (at + CENTRAL_HEADER_BYTES <= directory.length) {
    if (u32(directory, at) !== CENTRAL_HEADER_SIGNATURE) return undefined;
    const nameLength = u16(directory, at + 28),
      next =
        at +
        CENTRAL_HEADER_BYTES +
        nameLength +
        u16(directory, at + 30) +
        u16(directory, at + 32);
    if (next > directory.length) return undefined;
    // Only ASCII names matter here; other bytes cannot match either pattern.
    const name = String.fromCharCode(
      ...directory.subarray(
        at + CENTRAL_HEADER_BYTES,
        at + CENTRAL_HEADER_BYTES + nameLength,
      ),
    );
    if (name === "AndroidManifest.xml") manifest = true;
    const lib = /^lib\/([^/]+)\/[^/]/u.exec(name);
    if (lib && !name.endsWith("/") && ABI_NAME.test(lib[1] as string))
      abis.add(lib[1] as string);
    at = next;
  }
  return manifest ? [...abis].sort() : undefined;
}

/** The ABIs of an APK held in memory; see the module comment. */
export function apkNativeAbis(
  content: Uint8Array,
): readonly string[] | undefined {
  const tail = content.subarray(Math.max(0, content.length - ZIP_TAIL_BYTES));
  const cd = zipCentralDirectory(tail, content.length);
  return cd
    ? apkAbisFromCentralDirectory(
        content.subarray(cd.offset, cd.offset + cd.size),
      )
    : undefined;
}

/**
 * The ABIs of a stored APK of `size` bytes. `read(position, length)` returns
 * the file's bytes there (the adapter's IO); at most the tail and the central
 * directory are read.
 */
export async function readApkNativeAbis(
  size: number,
  read: (position: number, length: number) => Promise<Uint8Array>,
): Promise<readonly string[] | undefined> {
  if (!Number.isSafeInteger(size) || size < EOCD_BYTES) return undefined;
  const length = Math.min(size, ZIP_TAIL_BYTES);
  const tail = await read(size - length, length);
  if (tail.length !== length) return undefined;
  const cd = zipCentralDirectory(tail, size);
  if (!cd) return undefined;
  const directory =
    cd.offset >= size - length
      ? tail.subarray(
          cd.offset - (size - length),
          cd.offset - (size - length) + cd.size,
        )
      : await read(cd.offset, cd.size);
  return directory.length === cd.size
    ? apkAbisFromCentralDirectory(directory)
    : undefined;
}

/**
 * The machine architecture (`Machine.arch`) whose emulator runs an ABI.
 * 32-bit ABIs run on the 64-bit emulator of the same family.
 */
export const ABI_MACHINE_ARCH: Readonly<Record<string, string>> = Object.freeze(
  {
    "arm64-v8a": "arm64",
    "armeabi-v7a": "arm64",
    armeabi: "arm64",
    x86_64: "x64",
    x86: "x64",
  },
);

/**
 * The machine architectures whose emulator can install a package with these
 * ABIs: `undefined` when it has no native library (any machine will do).
 */
export function packageMachineArchs(
  abis: readonly string[],
): ReadonlySet<string> | undefined {
  if (!abis.length) return undefined;
  return new Set(
    abis.flatMap((abi) =>
      Object.hasOwn(ABI_MACHINE_ARCH, abi)
        ? [ABI_MACHINE_ARCH[abi] as string]
        : [],
    ),
  );
}
