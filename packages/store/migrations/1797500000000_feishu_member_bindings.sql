-- C-990 (ADR 0013 §8): every member binds their own Feishu account. A scope
-- held one binding and one pending code; now each member has their own, and
-- one Feishu user binds at most one member of a scope. Existing rows (the
-- administrator's binding and code) are copied unchanged: same generation,
-- recipient and watermark, so nothing already sent is sent again.
CREATE TABLE feishu_codes_c990 (
  scope TEXT NOT NULL,
  member TEXT NOT NULL,
  digest TEXT NOT NULL,
  expires INTEGER NOT NULL,
  PRIMARY KEY (scope, member)
);
INSERT INTO feishu_codes_c990 (scope, member, digest, expires)
  SELECT scope, member, digest, expires FROM feishu_codes;
DROP TABLE feishu_codes;
ALTER TABLE feishu_codes_c990 RENAME TO feishu_codes;
CREATE INDEX feishu_codes_digest ON feishu_codes(scope, digest);

CREATE TABLE feishu_bindings_c990 (
  scope TEXT NOT NULL,
  generation TEXT NOT NULL UNIQUE,
  member TEXT NOT NULL,
  open_id TEXT NOT NULL,
  chat TEXT NOT NULL,
  watermark INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (scope, member),
  UNIQUE (scope, open_id)
);
INSERT INTO feishu_bindings_c990 (scope, generation, member, open_id, chat, watermark)
  SELECT scope, generation, member, open_id, chat, watermark FROM feishu_bindings;
DROP TABLE feishu_bindings;
ALTER TABLE feishu_bindings_c990 RENAME TO feishu_bindings;
