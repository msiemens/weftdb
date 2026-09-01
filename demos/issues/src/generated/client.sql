-- weft schema 1 1bdee22de6769aa0149fa274301148283049fcd2a12ef17052ca1f6b71ca301d
CREATE TABLE IF NOT EXISTS "projects" (
  "_weft_row_uid" TEXT NOT NULL,
  "id" TEXT,
  "name" TEXT,
  "rank" TEXT,
  "_weft_relay_id" BLOB,
  "_weft_relay_hlc_id" TEXT,
  "_weft_relay_name" BLOB,
  "_weft_relay_hlc_name" TEXT,
  "_weft_relay_rank" BLOB,
  "_weft_relay_hlc_rank" TEXT,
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
CREATE INDEX IF NOT EXISTS "projects__weft_liveness_state" ON "projects" ("_weft_liveness_state");

CREATE INDEX IF NOT EXISTS "projects_rank" ON "projects" ("rank");

CREATE TABLE IF NOT EXISTS "issues" (
  "_weft_row_uid" TEXT NOT NULL,
  "id" TEXT,
  "project_id" TEXT,
  "title" TEXT,
  "body" TEXT,
  "status" TEXT CHECK ("status" IN ('open', 'started', 'closed')),
  "rank" TEXT,
  "_weft_relay_id" BLOB,
  "_weft_relay_hlc_id" TEXT,
  "_weft_relay_project_id" BLOB,
  "_weft_relay_hlc_project_id" TEXT,
  "_weft_relay_title" BLOB,
  "_weft_relay_hlc_title" TEXT,
  "_weft_relay_body" BLOB,
  "_weft_relay_hlc_body" TEXT,
  "_weft_relay_status" BLOB,
  "_weft_relay_hlc_status" TEXT,
  "_weft_relay_rank" BLOB,
  "_weft_relay_hlc_rank" TEXT,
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
CREATE INDEX IF NOT EXISTS "issues__weft_liveness_state" ON "issues" ("_weft_liveness_state");

CREATE INDEX IF NOT EXISTS "issues_project_id" ON "issues" ("project_id");

CREATE INDEX IF NOT EXISTS "issues_status" ON "issues" ("status");

CREATE INDEX IF NOT EXISTS "issues_rank" ON "issues" ("rank");

CREATE TABLE IF NOT EXISTS "comments" (
  "_weft_row_uid" TEXT NOT NULL,
  "id" TEXT,
  "issue_id" TEXT,
  "body" TEXT,
  "rank" TEXT,
  "created" INTEGER,
  "author_label" TEXT,
  "author_device" TEXT,
  "_weft_relay_id" BLOB,
  "_weft_relay_hlc_id" TEXT,
  "_weft_relay_issue_id" BLOB,
  "_weft_relay_hlc_issue_id" TEXT,
  "_weft_relay_body" BLOB,
  "_weft_relay_hlc_body" TEXT,
  "_weft_relay_rank" BLOB,
  "_weft_relay_hlc_rank" TEXT,
  "_weft_relay_created" BLOB,
  "_weft_relay_hlc_created" TEXT,
  "_weft_relay_author_label" BLOB,
  "_weft_relay_hlc_author_label" TEXT,
  "_weft_relay_author_device" BLOB,
  "_weft_relay_hlc_author_device" TEXT,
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
CREATE INDEX IF NOT EXISTS "comments__weft_liveness_state" ON "comments" ("_weft_liveness_state");

CREATE INDEX IF NOT EXISTS "comments_issue_id" ON "comments" ("issue_id");

CREATE INDEX IF NOT EXISTS "comments_rank" ON "comments" ("rank");

CREATE INDEX IF NOT EXISTS "comments_created" ON "comments" ("created");
