/**
 * C-925 contract: an APK's native ABIs come from the `lib/<abi>/` entries of
 * its ZIP central directory, in memory or through a stored-file reader.
 */
import { expect, test } from "vitest";
import {
  apkNativeAbis,
  packageMachineArchs,
  readApkNativeAbis,
  ZIP_TAIL_BYTES,
} from "./android-package.js";
import { zipWith } from "./commands/test-fixtures.js";

const apk = (...libs: string[]) =>
  zipWith([
    "AndroidManifest.xml",
    "classes.dex",
    "assets/main.pck",
    ...libs,
    "res/raw/lib/x86/not-a-lib.txt",
  ]);

test("arm64-only, multi-ABI and no-native APKs", () => {
  expect(
    apkNativeAbis(
      apk(
        "lib/arm64-v8a/libgodot_android.so",
        "lib/arm64-v8a/libc++_shared.so",
      ),
    ),
  ).toEqual(["arm64-v8a"]);
  expect(
    apkNativeAbis(
      apk(
        "lib/x86_64/libgodot_android.so",
        "lib/arm64-v8a/libgodot_android.so",
        "lib/armeabi-v7a/libgodot_android.so",
      ),
    ),
  ).toEqual(["arm64-v8a", "armeabi-v7a", "x86_64"]);
  expect(apkNativeAbis(apk())).toEqual([]);
  // A directory entry alone ships no library.
  expect(apkNativeAbis(apk("lib/x86/"))).toEqual([]);
});

test("other files are not APKs", () => {
  expect(apkNativeAbis(zipWith(["lib/arm64-v8a/a.so"]))).toBeUndefined();
  expect(apkNativeAbis(new TextEncoder().encode("hello"))).toBeUndefined();
  expect(apkNativeAbis(new Uint8Array())).toBeUndefined();
  // A truncated central directory is not trusted.
  const whole = apk("lib/arm64-v8a/a.so");
  const broken = whole.slice();
  broken[30] = 0;
  expect(apkNativeAbis(broken)).toBeUndefined();
});

test("an archive comment after the end record is allowed", () => {
  expect(
    apkNativeAbis(
      zipWith(["AndroidManifest.xml", "lib/arm64-v8a/a.so"], {
        comment: "signed",
      }),
    ),
  ).toEqual(["arm64-v8a"]);
});

test("a stored file is read through its tail and central directory only", async () => {
  // A central directory larger than the tail: it is read on its own.
  const assets = Array.from(
    { length: 1000 },
    (_, i) => `assets/${"x".repeat(100)}${i}.png`,
  );
  const big = zipWith(
    ["AndroidManifest.xml", ...assets, "lib/arm64-v8a/libgodot_android.so"],
    { padding: 3 * ZIP_TAIL_BYTES },
  );
  const reads: [number, number][] = [];
  const abis = await readApkNativeAbis(big.length, async (at, length) => {
    reads.push([at, length]);
    return big.subarray(at, at + length);
  });
  expect(abis).toEqual(["arm64-v8a"]);
  expect(reads).toEqual([
    [big.length - ZIP_TAIL_BYTES, ZIP_TAIL_BYTES],
    [3 * ZIP_TAIL_BYTES + 30, expect.any(Number)],
  ]);
  // Small files are read once.
  const small = apk("lib/x86_64/a.so");
  let count = 0;
  expect(
    await readApkNativeAbis(small.length, async (at, length) => {
      count++;
      return small.subarray(at, at + length);
    }),
  ).toEqual(["x86_64"]);
  expect(count).toBe(1);
});

test("ABIs map to the machine architecture whose emulator runs them", () => {
  expect(packageMachineArchs(["arm64-v8a"])).toEqual(new Set(["arm64"]));
  expect(packageMachineArchs(["arm64-v8a", "armeabi-v7a"])).toEqual(
    new Set(["arm64"]),
  );
  expect(packageMachineArchs(["arm64-v8a", "x86_64"])).toEqual(
    new Set(["arm64", "x64"]),
  );
  expect(packageMachineArchs([])).toBeUndefined();
});
