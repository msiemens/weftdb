import type { ClientTransaction, CreateCommit, MutationCommit, RowUid, WeftDatabase } from "weftdb/client";
import type { AppSchema } from "./client.ts";

export function createProjects(
  db: WeftDatabase<AppSchema>,
  openingFields: Partial<AppSchema["projects"]["row"]> & Pick<AppSchema["projects"]["row"], "id" | "name" | "rank">,
): Promise<CreateCommit>;
export function createProjects(
  tx: ClientTransaction<AppSchema>,
  openingFields: Partial<AppSchema["projects"]["row"]> & Pick<AppSchema["projects"]["row"], "id" | "name" | "rank">,
): Promise<RowUid>;
export function createProjects(
  db: WeftDatabase<AppSchema> | ClientTransaction<AppSchema>,
  openingFields: Partial<AppSchema["projects"]["row"]> & Pick<AppSchema["projects"]["row"], "id" | "name" | "rank">,
): Promise<CreateCommit | RowUid> {
  return db.create("projects", openingFields);
}

export type ProjectsSettableField = "name" | "rank";

export function setProjects<F extends ProjectsSettableField>(
  db: WeftDatabase<AppSchema>,
  rowUid: RowUid,
  field: F,
  value: AppSchema["projects"]["row"][F],
): Promise<MutationCommit>;
export function setProjects<F extends ProjectsSettableField>(
  tx: ClientTransaction<AppSchema>,
  rowUid: RowUid,
  field: F,
  value: AppSchema["projects"]["row"][F],
): Promise<void>;
export function setProjects<F extends ProjectsSettableField>(
  db: WeftDatabase<AppSchema> | ClientTransaction<AppSchema>,
  rowUid: RowUid,
  field: F,
  value: AppSchema["projects"]["row"][F],
): Promise<MutationCommit | void> {
  return db.set("projects", rowUid, field, value);
}

export function updateProjects(
  db: WeftDatabase<AppSchema>,
  rowUid: RowUid,
  fields: Partial<Pick<AppSchema["projects"]["row"], ProjectsSettableField>>,
): Promise<MutationCommit>;
export function updateProjects(
  tx: ClientTransaction<AppSchema>,
  rowUid: RowUid,
  fields: Partial<Pick<AppSchema["projects"]["row"], ProjectsSettableField>>,
): Promise<void>;
export function updateProjects(
  db: WeftDatabase<AppSchema> | ClientTransaction<AppSchema>,
  rowUid: RowUid,
  fields: Partial<Pick<AppSchema["projects"]["row"], ProjectsSettableField>>,
): Promise<MutationCommit | void> {
  return db.update("projects", rowUid, fields);
}

export function deleteProjects(
  db: WeftDatabase<AppSchema>,
  rowUid: RowUid,
): Promise<MutationCommit>;
export function deleteProjects(
  tx: ClientTransaction<AppSchema>,
  rowUid: RowUid,
): Promise<void>;
export function deleteProjects(
  db: WeftDatabase<AppSchema> | ClientTransaction<AppSchema>,
  rowUid: RowUid,
): Promise<MutationCommit | void> {
  return db.delete("projects", rowUid);
}

export function restoreProjects(
  db: WeftDatabase<AppSchema>,
  rowUid: RowUid,
): Promise<MutationCommit>;
export function restoreProjects(
  tx: ClientTransaction<AppSchema>,
  rowUid: RowUid,
): Promise<void>;
export function restoreProjects(
  db: WeftDatabase<AppSchema> | ClientTransaction<AppSchema>,
  rowUid: RowUid,
): Promise<MutationCommit | void> {
  return db.restore("projects", rowUid);
}

