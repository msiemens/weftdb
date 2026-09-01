/**
 * `load()` after any sequence of commits must return the `ClientDurableState`
 * that sequence committed.
 *
 * One randomised sequence is committed to a store on disk. After each
 * checkpoint a freshly opened store reads the file back and must agree with
 * the state that was committed. The sequence starts from a state a real
 * device produced, so `pendingTransactions`, `heldIntents` and the scalars
 * around them hold the shapes the protocol actually stores, and then walks
 * through additions, in-place changes, deletions, liveness flips between live
 * and deleted, whole-overlay clears, entries whose map key is unrelated to the
 * address inside them, and steps that rebuild every entry as a fresh object so
 * the identity diff misses and rewrites keys that did not change.
 *
 * It also restarts the store mid-sequence, both with a `load()` and without
 * one, and checks that a stale `expectedRevision` is refused and leaves the
 * state alone.
 */

import { afterAll, expect, it } from "vitest";
import { openSqliteExecutor } from "weftdb/relay/storage/node-sqlite";
import { asyncSqlExecutor } from "weftdb/shared/sql/executor";
import {
  installClientSchema,
  isRevisionConflict,
  RevisionConflictError,
  SqliteClientStore,
} from "../packages/weftdb/src/client/persistence/sqlite.ts";
import type { AsyncSqlExecutor } from "../packages/weftdb/src/shared/sql/executor.ts";
import type {
  ClientDurableState,
  OverlayFieldValue,
  OverlayRowValue,
} from "../packages/weftdb/src/core/client/index.ts";
import { fieldKeyOf, rowKeyOf } from "../packages/weftdb/src/core/client/index.ts";
import type {
  FieldName,
  FieldRecord,
  Hlc,
  RelaySeq,
  Revision,
  RowRecord,
  RowUid,
  SchemaGeneration,
  StringKeyed,
  TableName,
  TombstoneSeq,
} from "../packages/weftdb/src/core/protocol/index.ts";
import {
  TODOS,
  benchToken,
  readyClient,
  schema,
  seedInOneTransaction,
  startInProcessRelay,
  tempDirectory,
  todoFields,
  waitForSettled,
  type TempDirectory,
} from "../bench/fixtures.ts";

const STEPS = 120;
const SEED = 0x5eed_1234;
const SEED_ROWS = 12;
const CREATE_STEPS = 3;
const FIELDS: readonly string[] = ["title", "notes", "done", "rank", "due_at", "auto_delete_days"];

const directories: TempDirectory[] = [];

afterAll(() => {
  for (const directory of directories.splice(0)) directory[Symbol.dispose]();
});

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b_79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function pick<Value>(rng: () => number, values: readonly Value[]): Value | null {
  if (values.length === 0) return null;
  return values[Math.floor(rng() * values.length)] ?? null;
}

function randomBytes(rng: () => number, length: number): Uint8Array {
  const out = new Uint8Array(length);
  for (let index = 0; index < length; index += 1) out[index] = Math.floor(rng() * 256);
  return out;
}

function randomHlc(rng: () => number, template: Hlc): Hlc {
  return {
    wallMs: template.wallMs + Math.floor(rng() * 10_000),
    logicalCounter: Math.floor(rng() * 8),
    writerId: template.writerId,
  };
}

/**
 * A base state a real client produced against a real relay, seeded and
 * settled, then taken offline and read back through the store under test.
 */
async function capturedBaseState(directory: TempDirectory): Promise<ClientDurableState> {
  const relay = startInProcessRelay(1);
  const client = await readyClient({
    file: directory.next("device"),
    namespace: "client-store-differential",
    relay: relay.transport(benchToken(0)),
    token: benchToken(0),
  });
  try {
    await seedInOneTransaction(client.db, SEED_ROWS);
    await waitForSettled(client.db);
    for (let step = 0; step < CREATE_STEPS; step += 1) {
      await client.db.create(TODOS, todoFields(1_000_000 + step));
    }
    await client.db.setOnline(false);
    return await new SqliteClientStore(client.executor).load();
  } finally {
    await client.close();
  }
}

interface Draft {
  revision: number;
  shadowFields: Record<string, FieldRecord>;
  shadowRows: Record<string, RowRecord>;
  overlayFields: Record<string, OverlayFieldValue>;
  overlayRows: Record<string, OverlayRowValue>;
  lastRelaySeq: number;
  resyncRequired: boolean;
  blockedClock: boolean;
  schemaGeneration: SchemaGeneration | null;
}

