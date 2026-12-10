import { releaseTagLine } from "@cardigan/mcp-server";
import { resolveDataDirectory } from "@cardigan/runtime-herdr";
import {
  centralReleaseTagger,
  parseReleaseTagArgs,
  RELEASE_TAG_USAGE,
} from "./release-tag.js";

// C-953: host-only backfill of a release tag for an already published version.
// A separate executable: importing server/index/bin would start unrelated loops.
// Run as the control service user, which owns the central repository and
// ~/.config/cardigan; Agents cannot reach either.
const parsed = parseReleaseTagArgs(process.argv.slice(2));
if (!parsed) {
  process.stderr.write(RELEASE_TAG_USAGE);
  process.exitCode = 2;
} else {
  const outcome = await centralReleaseTagger(resolveDataDirectory())(
    parsed.project,
    parsed.release,
  );
  if (outcome.status === "not_configured") {
    process.stderr.write("本项目外发目标没有配置 tag_template，未打 tag。\n");
    process.exitCode = 1;
  } else {
    process.stdout.write(`${releaseTagLine(outcome)}\n`);
    process.exitCode =
      outcome.status === "created" || outcome.status === "exists" ? 0 : 1;
  }
}
