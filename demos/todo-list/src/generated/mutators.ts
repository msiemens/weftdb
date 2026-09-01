import type { ClientTransaction, CreateCommit, MutationCommit, RowUid, WeftDatabase } from "weftdb/client";
import type { AppSchema } from "./client.ts";

export function createTodos(
  db: WeftDatabase<AppSchema>,
  openingFields: Partial<AppSchema["todos"]["row"]> & Pick<AppSchema["todos"]["row"], "title" | "done" | "rank">,
): Promise<CreateCommit>;
export function createTodos(
  tx: ClientTransaction<AppSchema>,
  openingFields: Partial<AppSchema["todos"]["row"]> & Pick<AppSchema["todos"]["row"], "title" | "done" | "rank">,
): Promise<RowUid>;
export function createTodos(
  db: WeftDatabase<AppSchema> | ClientTransaction<AppSchema>,
  openingFields: Partial<AppSchema["todos"]["row"]> & Pick<AppSchema["todos"]["row"], "title" | "done" | "rank">,
): Promise<CreateCommit | RowUid> {
  return db.create("todos", openingFields);
}

export type TodosSettableField = "title" | "notes" | "done" | "rank" | "due_at" | "auto_delete_days";

export function setTodos<F extends TodosSettableField>(
  db: WeftDatabase<AppSchema>,
  rowUid: RowUid,
  field: F,
  value: AppSchema["todos"]["row"][F],
): Promise<MutationCommit>;
export function setTodos<F extends TodosSettableField>(
  tx: ClientTransaction<AppSchema>,
  rowUid: RowUid,
  field: F,
  value: AppSchema["todos"]["row"][F],
): Promise<void>;
export function setTodos<F extends TodosSettableField>(
  db: WeftDatabase<AppSchema> | ClientTransaction<AppSchema>,
  rowUid: RowUid,
  field: F,
  value: AppSchema["todos"]["row"][F],
): Promise<MutationCommit | void> {
  return db.set("todos", rowUid, field, value);
}

export function updateTodos(
  db: WeftDatabase<AppSchema>,
  rowUid: RowUid,
  fields: Partial<Pick<AppSchema["todos"]["row"], TodosSettableField>>,
): Promise<MutationCommit>;
export function updateTodos(
  tx: ClientTransaction<AppSchema>,
  rowUid: RowUid,
  fields: Partial<Pick<AppSchema["todos"]["row"], TodosSettableField>>,
): Promise<void>;
export function updateTodos(
  db: WeftDatabase<AppSchema> | ClientTransaction<AppSchema>,
  rowUid: RowUid,
  fields: Partial<Pick<AppSchema["todos"]["row"], TodosSettableField>>,
): Promise<MutationCommit | void> {
  return db.update("todos", rowUid, fields);
}

export function deleteTodos(
  db: WeftDatabase<AppSchema>,
  rowUid: RowUid,
): Promise<MutationCommit>;
export function deleteTodos(
  tx: ClientTransaction<AppSchema>,
  rowUid: RowUid,
): Promise<void>;
export function deleteTodos(
  db: WeftDatabase<AppSchema> | ClientTransaction<AppSchema>,
  rowUid: RowUid,
): Promise<MutationCommit | void> {
  return db.delete("todos", rowUid);
}

export function restoreTodos(
  db: WeftDatabase<AppSchema>,
  rowUid: RowUid,
): Promise<MutationCommit>;
export function restoreTodos(
  tx: ClientTransaction<AppSchema>,
  rowUid: RowUid,
): Promise<void>;
export function restoreTodos(
  db: WeftDatabase<AppSchema> | ClientTransaction<AppSchema>,
  rowUid: RowUid,
): Promise<MutationCommit | void> {
  return db.restore("todos", rowUid);
}

export function createTodoEvents(
  db: WeftDatabase<AppSchema>,
  openingFields: Partial<AppSchema["todo_events"]["row"]> & Pick<AppSchema["todo_events"]["row"], "todo_id" | "kind" | "actor" | "created">,
): Promise<CreateCommit>;
export function createTodoEvents(
  tx: ClientTransaction<AppSchema>,
  openingFields: Partial<AppSchema["todo_events"]["row"]> & Pick<AppSchema["todo_events"]["row"], "todo_id" | "kind" | "actor" | "created">,
): Promise<RowUid>;
export function createTodoEvents(
  db: WeftDatabase<AppSchema> | ClientTransaction<AppSchema>,
  openingFields: Partial<AppSchema["todo_events"]["row"]> & Pick<AppSchema["todo_events"]["row"], "todo_id" | "kind" | "actor" | "created">,
): Promise<CreateCommit | RowUid> {
  return db.create("todo_events", openingFields);
}