function draftOf(state: ClientDurableState): Draft {
  return {
    revision: state.revision,
    shadowFields: { ...state.shadow.fields },
    shadowRows: { ...state.shadow.rows },
    overlayFields: { ...state.overlay.fields },
    overlayRows: { ...state.overlay.rows },
    lastRelaySeq: state.lastRelaySeq,
    resyncRequired: state.resyncRequired,
    blockedClock: state.blockedClock,
    schemaGeneration: state.schemaGeneration,
  };
}

function stateOf(base: ClientDurableState, draft: Draft): ClientDurableState {
  return {
    ...base,
    revision: draft.revision as Revision,
    lastRelaySeq: draft.lastRelaySeq as RelaySeq,
    resyncRequired: draft.resyncRequired,
    blockedClock: draft.blockedClock,
    schemaGeneration: draft.schemaGeneration,
    shadow: { epoch: base.shadow.epoch, fields: draft.shadowFields, rows: draft.shadowRows },
    overlay: { fields: draft.overlayFields, rows: draft.overlayRows },
  };
}

function copyState(state: ClientDurableState): ClientDurableState {
  return {
    ...state,
    shadow: {
      epoch: state.shadow.epoch,
      fields: rebuild(state.shadow.fields, (record) => ({
        ...record,
        hlc: { ...record.hlc },
        value: new Uint8Array(record.value),
      })),
      rows: rebuild(state.shadow.rows, (record) => ({
        ...record,
        liveness: { ...record.liveness, hlc: { ...record.liveness.hlc } },
      })),
    },
    overlay: {
      fields: rebuild(state.overlay.fields, (value) => ({ ...value, value: new Uint8Array(value.value) })),
      rows: rebuild(state.overlay.rows, (value) => ({ ...value })),
    },
  };
}

function rebuild<Value>(map: StringKeyed<Value>, clone: (value: Value) => Value): Record<string, Value> {
  const out: Record<string, Value> = {};
  for (const key in map) out[key] = clone(map[key]);
  return out;
}

function generate(base: ClientDurableState, steps: number, rng: () => number): readonly ClientDurableState[] {
  const templateField = pick(rng, Object.values(base.shadow.fields));
  const templateRow = pick(rng, Object.values(base.shadow.rows));
  if (templateField === null || templateRow === null) throw new Error("the captured base state holds no shadow entry");
  const states: ClientDurableState[] = [base];
  let current = base;
  let uidCounter = 0;

  for (let step = 0; step < steps; step += 1) {
    const draft = draftOf(current);
    draft.revision += 1;

    const operations = 1 + Math.floor(rng() * 4);
    for (let index = 0; index < operations; index += 1) {
      const choice = Math.floor(rng() * 12);
      if (choice === 0) {
        uidCounter += 1;
        const address = {
          table: TODOS as TableName,
          rowUid: `uid-${uidCounter}` as RowUid,
          field: (pick(rng, FIELDS) ?? "title") as FieldName,
        };
        draft.shadowFields[fieldKeyOf(address)] = {
          ...address,
          scopeId: templateField.scopeId,
          value: randomBytes(rng, 1 + Math.floor(rng() * 64)),
          hlc: randomHlc(rng, templateField.hlc),
          relaySeq: (templateField.relaySeq + step) as RelaySeq,
        };
      } else if (choice === 1) {
        const key = pick(rng, Object.keys(draft.shadowFields));
        if (key !== null) {
          const record = draft.shadowFields[key];
          draft.shadowFields[key] = {
            ...record,
            value: randomBytes(rng, 1 + Math.floor(rng() * 64)),
            hlc: randomHlc(rng, record.hlc),
            relaySeq: (record.relaySeq + 1) as RelaySeq,
          };
        }
      } else if (choice === 2) {
        const key = pick(rng, Object.keys(draft.shadowFields));
        if (key !== null) delete draft.shadowFields[key];
      } else if (choice === 3) {
        uidCounter += 1;
        const address = { table: TODOS as TableName, rowUid: `uid-${uidCounter}` as RowUid };
        draft.shadowRows[rowKeyOf(address)] = {
          ...address,
          scopeId: templateRow.scopeId,
          liveness: { state: "live", hlc: randomHlc(rng, templateRow.liveness.hlc) },
          relaySeq: (templateRow.relaySeq + step) as RelaySeq,
        };
      } else if (choice === 4) {
        const key = pick(rng, Object.keys(draft.shadowRows));
        if (key !== null) {
          const record = draft.shadowRows[key];
          const hlc = randomHlc(rng, record.liveness.hlc);
          draft.shadowRows[key] = {
            ...record,
            liveness:
              record.liveness.state === "live"
                ? {
                    state: "deleted",
                    hlc,
                    tombstoneSeq: Math.floor(rng() * 1000) as TombstoneSeq,
                    tombstonedAtRelayMs: 1_700_000_000_000 + Math.floor(rng() * 1000),
                  }
                : { state: "live", hlc },
            relaySeq: (record.relaySeq + 1) as RelaySeq,
          };
        }
      } else if (choice === 5) {
        const key = pick(rng, Object.keys(draft.shadowRows));
        if (key !== null) delete draft.shadowRows[key];
      } else if (choice === 6) {
        const key = pick(rng, Object.keys(draft.shadowFields));
        if (key !== null) {
          const record = draft.shadowFields[key];
          draft.overlayFields[key] = {
            table: record.table,
            rowUid: record.rowUid,
            field: record.field,
            value: randomBytes(rng, 1 + Math.floor(rng() * 32)),
          };
        }
      } else if (choice === 7) {
        const key = pick(rng, Object.keys(draft.overlayFields));
        if (key !== null) delete draft.overlayFields[key];
      } else if (choice === 8) {
        const key = pick(rng, Object.keys(draft.shadowRows));
        if (key !== null) {
          const record = draft.shadowRows[key];
          draft.overlayRows[key] = {
            table: record.table,
            rowUid: record.rowUid,
            liveness: rng() < 0.5 ? "live" : "deleted",
          };
        }
      } else if (choice === 9) {
        const key = pick(rng, Object.keys(draft.overlayRows));
        if (key !== null) delete draft.overlayRows[key];
      } else if (choice === 10) {
        draft.overlayFields = {};
        draft.overlayRows = {};
      } else {
        uidCounter += 1;
        draft.shadowFields[`unaligned-key-${uidCounter}`] = {
          table: TODOS as TableName,
          rowUid: `uid-${uidCounter}` as RowUid,
          field: "title" as FieldName,
          scopeId: templateField.scopeId,
          value: randomBytes(rng, 4),
          hlc: randomHlc(rng, templateField.hlc),
          relaySeq: templateField.relaySeq,
        };
      }
    }

    draft.lastRelaySeq += Math.floor(rng() * 3);
    draft.resyncRequired = rng() < 0.1;
    draft.blockedClock = rng() < 0.1;
    if (rng() < 0.1) draft.schemaGeneration = null;

    const next = stateOf(base, draft);
    current = rng() < 0.15 ? copyState(next) : next;
    states.push(current);
  }
  return states;
}

