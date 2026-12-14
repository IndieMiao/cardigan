/**
 * C-1009: board and list pages are gzip-encoded for a client that accepts it
 * (with `Vary: Accept-Encoding` on every answer), small bodies and clients
 * without gzip get plain JSON, delta pages stay correct, and a compressed
 * answer is never another session's or member's.
 */
import { gunzipSync } from "node:zlib";
import type { CardId, MemberId, ProjectGrantInput } from "@cardigan/domain";
import { issueMemberInvitation } from "@cardigan/store";
import { afterEach, describe, expect, test } from "vitest";
import {
  call,
  type TestResponse,
  type WebHarness,
  webHarness,
} from "../../test-support/web.js";
import { project_id, seedWebProject } from "../../test-support/web-data.js";
import { JSON_GZIP_MIN_BYTES } from "./read-ops.js";

const OWNER_PASSWORD = "owner password long enough";
const PASSWORD = "member password long enough";
const host = { kind: "human" } as const;
const harnesses: WebHarness[] = [];
afterEach(async () => {
  for (const harness of harnesses.splice(0)) await harness.close();
});

async function start(readWorkers: boolean) {
  const h = await webHarness({
    password: OWNER_PASSWORD,
    allowMembers: true,
    overrides: { loginFailureDelayMs: 1 },
    // C-644: production reads in a worker, on the disk store.
    ...(readWorkers
      ? {
          diskStore: true,
          workbenchReads: { workers: 1, maxQueue: 16, timeoutMs: 30_000 },
        }
      : {}),
  });
  harnesses.push(h);
  seedWebProject(h.store, h.dataDir);
  // More cards, so a board answer is well above the compression threshold.
  h.store.uow.run((tx) => {
    const base = tx.cards.get(project_id, "C-1" as CardId);
    if (!base) throw new Error("missing fixture");
    for (let n = 10; n < 40; n++)
      tx.cards.put(project_id, {
        ...base,
        id: `C-${n}` as CardId,
        title: `Board card ${n} with a title long enough to matter`,
      });
  });
  return h;
}

const cookieOf = (response: TestResponse) =>
  String(response.headers["set-cookie"]).split(";")[0] ?? "";
const json = (h: WebHarness) => ({
  "content-type": "application/json",
  origin: `http://127.0.0.1:${h.port}`,
});
const owner = async (h: WebHarness) =>
  cookieOf(
    await call(h.port, "/api/login", {
      method: "POST",
      body: JSON.stringify({ password: OWNER_PASSWORD }),
      headers: json(h),
    }),
  );
async function member(h: WebHarness, login: string) {
  const grants: ProjectGrantInput[] = [{ project_id, role: "member" }];
  const { token } = h.store.memberAccounts((db, now) =>
    issueMemberInvitation(db, host, { role: "member", grants }, now),
  );
  const response = await call(h.port, "/api/invitations/accept", {
    method: "POST",
    body: JSON.stringify({
      token,
      name: login.toUpperCase(),
      login,
      password: PASSWORD,
    }),
    headers: json(h),
  });
  expect(response.status).toBe(200);
  return {
    cookie: cookieOf(response),
    member_id: (response.json as { member_id: MemberId }).member_id,
  };
}
const signIn = async (h: WebHarness, login: string) =>
  cookieOf(
    await call(h.port, "/api/login", {
      method: "POST",
      body: JSON.stringify({ login, password: PASSWORD }),
      headers: json(h),
    }),
  );

const BOARD = "filter=all&view=summary&mode=board&limit=10&sort=updated";
const LIST = "filter=all&view=summary&limit=10&sort=id";
const cards = (
  h: WebHarness,
  query: string,
  cookie: string,
  encoding?: string,
) =>
  call(h.port, `/api/projects/${project_id}/cards?${query}`, {
    cookie,
    ...(encoding === undefined
      ? {}
      : { headers: { "accept-encoding": encoding } }),
  });
/** The answer's JSON, decoded as a browser does. */
function decoded(response: TestResponse): Record<string, unknown> {
  expect(response.status).toBe(200);
  expect(response.headers["content-type"]).toBe(
    "application/json; charset=utf-8",
  );
  expect(response.headers.vary).toBe("Accept-Encoding");
  expect(response.headers["cache-control"]).toBe("no-store");
  expect(Number(response.headers["content-length"])).toBe(
    response.bytes.length,
  );
  const text =
    response.headers["content-encoding"] === "gzip"
      ? gunzipSync(response.bytes).toString("utf8")
      : response.body;
  return JSON.parse(text) as Record<string, unknown>;
}