export function createIssues(
  db: WeftDatabase<AppSchema>,
  openingFields: Partial<AppSchema["issues"]["row"]> & Pick<AppSchema["issues"]["row"], "id" | "project_id" | "title" | "status" | "rank">,
): Promise<CreateCommit>;
export function createIssues(
  tx: ClientTransaction<AppSchema>,
  openingFields: Partial<AppSchema["issues"]["row"]> & Pick<AppSchema["issues"]["row"], "id" | "project_id" | "title" | "status" | "rank">,
): Promise<RowUid>;
export function createIssues(
  db: WeftDatabase<AppSchema> | ClientTransaction<AppSchema>,
  openingFields: Partial<AppSchema["issues"]["row"]> & Pick<AppSchema["issues"]["row"], "id" | "project_id" | "title" | "status" | "rank">,
): Promise<CreateCommit | RowUid> {
  return db.create("issues", openingFields);
}

export type IssuesSettableField = "project_id" | "title" | "body" | "status" | "rank";

export function setIssues<F extends IssuesSettableField>(
  db: WeftDatabase<AppSchema>,
  rowUid: RowUid,
  field: F,
  value: AppSchema["issues"]["row"][F],
): Promise<MutationCommit>;
export function setIssues<F extends IssuesSettableField>(
  tx: ClientTransaction<AppSchema>,
  rowUid: RowUid,
  field: F,
  value: AppSchema["issues"]["row"][F],
): Promise<void>;
export function setIssues<F extends IssuesSettableField>(
  db: WeftDatabase<AppSchema> | ClientTransaction<AppSchema>,
  rowUid: RowUid,
  field: F,
  value: AppSchema["issues"]["row"][F],
): Promise<MutationCommit | void> {
  return db.set("issues", rowUid, field, value);
}

export function updateIssues(
  db: WeftDatabase<AppSchema>,
  rowUid: RowUid,
  fields: Partial<Pick<AppSchema["issues"]["row"], IssuesSettableField>>,
): Promise<MutationCommit>;
export function updateIssues(
  tx: ClientTransaction<AppSchema>,
  rowUid: RowUid,
  fields: Partial<Pick<AppSchema["issues"]["row"], IssuesSettableField>>,
): Promise<void>;
export function updateIssues(
  db: WeftDatabase<AppSchema> | ClientTransaction<AppSchema>,
  rowUid: RowUid,
  fields: Partial<Pick<AppSchema["issues"]["row"], IssuesSettableField>>,
): Promise<MutationCommit | void> {
  return db.update("issues", rowUid, fields);
}

export function deleteIssues(
  db: WeftDatabase<AppSchema>,
  rowUid: RowUid,
): Promise<MutationCommit>;
export function deleteIssues(
  tx: ClientTransaction<AppSchema>,
  rowUid: RowUid,
): Promise<void>;
export function deleteIssues(
  db: WeftDatabase<AppSchema> | ClientTransaction<AppSchema>,
  rowUid: RowUid,
): Promise<MutationCommit | void> {
  return db.delete("issues", rowUid);
}

export function restoreIssues(
  db: WeftDatabase<AppSchema>,
  rowUid: RowUid,
): Promise<MutationCommit>;
export function restoreIssues(
  tx: ClientTransaction<AppSchema>,
  rowUid: RowUid,
): Promise<void>;
export function restoreIssues(
  db: WeftDatabase<AppSchema> | ClientTransaction<AppSchema>,
  rowUid: RowUid,
): Promise<MutationCommit | void> {
  return db.restore("issues", rowUid);
}

export function createComments(
  db: WeftDatabase<AppSchema>,
  openingFields: Partial<AppSchema["comments"]["row"]> & Pick<AppSchema["comments"]["row"], "id" | "issue_id" | "body" | "rank" | "created" | "author_label" | "author_device">,
): Promise<CreateCommit>;
export function createComments(
  tx: ClientTransaction<AppSchema>,
  openingFields: Partial<AppSchema["comments"]["row"]> & Pick<AppSchema["comments"]["row"], "id" | "issue_id" | "body" | "rank" | "created" | "author_label" | "author_device">,
): Promise<RowUid>;
export function createComments(
  db: WeftDatabase<AppSchema> | ClientTransaction<AppSchema>,
  openingFields: Partial<AppSchema["comments"]["row"]> & Pick<AppSchema["comments"]["row"], "id" | "issue_id" | "body" | "rank" | "created" | "author_label" | "author_device">,
): Promise<CreateCommit | RowUid> {
  return db.create("comments", openingFields);
}
