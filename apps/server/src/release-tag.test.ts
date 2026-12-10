import { execFile } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, test } from "vitest";
import { publicationTarget } from "./publication-target.js";
import {
  centralReleaseTagger,
  parseReleaseTagArgs,
  releaseTagMessage,
} from "./release-tag.js";

const exec = promisify(execFile);
const git = async (cwd: string, ...args: string[]) =>
  (
    await exec("git", [
      "-C",
      cwd,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      ...args,
    ])
  ).stdout.trim();

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});

const target = {
  type: "aliyun-oss",
  credential_file: "publish/fixture/aliyun-config.json",
  profile: "fixture",
  bucket: "fixture-test",
  region: "us-west-1",
  origin: "https://download.example.invalid",
  prefix_template: "fixture/test/<version>-<sha12>/",
  package_name: "org.example.test",
  test_certificate_sha256: "b".repeat(64),
  ossutil: "/tools/ossutil",
  apksigner: "/tools/apksigner",
  apkanalyzer: "/tools/apkanalyzer",
};
const release = {
  version: "0.4.12",
  versionCode: 412,
  sha256: "a".repeat(64),
  url: "https://download.example.invalid/fixture/test/0.4.12-aaaaaaaaaaaa/app.apk",
  decision_id: "Q-7",
};

async function setup(config: Record<string, unknown> = target) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "release-tag-")));
  roots.push(root);
  const configRoot = join(root, "config"),
    dataDir = join(root, "data"),
    source = join(root, "source"),
    repository = join(dataDir, "central", "fixture.git");
  await mkdir(configRoot, { mode: 0o700 });
  await writeFile(
    join(configRoot, "publish-targets.json"),
    JSON.stringify({ fixture: config }),
    { mode: 0o600 },
  );
  await mkdir(join(dataDir, "central"), { recursive: true, mode: 0o700 });
  await exec("git", ["init", "-q", "-b", "main", source]);
  await git(source, "commit", "-q", "--allow-empty", "-m", "first");
  const first = await git(source, "rev-parse", "HEAD");
  await git(source, "commit", "-q", "--allow-empty", "-m", "second");
  const second = await git(source, "rev-parse", "HEAD");
  await exec("git", ["clone", "-q", "--bare", source, repository]);
  await chmod(repository, 0o700);
  const tagger = centralReleaseTagger(dataDir, { configRoot });
  return { root, configRoot, dataDir, repository, first, second, tagger };
}

test("C-953: tag_template is optional and validated; without it nothing is tagged", async () => {
  const f = await setup();
  await expect(
    f.tagger("fixture", { ...release, source_commit: f.first }),
  ).resolves.toEqual({ status: "not_configured" });
  await expect(git(f.repository, "tag", "--list")).resolves.toBe("");
  for (const bad of [
    "dynamicfarm",
    "dynamicfarm-<version>-<version>",
    "-<version>",
    "a..b-<version>",
    "dir/.hidden-<version>",
    "x-<version>.lock",
    "x <version>",
    "x-<version>/",
    "refs/<version>.",
  ]) {
    await writeFile(
      join(f.configRoot, "publish-targets.json"),
      JSON.stringify({ fixture: { ...target, tag_template: bad } }),
      { mode: 0o600 },
    );
    await expect(publicationTarget(f.configRoot, "fixture")).rejects.toThrow(
      "tag_template",
    );
  }
  for (const good of ["dynamicfarm-<version>", "<version>", "app/v<version>"]) {
    await writeFile(
      join(f.configRoot, "publish-targets.json"),
      JSON.stringify({ fixture: { ...target, tag_template: good } }),
      { mode: 0o600 },
    );
    await expect(
      publicationTarget(f.configRoot, "fixture"),
    ).resolves.toMatchObject({ tag_template: good });
  }
});

