import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { feishuBinding, feishuStatus, migrate, Store } from "./index.js";
import { migrationsThrough } from "./test-support.js";

test("upgrading a pre-application database does not bind an owner or enable the channel", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cardigan-feishu-upgrade-"));
  const store = Store.open({
    dataDir,
    migrationsDir: migrationsThrough(dataDir, 46),
  });
  try {
    const db = store.database;
    db.exec(
      `INSERT INTO ext_message_host_status VALUES (1,'{"fixture":"legacy"}')`,
    );
    expect(migrate(db)).toContainEqual({
      version: 1795181740756,
      name: "feishu_interactions",
    });
    expect(feishuStatus(db)).toMatchObject({ state: "disabled", bound: false });
    expect(db.prepare("SELECT * FROM feishu_bindings").all()).toEqual([]);
    expect(migrate(db)).toEqual([]);
    expect(db.prepare("SELECT * FROM ext_message_host_status").get()).toEqual({
      id: 1,
      doc: '{"fixture":"legacy"}',
    });
  } finally {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("C-990: the administrator's existing binding and code survive the per-member upgrade unchanged", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cardigan-feishu-members-"));
  const store = Store.open({
    dataDir,
    migrationsDir: migrationsThrough(dataDir, 1797400000000),
  });
  try {
    const db = store.database;
    const owner = String(
      db.prepare("SELECT id FROM members WHERE role='owner'").get()?.id,
    );
    const now = Date.now();
    db.prepare(
      "INSERT INTO feishu_runtime(id,scope,state,heartbeat) VALUES(1,'scope','connected',?)",
    ).run(now);
    db.prepare(
      "INSERT INTO feishu_bindings(scope,generation,member,open_id,chat,watermark) VALUES('scope','gen-1',?,'ou-owner','dm',42)",
    ).run(owner);
    db.prepare(
      "INSERT INTO feishu_codes(scope,member,digest,expires) VALUES('scope',?,'digest',?)",
    ).run(owner, now + 1000);
    expect(migrate(db)).toContainEqual({
      version: 1797500000000,
      name: "feishu_member_bindings",
    });
    expect(feishuBinding(db, "scope")).toEqual({
      member: owner,
      open_id: "ou-owner",
      chat: "dm",
      generation: "gen-1",
      watermark: 42,
    });
    expect(feishuStatus(db, now)).toMatchObject({ bound: true });
    expect(feishuStatus(db, now, owner)).toMatchObject({ bound: true });
    expect(db.prepare("SELECT member,digest FROM feishu_codes").all()).toEqual([
      { member: owner, digest: "digest" },
    ]);
    // A second member's binding now fits beside it; one Feishu user cannot
    // be two members' recipient.
    db.prepare(
      "INSERT INTO feishu_bindings(scope,generation,member,open_id,chat) VALUES('scope','gen-2','M-99','ou-other','dm2')",
    ).run();
    expect(() =>
      db
        .prepare(
          "INSERT INTO feishu_bindings(scope,generation,member,open_id,chat) VALUES('scope','gen-3','M-98','ou-owner','dm3')",
        )
        .run(),
    ).toThrow();
    expect(migrate(db)).toEqual([]);
  } finally {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
