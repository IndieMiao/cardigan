import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, expect, test } from "vitest";
import { receiveArtifact } from "./artifact-files.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cardigan-artifact-files-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** A ZIP whose central directory names `names`, after `padding` bytes of entries. */
function zip(names: readonly string[], padding: number) {
  const local = Buffer.alloc(30 + padding);
  local.writeUInt32LE(0x04034b50, 0);
  const headers = names.map((name) => {
    const header = Buffer.alloc(46 + Buffer.byteLength(name));
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE(Buffer.byteLength(name), 28);
    header.write(name, 46);
    return header;
  });
  const directory = Buffer.concat(headers);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(names.length, 8);
  end.writeUInt16LE(names.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(local.length, 16);
  return Buffer.concat([local, directory, end]);
}

const receive = (content: Buffer) =>
  receiveArtifact(
    Readable.from([content]),
    dir,
    content.length,
    createHash("sha256").update(content).digest("hex"),
    () => {},
  );

test("C-925: a streamed APK records its native ABIs from the stored file", async () => {
  const apk = zip(
    ["AndroidManifest.xml", "lib/arm64-v8a/libgodot_android.so"],
    200_000,
  );
  expect((await receive(apk)).android_abis).toEqual(["arm64-v8a"]);
  expect(
    (await receive(zip(["AndroidManifest.xml", "classes.dex"], 10)))
      .android_abis,
  ).toEqual([]);
  // Other files, ZIP or not, record nothing.
  expect(await receive(zip(["lib/x86/a.so"], 10))).not.toHaveProperty(
    "android_abis",
  );
  expect(await receive(Buffer.from("not a zip"))).not.toHaveProperty(
    "android_abis",
  );
});
