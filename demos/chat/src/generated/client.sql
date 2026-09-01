-- weft schema 1 818bd00c3992a8b9660a759b574ebee5501ff10970e3ba26048dee628c488cd1
CREATE TABLE IF NOT EXISTS "messages" (
  "_weft_row_uid" TEXT NOT NULL,
  "body" TEXT,
  "device" TEXT,
  "author" TEXT,
  "created" INTEGER,
  "_weft_relay_body" BLOB,
  "_weft_relay_hlc_body" TEXT,
  "_weft_relay_device" BLOB,
  "_weft_relay_hlc_device" TEXT,
  "_weft_relay_author" BLOB,
  "_weft_relay_hlc_author" TEXT,
  "_weft_relay_created" BLOB,
  "_weft_relay_hlc_created" TEXT,
  "_weft_relay_liveness_state" TEXT CHECK ("_weft_relay_liveness_state" IS NULL OR "_weft_relay_liveness_state" IN ('live','deleted')),
  "_weft_relay_liveness_hlc" TEXT,
  "_weft_row_server_seq" INTEGER,
  "_weft_tombstone_seq" INTEGER,
  "_weft_rev" INTEGER NOT NULL DEFAULT 0,
  "_weft_dirty" INTEGER NOT NULL DEFAULT 0,
  "_weft_liveness_state" TEXT NOT NULL DEFAULT 'live' CHECK ("_weft_liveness_state" IN ('live','deleted')),
  "_weft_deleted_hlc" TEXT,
  PRIMARY KEY ("_weft_row_uid")
);
CREATE INDEX IF NOT EXISTS "messages__weft_liveness_state" ON "messages" ("_weft_liveness_state");

CREATE INDEX IF NOT EXISTS "messages_created" ON "messages" ("created");

CREATE TABLE IF NOT EXISTS "devices" (
  "_weft_row_uid" TEXT NOT NULL,
  "device_id" TEXT,
  "label" TEXT,
  "last_seen" INTEGER,
  "_weft_relay_device_id" BLOB,
  "_weft_relay_hlc_device_id" TEXT,
  "_weft_relay_label" BLOB,
  "_weft_relay_hlc_label" TEXT,
  "_weft_relay_last_seen" BLOB,
  "_weft_relay_hlc_last_seen" TEXT,
  "_weft_relay_liveness_state" TEXT CHECK ("_weft_relay_liveness_state" IS NULL OR "_weft_relay_liveness_state" IN ('live','deleted')),
  "_weft_relay_liveness_hlc" TEXT,
  "_weft_row_server_seq" INTEGER,
  "_weft_tombstone_seq" INTEGER,
  "_weft_rev" INTEGER NOT NULL DEFAULT 0,
  "_weft_dirty" INTEGER NOT NULL DEFAULT 0,
  "_weft_liveness_state" TEXT NOT NULL DEFAULT 'live' CHECK ("_weft_liveness_state" IN ('live','deleted')),
  "_weft_deleted_hlc" TEXT,
  PRIMARY KEY ("_weft_row_uid")
);
CREATE INDEX IF NOT EXISTS "devices__weft_liveness_state" ON "devices" ("_weft_liveness_state");

CREATE INDEX IF NOT EXISTS "devices_device_id" ON "devices" ("device_id");

CREATE INDEX IF NOT EXISTS "devices_label" ON "devices" ("label");