async function readBack(executor: AsyncSqlExecutor, expected: ClientDurableState): Promise<void> {
  expect(await new SqliteClientStore(executor).load()).toStrictEqual(expected);
}

async function refused(run: () => Promise<void>): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error("a stale revision was accepted");
}

it("replays a randomised commit sequence and reads back every state it committed", async () => {
  const directory = tempDirectory();
  directories.push(directory);
  const base = await capturedBaseState(directory);
  const states = generate(base, STEPS, mulberry32(SEED));

  const file = openSqliteExecutor(directory.file("differential.sqlite"));
  try {
    const executor = asyncSqlExecutor(file);
    await installClientSchema(executor, schema);

    let store = new SqliteClientStore(executor);
    await store.bootstrap(base);
    await readBack(executor, base);

    let restarts = 0;
    let coldCommits = 0;
    for (let step = 1; step < states.length; step += 1) {
      const previous = states[step - 1];
      const next = states[step];
      if (previous === undefined || next === undefined) throw new Error("the generated sequence has a hole");
      await store.commit(previous.revision, next);
      if (step % 7 === 0) await readBack(executor, next);
      if (step % 23 === 0) {
        store = new SqliteClientStore(executor);
        await store.load();
        restarts += 1;
      } else if (step % 31 === 0) {
        store = new SqliteClientStore(executor);
        coldCommits += 1;
      }
    }

    const last = states[states.length - 1];
    if (last === undefined) throw new Error("the generated sequence is empty");
    await readBack(executor, last);

    // A stale expected revision is refused, and refusing changes nothing.
    const stale = (last.revision - 1) as Revision;
    const attempt = { ...last, revision: (last.revision + 1) as Revision };
    const error = await refused(() => store.commit(stale, attempt));
    expect(error).toBeInstanceOf(RevisionConflictError);
    expect(isRevisionConflict(error)).toBe(true);
    expect((error as RevisionConflictError).expectedRevision).toBe(stale);
    await readBack(executor, last);

    expect(restarts).toBeGreaterThan(0);
    expect(coldCommits).toBeGreaterThan(0);
  } finally {
    file.close();
  }
}, 120_000);
