/**
 * `generateMutators`: wrappers over `db.create`/`db.set`/`db.delete`/
 * `db.restore`/`update`, overloaded for `WeftDatabase` vs `ClientTransaction`.
 * `eventLog` tables get `create` only: set/delete/restore are omitted so a
 * generated client cannot emit them. Local schema conformance refuses them.
 */
import { describe, expect, it } from "vitest";

import { S, defineSchema } from "./dsl.ts";
import { generateMutators } from "./mutators.ts";

const schema = defineSchema({
  todos: S.collection({
    title: S.string(),
    notes: S.string({ merge: "diff3" }),
    done: S.boolean(),
  }),
  events: S.eventLog({
    kind: S.string(),
  }),
});

describe("generateMutators", () => {
  const output = generateMutators(schema, { clientModule: "weft/client", appSchemaModule: "./client" });

  it("imports the client mutation surface and AppSchema from the binding", () => {
    expect(output).toContain('from "weft/client"');
    expect(output).toContain("ClientTransaction");
    expect(output).toContain("CreateCommit");
    expect(output).toContain("MutationCommit");
    expect(output).not.toContain("CreateResult");
    expect(output).not.toContain("MutationResult");
    expect(output).toContain('import type { AppSchema } from "./client";');
  });

  it("generates create/set/update/delete/restore for an ordinary collection", () => {
    expect(output).toContain("export function createTodos(");
    expect(output).toContain('return db.create("todos", openingFields);');
    expect(output).toContain("export function setTodos<F extends TodosSettableField>(");
    expect(output).toContain('return db.set("todos", rowUid, field, value);');
    expect(output).toContain("export function updateTodos(");
    expect(output).toContain('return db.update("todos", rowUid, fields);');
    expect(output).toContain("export function deleteTodos(");
    expect(output).toContain('return db.delete("todos", rowUid);');
    expect(output).toContain("export function restoreTodos(");
    expect(output).toContain('return db.restore("todos", rowUid);');
    expect(output).toContain("tx: ClientTransaction<AppSchema>");
    expect(output).toContain("Promise<CreateCommit>");
    expect(output).toContain("Promise<RowUid>");
  });

  it("excludes immutable id from the settable-field union", () => {
    expect(output).toContain('export type TodosSettableField = "title" | "notes" | "done";');
    expect(output).not.toMatch(/TodosSettableField = "id"/);
  });

  it("generates create only for an eventLog table, no set/delete/restore/update", () => {
    expect(output).toContain("export function createEvents(");
    expect(output).not.toContain("EventsSettableField");
    expect(output).not.toContain("function setEvents");
    expect(output).not.toContain("function updateEvents");
    expect(output).not.toContain("function deleteEvents");
    expect(output).not.toContain("function restoreEvents");
  });

  it("omits set and update when no field is settable", () => {
    const immutableOnly = defineSchema({ pins: S.collection({}) });
    const generated = generateMutators(immutableOnly, { clientModule: "weft/client", appSchemaModule: "./client" });
    expect(generated).toContain("export function createPins(");
    expect(generated).toContain("export function deletePins(");
    expect(generated).not.toContain("PinsSettableField");
    expect(generated).not.toContain("function setPins");
    expect(generated).not.toContain("function updatePins");
  });
});