test("C-953: a configured template tags the source commit once, annotated with the release; never moves it", async () => {
  const f = await setup({ ...target, tag_template: "dynamicfarm-<version>" });
  await expect(
    f.tagger("fixture", { ...release, source_commit: f.first }),
  ).resolves.toEqual({
    status: "created",
    tag: "dynamicfarm-0.4.12",
    commit: f.first,
  });
  expect(
    await git(f.repository, "cat-file", "-t", "refs/tags/dynamicfarm-0.4.12"),
  ).toBe("tag");
  expect(
    await git(f.repository, "rev-parse", "dynamicfarm-0.4.12^{commit}"),
  ).toBe(f.first);
  const body = await git(f.repository, "cat-file", "tag", "dynamicfarm-0.4.12");
  expect(body).toContain("tagger Cardigan <cardigan@localhost>");
  expect(body).toContain(releaseTagMessage(release).trimEnd());
  for (const field of [
    "versionCode: 412",
    `签后 SHA-256: ${"a".repeat(64)}`,
    `外发地址: ${release.url}`,
    "外发拍板: Q-7",
  ])
    expect(body).toContain(field);
  const object = await git(f.repository, "rev-parse", "dynamicfarm-0.4.12");
  // Continuing: same tag on the same commit is done, not an error.
  await expect(
    f.tagger("fixture", { ...release, source_commit: f.first }),
  ).resolves.toMatchObject({ status: "exists", tag: "dynamicfarm-0.4.12" });
  // Another commit under the same name: refused, the tag stays.
  await expect(
    f.tagger("fixture", { ...release, source_commit: f.second }),
  ).resolves.toEqual({
    status: "conflict",
    tag: "dynamicfarm-0.4.12",
    commit: f.second,
    existing_commit: f.first,
  });
  expect(await git(f.repository, "rev-parse", "dynamicfarm-0.4.12")).toBe(
    object,
  );
  // No recorded source commit (not a release chain): skipped, nothing written.
  await expect(
    f.tagger("fixture", { ...release, version: "0.4.13" }),
  ).resolves.toMatchObject({
    status: "skipped",
    tag: "dynamicfarm-0.4.13",
  });
  // A source commit the center does not hold: failed, nothing written.
  await expect(
    f.tagger("fixture", {
      ...release,
      version: "0.4.14",
      source_commit: "e".repeat(40),
    }),
  ).resolves.toMatchObject({
    status: "failed",
    reason: `出包源提交 ${"e".repeat(40)} 不在中心仓库`,
  });
  // A version that makes an invalid ref name: failed with fixed wording.
  await expect(
    f.tagger("fixture", {
      ...release,
      version: "1..2",
      source_commit: f.first,
    }),
  ).resolves.toMatchObject({ status: "failed" });
  await expect(git(f.repository, "tag", "--list")).resolves.toBe(
    "dynamicfarm-0.4.12",
  );
  // Unknown project / missing center: failed, never thrown.
  await expect(
    f.tagger("other", { ...release, source_commit: f.first }),
  ).resolves.toMatchObject({ status: "failed" });
});

test("C-953: the backfill entry takes every release field explicitly", () => {
  const commit = "8f9757abdec5d2e93ae87093b3153ce0dc70f6a8";
  const args = [
    "sensen",
    "0.4.11",
    commit,
    "--version-code",
    "411",
    "--sha256",
    "c".repeat(64),
    "--url",
    "https://example.invalid/0.4.11/app.apk",
    "--decision",
    "Q-12",
  ];
  expect(parseReleaseTagArgs(args)).toEqual({
    project: "sensen",
    release: {
      version: "0.4.11",
      versionCode: 411,
      sha256: "c".repeat(64),
      url: "https://example.invalid/0.4.11/app.apk",
      decision_id: "Q-12",
      source_commit: commit,
    },
  });
  for (const broken of [
    args.slice(0, -2),
    args.map((a) => (a === "411" ? "0" : a)),
    args.map((a) => (a === "411" ? "411x" : a)),
    args.map((a) => (a === commit ? "8f9757ab" : a)),
    args.map((a) => (a === "Q-12" ? "12" : a)),
    args.map((a) => (a.startsWith("https") ? "http://x" : a)),
    args.map((a) => (a === "--url" ? "--sha256" : a)),
    [...args, "--extra", "1"],
    args.map((a) => (a === "sensen" ? "../x" : a)),
  ])
    expect(parseReleaseTagArgs(broken)).toBeUndefined();
});
