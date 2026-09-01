-- weft schema 1 6fc24f8eca8e588fbb9ba43724006ee6141aad8448b0c4a88794695adfe57481
CREATE TABLE IF NOT EXISTS "todos" (
  "_weft_row_uid" TEXT NOT NULL,
  "title" TEXT,
  "notes" TEXT,
  "done" INTEGER,
  "rank" TEXT,
  "due_at" INTEGER,
  "auto_delete_days" INTEGER,
  "_weft_relay_title" BLOB,
  "_weft_relay_hlc_title" TEXT,
  "_weft_relay_notes" BLOB,
  "_weft_relay_hlc_notes" TEXT,
  "_weft_relay_done" BLOB,
  "_weft_relay_hlc_done" TEXT,
  "_weft_relay_rank" BLOB,
  "_weft_relay_hlc_rank" TEXT,
  "_weft_relay_due_at" BLOB,
  "_weft_relay_hlc_due_at" TEXT,
  "_weft_relay_auto_delete_days" BLOB,
  "_weft_relay_hlc_auto_delete_days" TEXT,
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
CREATE INDEX IF NOT EXISTS "todos__weft_liveness_state" ON "todos" ("_weft_liveness_state");

CREATE INDEX IF NOT EXISTS "todos_rank" ON "todos" ("rank");

CREATE TABLE IF NOT EXISTS "todo_events" (
  "_weft_row_uid" TEXT NOT NULL,
  "todo_id" TEXT,
  "kind" TEXT,
  "actor" TEXT,
  "created" INTEGER,
  "_weft_relay_todo_id" BLOB,
  "_weft_relay_hlc_todo_id" TEXT,
  "_weft_relay_kind" BLOB,
  "_weft_relay_hlc_kind" TEXT,
  "_weft_relay_actor" BLOB,
  "_weft_relay_hlc_actor" TEXT,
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
CREATE INDEX IF NOT EXISTS "todo_events__weft_liveness_state" ON "todo_events" ("_weft_liveness_state");

CREATE INDEX IF NOT EXISTS "todo_events_kind" ON "todo_events" ("kind");

CREATE INDEX IF NOT EXISTS "todo_events_created" ON "todo_events" ("created");