describe.each([false, true])("read workers: %s", (readWorkers) => {
  test("a gzip client gets the board and the list compressed, the same JSON", async () => {
    const h = await start(readWorkers);
    const cookie = await owner(h);
    for (const query of [BOARD, LIST]) {
      const plain = await cards(h, query, cookie);
      expect(plain.headers["content-encoding"]).toBeUndefined();
      expect(plain.body.length).toBeGreaterThan(JSON_GZIP_MIN_BYTES);
      const expected = decoded(plain);
      for (const encoding of ["gzip", "gzip, deflate, br, zstd", "*"]) {
        const zipped = await cards(h, query, cookie, encoding);
        expect(zipped.headers["content-encoding"], encoding).toBe("gzip");
        expect(zipped.bytes.length).toBeLessThan(plain.bytes.length);
        expect(decoded(zipped)).toEqual(expected);
      }
      // A client that does not accept gzip still gets plain JSON.
      for (const encoding of ["identity", "br", "gzip;q=0", "*;q=0"]) {
        const other = await cards(h, query, cookie, encoding);
        expect(other.headers["content-encoding"], encoding).toBeUndefined();
        expect(decoded(other)).toEqual(expected);
      }
    }
  });

  test("a small answer stays plain; a delta page is compressed only when large", async () => {
    const h = await start(readWorkers);
    const cookie = await owner(h);
    // No card matches: far below the threshold.
    const small = await cards(h, `${BOARD}&q=nothing-matches`, cookie, "gzip");
    expect(small.headers["content-encoding"]).toBeUndefined();
    expect(small.body.length).toBeLessThan(JSON_GZIP_MIN_BYTES);
    expect(decoded(small).cards).toEqual([]);

    const first = decoded(await cards(h, BOARD, cookie, "gzip"));
    const since = String(first.snapshot_version);
    const shown = (first.cards as { id: string }[])[0]?.id as CardId;
    // One card changes: the delta carries only it.
    h.store.uow.run((tx) => {
      const card = tx.cards.get(project_id, shown);
      if (!card) throw new Error("missing card");
      tx.cards.put(project_id, { ...card, title: "Renamed board card" });
    });
    const query = `${BOARD}&since_version=${encodeURIComponent(since)}`;
    const plainDelta = await cards(h, query, cookie);
    const delta = decoded(plainDelta);
    expect(delta.delta).toBe(true);
    expect((delta.cards as { id: string }[]).map((c) => c.id)).toEqual([shown]);
    expect((delta.cards as { title: string }[])[0]?.title).toBe(
      "Renamed board card",
    );
    expect(delta.snapshot_version).not.toBe(since);
    const zippedDelta = await cards(h, query, cookie, "gzip");
    expect(zippedDelta.headers["content-encoding"]).toBe(
      plainDelta.body.length >= JSON_GZIP_MIN_BYTES ? "gzip" : undefined,
    );
    expect(decoded(zippedDelta)).toEqual(delta);
    // The full page after the change is the new one, not a kept compression.
    const after = decoded(await cards(h, BOARD, cookie, "gzip"));
    expect(after.snapshot_version).toBe(delta.snapshot_version);
    expect(JSON.stringify(after)).toContain("Renamed board card");
    expect(after).toEqual(decoded(await cards(h, BOARD, cookie)));
  });

  test("compressed answers are never another member's or session's", async () => {
    const h = await start(readWorkers);
    const owned = await owner(h);
    const alice = await member(h, "alice");
    const favorite = (cookie: string, card: string) =>
      call(h.port, `/api/projects/${project_id}/cards/${card}/favorite`, {
        cookie,
        method: "POST",
        body: JSON.stringify({ favorited: true }),
        headers: json(h),
      });
    // Two cards both pages show.
    const [mine, hers] = (
      decoded(await cards(h, LIST, owned)).cards as { id: string }[]
    ).map((c) => c.id);
    expect((await favorite(owned, String(mine))).status).toBe(200);
    expect((await favorite(alice.cookie, String(hers))).status).toBe(200);
    const marks = (page: Record<string, unknown>) =>
      (page.cards as { id: string; favorited: boolean }[])
        .filter((c) => c.favorited)
        .map((c) => c.id);
    const aliceAgain = await signIn(h, "alice");
    expect(aliceAgain).not.toBe(alice.cookie);
    for (const query of [LIST, `${LIST}&mode=board`]) {
      // Each reads twice (the second answer is the kept compression).
      const read = async (cookie: string) => {
        const pages = [
          decoded(await cards(h, query, cookie, "gzip")),
          decoded(await cards(h, query, cookie, "gzip")),
        ];
        expect(pages[1]).toEqual(pages[0]);
        return pages[0] as Record<string, unknown>;
      };
      const ownerPage = await read(owned);
      const alicePage = await read(alice.cookie);
      const secondSession = await read(aliceAgain);
      expect(marks(ownerPage)).toEqual([mine]);
      expect(marks(alicePage)).toEqual([hers]);
      expect(marks(secondSession)).toEqual([hers]);
      // Each session's answer names its own read scope.
      const scopes = [ownerPage, alicePage, secondSession].map(
        (p) => p.read_scope,
      );
      expect(new Set(scopes).size).toBe(3);
      // A plain read of the same session is the same answer.
      expect(decoded(await cards(h, query, alice.cookie))).toEqual(alicePage);
    }
  });
});
