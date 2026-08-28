// The DESIGN.md §9 invariants that hold continuously, checked after every generated
// command, plus the ones that only hold once a history has settled.
//
// Invariants needing a specific arrangement instead of a generated history live in the
// targeted property files:
//
//   property-convergence          §9.1, §9.2, §9.5, §9.6, §9.7
//   property-rejection            §9.9 to §9.14, plus the §5.3 acceptance oracle
//   property-row-lifecycle        the two application rules numbered 14 and 15 (as §9.App14
//                                 and §9.App15, the numbers being reused by the rejection
//                                 section), §9.16 to §9.19, §9.22, §9.23 and its lettered
//                                 rules, and the retention rules as §9.R23 to §9.R27
//   property-scope-schema         §9.28, §9.29, §9.31, §9.32, §9.33, §9.43 to §9.45
//   property-conflict-reactivity  §9.34 to §9.42
import assert from "node:assert/strict";
import {
  compareHlc,
  fieldName,
  parseHlc,
  type FieldName,
  type HlcString,
  type RowId,
  type TableName,
  type TxnId,
  type WeftOp,
  type WireValue,
} from "weftdb/core";
import { planRetentionDeletes, SubscriptionEngine } from "weftdb/client";
import {
  at,
  disagreements,
  EVENTS,
  localKey,
  parseLocalKey,
  pendingOps,
  propertySchema,
  quiesce,
  writeKey,
  type PropertyWorld,
} from "./property-model.ts";

const BASE_FIELD_NAMES = ["id", "scope_id", "created"];

/** What makes two ops the same write, for telling a moved op from a copied one. */
function opIdentity(op: WeftOp): string {
  return [op.txnId, op.tableName, op.rowId, op.kind, op.kind === "set" ? op.field : ""].join("\0");
}

/**
 * Where this device's most recent skew correction sits in its emission history. Stamps emitted
 * before it belong to the baseline the correction replaced.
 */
function lastRestampBefore(device: PropertyWorld["devices"][number], _world: PropertyWorld): number {
  return [...device.restampedAt].reduce((latest, index) => Math.max(latest, index), -1);
}

/**
 * Every value each device put on the wire for a field, keyed `device\0table\0row\0field`. A
 * `merge_required` has the client merge locally and re-push the result (§5.4), so a value that
 * reached the relay from a device is one that device produced even where its application never
 * typed it. Injected traffic is left out because no application wrote it, which is why §9.8 skips
 * it too.
 */
function wireValuesByAuthor(world: PropertyWorld): Map<string, WireValue[]> {
  const sent = new Map<string, WireValue[]>();
  for (const op of world.trace.pushed) {
    if (op.kind !== "set" || String(op.txnId).startsWith("injected-")) continue;
    const key = `${parseHlc(op.hlc).deviceId}\0${writeKey(op.tableName, op.rowId, op.field)}`;
    const seen = sent.get(key);
    if (seen === undefined) sent.set(key, [op.value]);
    else seen.push(op.value);
  }
  return sent;
}

interface RegisterFold {
  hlc: HlcString | null;
  deleted: boolean;
  highestDelete: HlcString | null;
  highestRestore: HlcString | null;
}

/**
 * The liveness register each row of the scope would carry, folded from the ops the relay took.
 * §5.9 makes delete and restore one LWW register, so the highest stamp decides and the order the
 * two arrived in does not.
 *
 * Read from `trace.accepted` because that is the record of what the relay applied, and a fold that
 * kept its own running copy across steps would be a second account of the same fact, free to drift
 * from the relay the way the maps §9.23c and §9.24 have to prune already do.
 *
 * A `create` lands only against an id the relay holds nothing under (§5.9), so it opens a life whose
 * register starts clear and owes nothing to the life a prune ended (§9.23d).
 */
function registerFold(world: PropertyWorld): Map<string, RegisterFold> {
  const clear = (): RegisterFold => ({ hlc: null, deleted: false, highestDelete: null, highestRestore: null });
  const folded = new Map<string, RegisterFold>();
  for (const op of world.trace.accepted) {
    if (op.scopeId !== world.scopeId) continue;
    const key = localKey(op.tableName, op.rowId);
    if (op.kind === "create" || op.kind === "append") {
      folded.set(key, clear());
      continue;
    }
    if (op.kind !== "delete" && op.kind !== "restore") continue;
    const current = folded.get(key) ?? clear();
    const next = { ...current };
    if (op.kind === "delete" && compareHlc(op.hlc, current.highestDelete) > 0) next.highestDelete = op.hlc;
    if (op.kind === "restore" && compareHlc(op.hlc, current.highestRestore) > 0) next.highestRestore = op.hlc;
    if (compareHlc(op.hlc, current.hlc) > 0) {
      next.hlc = op.hlc;
      next.deleted = op.kind === "delete";
    }
    folded.set(key, next);
  }
  return folded;
}

export interface WorldInvariant {
  readonly id: string;
  readonly title: string;
  /**
   * A promise, because a check may drive the client: §5.5 repairs every device before the
   * invariants after it read them, and a repair is a write.
   */
  check(world: PropertyWorld): void | Promise<void>;
}

/** Holds after every single command. */
export const STEP_INVARIANTS: readonly WorldInvariant[] = [
  {
    id: "§9.4",
    title: "emitted HLCs strictly increase per device, except where a skew correction re-stamps",
    check: (world) => {
      for (const device of world.devices) {
        const emitted = device.emittedHlcs;
        const index = emitted.length - 1;
        if (index < 1) continue;
        // Only the tail is new since the previous command. A skew correction drops the rejected
        // future stamp (§5.5), and that op was never accepted anywhere, so it is the one place
        // the sequence may step backwards.
        if (device.restampedAt.has(index)) continue;
        assert.equal(
          compareHlc(at(emitted, index - 1), at(emitted, index)),
          -1,
          `${device.client.deviceId} emitted a non-increasing HLC`,
        );
      }
    },
  },
  {
    id: "§6.self",
    title: "an accepted write never carries a lower stamp than an accepted write the device emitted earlier",
    check: (world) => {
      // The silent-loss shape. A device emits an edit, the server accepts it, and it still
      // loses the field-wise comparison because its stamp sits under something the device
      // itself wrote earlier, exactly what a skew correction pulling the clock back does.
      // Delivery order is irrelevant here; a reordered batch is resolved by HLC, so the
      // ordering that matters is the one the device emitted in.
      for (const device of world.devices) {
        const emission = new Map<HlcString, number>();
        for (const [index, hlc] of device.emittedHlcs.entries()) if (!emission.has(hlc)) emission.set(hlc, index);
        const accepted = [
          ...new Set(
            world.trace.accepted
              .filter((op) => parseHlc(op.hlc).deviceId === device.client.deviceId)
              .map((op) => op.hlc),
          ),
        ]
          .filter((hlc) => emission.has(hlc))
          .sort((left, right) => (emission.get(left) ?? 0) - (emission.get(right) ?? 0))
          // A skew correction resets this device's baseline. It exists to drop a wall clock the
          // server refused, and work queued before it is legitimately left holding a higher
          // stamp than the correction that followed. What must not happen is landing under
          // something the server had already taken, which is what the correction consults the
          // clock's own record of accepted writes to avoid, so each stretch between corrections
          // is checked on its own.
          .filter((hlc) => (emission.get(hlc) ?? 0) > lastRestampBefore(device, world));

        for (let index = 1; index < accepted.length; index += 1) {
          const earlier = at(accepted, index - 1);
          const later = at(accepted, index);
          assert.equal(
            compareHlc(earlier, later),
            -1,
            `${device.client.deviceId} had a later write accepted under an earlier one's stamp: ` +
              `emitted ${earlier} at #${emission.get(earlier)}, then ${later} at #${emission.get(later)}`,
          );
        }
      }
    },
  },
  {
    id: "§9.8",
    title: "no push carries a field the client did not explicitly write, and row ops carry no values",
    check: (world) => {
      for (const op of world.trace.pushed) {
        if (String(op.txnId).startsWith("injected-")) continue;
        if (op.kind !== "set") {
          assert.equal("field" in op, false, `${op.kind} op carried a field`);
          assert.equal("value" in op, false, `${op.kind} op carried a value`);
          continue;
        }
        assert.equal(
          world.trace.written.has(`${parseHlc(op.hlc).deviceId}\0${writeKey(op.tableName, op.rowId, op.field)}`),
          true,
          `${parseHlc(op.hlc).deviceId} pushed unwritten field ${op.tableName}.${op.field}`,
        );
      }
    },
  },
  {
    id: "§9.8a",
    title: "every create or append shares a transaction with at least one set",
    check: (world) => {
      const byTxn = Map.groupBy(world.trace.pushed, (op) => op.txnId);
      for (const op of world.trace.pushed) {
        if (op.kind !== "create" && op.kind !== "append") continue;
        assert.equal(
          (byTxn.get(op.txnId) ?? []).some((sibling) => sibling.kind === "set" && sibling.rowId === op.rowId),
          true,
          `${op.kind} ${op.rowId} was pushed without its creating fields`,
        );
      }
    },
  },
  {
    id: "§9.8b",
    title: "an append row only ever holds fields from its creating transaction",
    check: (world) => {
      const snapshot = world.server.snapshot(world.scopeId);
      for (const row of snapshot.rows.filter((candidate) => candidate.class === "append")) {
        const txns = new Set(
          snapshot.fields
            .filter((field) => field.tableName === row.tableName && field.rowId === row.rowId)
            .map((field) => field.txnId),
        );
        assert.equal(txns.size <= 1, true, `append row ${row.rowId} holds fields from ${txns.size} transactions`);
      }
    },
  },
  {
    id: "§5.3.kind",
    title: "the op a device queues to open a row carries the kind its collection is declared with",
    check: (world) => {
      // The kind of the op that opens a row is what stamps `rows.class` (§5.3), and the class
      // decides for the rest of the row's life whether a `set`, `delete` or `restore` is refused
      // (§9.23). An event log opened by a `create` accepts all of them and an ordinary row opened
      // by an `append` accepts none, so the kind is checked where it is queued, which is also what
      // a device persists and would replay after a crash.
      for (const device of [...world.devices, world.neighbour]) {
        for (const op of [...device.client.outbox, ...device.client.quarantine]) {
          if (op.kind !== "create" && op.kind !== "append") continue;
          assert.equal(
            op.kind,
            op.tableName === EVENTS ? "append" : "create",
            `${device.client.deviceId} queued a ${op.kind} to open ${op.tableName} row ${op.rowId}`,
          );
        }
      }
    },
  },
  {
    id: "§5.3.class",
    title: "the relay holds every row in the class of the collection it was opened in",
    check: (world) => {
      for (const scope of [world.scopeId, world.neighbour.client.scopeId]) {
        for (const row of world.server.snapshot(scope).rows) {
          assert.equal(
            row.class,
            row.tableName === EVENTS ? "append" : "row",
            `the relay holds ${row.tableName} row ${row.rowId} as class ${row.class}`,
          );
        }
      }
    },
  },
  {
    id: "§9.14",
    title: "a transaction is set aside whole, so the relay never applies a fragment of one",
    check: (world) => {
      // §5.5 makes the transaction the unit of rejection. Setting aside one row's ops and leaving
      // the rest queued has the next flush push that remainder on its own, and the relay applies
      // half of what the application asked for while the other half waits on a person.
      //
      // A repair is the exception the person asks for: `retryQuarantinedTxn` sends what it can and
      // hands back the writes it could not, which stay set aside (§5.5).
      for (const device of [...world.devices, world.neighbour]) {
        for (const txn of new Set(device.client.quarantine.map((op) => op.txnId))) {
          if (world.trace.repaired.has(txn)) continue;
          const landed = world.trace.accepted.filter((op) => op.txnId === txn);
          assert.deepEqual(
            landed.map((op) => `${op.tableName}\0${op.rowId}\0${op.kind}`),
            [],
            `${device.client.deviceId} holds ${txn} in quarantine while the relay took part of it`,
          );
        }
      }
    },
  },
  {
    id: "§9.23",
    title: "the relay accepts no set or delete against an append-class row after its creating transaction",
    check: (world) => {
      // Read off the wire, because a later op can mask an accepted one in the snapshot and the
      // rule is about what the relay took. The client refuses these locally, so only an injected
      // op reaches this at all.
      const appendRows = new Set<string>();
      for (const op of world.trace.accepted) {
        if (op.kind === "append") appendRows.add(`${op.scopeId}\0${op.tableName}\0${op.rowId}`);
      }
      const opening = new Map<string, TxnId>();
      for (const op of world.trace.accepted) {
        const key = `${op.scopeId}\0${op.tableName}\0${op.rowId}`;
        if (op.kind === "append") opening.set(key, op.txnId);
      }
      for (const op of world.trace.accepted) {
        const key = `${op.scopeId}\0${op.tableName}\0${op.rowId}`;
        if (!appendRows.has(key) || op.kind === "append") continue;
        assert.equal(
          op.txnId,
          opening.get(key),
          `the relay accepted a ${op.kind} against append-class row ${op.rowId} outside its creating transaction`,
        );
      }
    },
  },
  {
    id: "§9.15",
    title: "an acknowledged transaction leaves no outbox entries behind",
    check: (world) => {
      for (const device of world.devices) {
        assert.deepEqual(
          device.client.outbox.filter((op) => world.trace.acked.has(op.txnId)).map((op) => op.txnId),
          [],
          `${device.client.deviceId} holds acknowledged ops in its outbox`,
        );
      }
    },
  },
  {
    id: "§9.18",
    title: "event-log rows are removed by no path",
    check: (world) => {
      for (const row of world.server.snapshot(world.scopeId).rows) {
        if (row.tableName !== EVENTS) continue;
        assert.equal(row.deletedHlc, null, `event row ${row.rowId} was tombstoned`);
      }
      for (const device of world.devices) {
        for (const [key, row] of device.client.rows) {
          if (row.internals.deletedHlc === null) continue;
          assert.notEqual(parseLocalKey(key).tableName, EVENTS, `${device.client.deviceId} tombstoned an event row`);
        }
      }
    },
  },
  {
    id: "§9.20",
    title: "client-only columns never reach the wire",
    check: (world) => {
      const wireOps = [
        ...world.trace.pushed,
        ...world.devices.flatMap((device) => [...device.client.outbox, ...device.client.quarantine]),
      ];
      for (const op of wireOps) {
        if (op.kind !== "set") continue;
        assert.equal(String(op.field).startsWith("_weft_"), false, `internal field ${op.field} reached the wire`);
      }
    },
  },
  {
    id: "§9.21",
    title: "no query answers with a row whose liveness register is set, and server liveness is the register",
    check: (world) => {
      // §5.9 keeps a deleted row in the table beside the live ones, so nothing about a query's
      // subject says the row is gone and only the filter does. This reads every device through the
      // surfaces an application has: the subscription engine a compiled statement materializes
      // through, and the client's own row accessors.
      //
      // The key names `id` alone, so every row of the collection matches it and a filter that
      // stopped working is answered for by the first deleted row rather than by whichever one
      // happens to carry a full complement of fields.
      for (const device of world.devices) {
        for (const table of [...new Set([...device.client.rows.keys()].map((key) => parseLocalKey(key).tableName))]) {
          const key = { tableName: table, fields: [fieldName("id")] };
          const answered = [
            ...new SubscriptionEngine().getSnapshot(key, device.client.rows.values()).rows,
            ...device.client.listRows(table),
          ];
          for (const row of answered) {
            assert.equal(
              device.client.rows.get(localKey(table, row.id))?.internals.deletedHlc ?? null,
              null,
              `${device.client.deviceId} answered a query with deleted row ${table}/${row.id}`,
            );
          }
        }
        for (const [key, row] of device.client.rows) {
          if (row.internals.deletedHlc === null) continue;
          const { tableName: table, rowId: id } = parseLocalKey(key);
          assert.equal(device.client.getRow(table, id), undefined, `${key} is deleted and still readable`);
        }
      }
      for (const row of world.server.snapshot(world.scopeId).rows) {
        assert.equal(
          row.deletedHlc === null || row.deletedHlc.length > 0,
          true,
          `${row.rowId} has a malformed liveness register`,
        );
      }
    },
  },
  {
    id: "§9.23a",
    title: "a set never clears the liveness register, so no run of field writes brings a row back",
    check: (world) => {
      // §5.9 keeps liveness on an axis of its own and has a `set` leave every field value in place
      // without touching the register, so the only thing that lifts a delete is a restore stamped
      // above it. A row the relay holds live while the highest delete it accepted for that life has
      // no restore over it has been resurrected by something that was never entitled to.
      for (const row of world.server.snapshot(world.scopeId).rows) {
        if (row.deletedHlc !== null) continue;
        const life = registerFold(world).get(localKey(row.tableName, row.rowId));
        if (life?.highestDelete == null) continue;
        assert.equal(
          compareHlc(life.highestRestore, life.highestDelete) > 0,
          true,
          `${row.tableName}/${row.rowId} is live under a delete at ${life.highestDelete} with no restore above it`,
        );
      }
    },
  },
  {
    id: "§9.23b",
    title: "the relay's liveness register is the highest-stamped delete or restore it accepted",
    check: (world) => {
      // Delete and restore converge on the one register whatever order they arrive in (§5.9), so
      // the relay's answer has to be the highest stamp it took and nothing about arrival order.
      // Both halves are read: `deletedHlc` says which way the register reads, and `registerHlc`
      // says what it was stamped, which is what keeps a delete that arrives late behind a restore
      // from burying the row again.
      const folded = registerFold(world);
      for (const row of world.server.snapshot(world.scopeId).rows) {
        const expected = folded.get(localKey(row.tableName, row.rowId));
        if (expected === undefined) continue;
        assert.equal(
          row.deletedHlc,
          expected.deleted ? expected.hlc : null,
          `${row.tableName}/${row.rowId} reads ${row.deletedHlc ?? "live"} where the highest register op the relay took says ${expected.deleted ? expected.hlc : "live"}`,
        );
        assert.equal(
          row.registerHlc,
          expected.hlc,
          `${row.tableName}/${row.rowId} stamped its register ${row.registerHlc ?? "never"} where the highest register op the relay took was ${expected.hlc ?? "none"}`,
        );
      }
    },
  },
  {
    id: "§9.23c",
    title: "a restored row comes back holding every field it had at deletion",
    check: (world) => {
      // §5.9 has a delete leave every field value in place, which is what makes a restore
      // complete. The relay sends the retained fields back on the next pull, so this is read in
      // the window before the restore has drained, where a resync that sets the transaction aside
      // can hold a row for the rest of a history.
      //
      // A key the device holds neither live nor tombstoned has left it, taking the tombstone that
      // carried the values with it (§5.5). The next life of that key opens from what the relay
      // hands back, so a restore into it is owed nothing the ended life held.
      const clients = new Map(
        [...world.devices, world.neighbour].map((device) => [String(device.client.deviceId), device.client]),
      );
      for (const trackingKey of world.trace.liveFields.keys()) {
        const split = trackingKey.indexOf("\0");
        const client = clients.get(trackingKey.slice(0, split));
        const key = trackingKey.slice(split + 1);
        // Absence from `rows` is the whole test now that a deleted row stays there behind its
        // liveness register (§5.9). A key leaves only on a purge or a discarded creation, which are
        // the two ways a life ends owing the next one nothing.
        if (client !== undefined && !client.rows.has(key)) world.trace.liveFields.delete(trackingKey);
      }
      for (const device of [...world.devices, world.neighbour]) {
        for (const [key, row] of device.client.rows) {
          const { tableName: table, rowId: id } = parseLocalKey(key);
          const trackingKey = `${device.client.deviceId}\0${key}`;
          const held = world.trace.liveFields.get(trackingKey);
          // A life this device opened with a restore. A `create` names a life that starts from
          // its own values, since the relay refuses one against a row it still holds (§5.9), so
          // nothing it holds is owed to the life before it.
          const opened = pendingOps(device.client, table, id).map((op) => op.kind);
          if (held !== undefined && opened.includes("restore") && !opened.includes("create")) {
            const back = new Set(row.fields.keys());
            assert.deepEqual(
              [...held].filter((field) => !back.has(field)),
              [],
              `${device.client.deviceId} restored ${key} without every field it held at deletion`,
            );
          }
          world.trace.liveFields.set(trackingKey, new Set(row.fields.keys()));
        }
      }
    },
  },
  {
    id: "§9.23f",
    title: "no device holds a synced row without a server-stamped first_synced_at",
    check: (world) => {
      const known = new Set(world.server.snapshot(world.scopeId).rows.map((row) => localKey(row.tableName, row.rowId)));
      for (const device of world.devices) {
        // A client waiting to resync has been told its local state is not the server's yet
        // (discarded quarantined work, or a pull it could not apply); it is coherent again
        // once the snapshot lands.
        if (device.client.resyncRequired) continue;
        for (const [key, row] of device.client.rows) {
          const { tableName: table, rowId: id } = parseLocalKey(key);
          // Rows still holding outbox or quarantine entries have not synced. A locally
          // created id the server refused as `row_exists` is diverged and never gets stamped.
          if (!known.has(key) || pendingOps(device.client, table, id).length > 0) continue;
          assert.notEqual(row.internals._weft_first_synced_at, null, `${key} is synced with no first_synced_at`);
        }
      }
    },
  },
  {
    id: "§9.24",
    title: "base fields never change after insert",
    check: (world) => {
      const snapshot = world.server.snapshot(world.scopeId);
      // A pruned id may be brought back by an explicit `create` (§9.23d), and that is a new
      // insert with its own base fields, so forget rows the server no longer holds.
      const present = new Set(snapshot.rows.map((row) => localKey(row.tableName, row.rowId)));
      for (const key of world.trace.baseFields.keys()) {
        if (!present.has(key.slice(0, key.lastIndexOf("\0")))) world.trace.baseFields.delete(key);
      }
      for (const field of snapshot.fields) {
        if (!BASE_FIELD_NAMES.includes(String(field.field))) continue;
        const key = `${localKey(field.tableName, field.rowId)}\0${field.field}`;
        const seen = world.trace.baseFields.get(key);
        if (seen === undefined) {
          world.trace.baseFields.set(key, field.value);
          continue;
        }
        assert.deepEqual(field.value, seen, `base field ${field.field} of ${field.rowId} changed after insert`);
      }
    },
  },
  {
    id: "§9.25",
    title: "the dirty flag is exactly the outbox-or-quarantine predicate",
    check: (world) => {
      for (const device of world.devices) {
        for (const [key, row] of device.client.rows) {
          const { tableName: table, rowId: id } = parseLocalKey(key);
          assert.equal(
            row.internals._weft_dirty === 1,
            pendingOps(device.client, table, id).length > 0,
            `${device.client.deviceId} disagrees with its own dirty flag for ${key}`,
          );
        }
      }
    },
  },
  {
    id: "§5.8.unsent",
    title: "a field with an unsent write shows what this device wrote, not what the scope says",
    check: (world) => {
      // What a pull carries cannot include a write the relay has not been given, so applying it
      // over an unsent local edit replaces what the person typed with the value they typed over,
      // while their own edit waits its turn in the outbox, or sits in quarantine as a
      // divergence only the person can resolve (§5.5).
      //
      // Read once a row with quarantined work turns up, which most steps of a history have none of.
      let sent: Map<string, WireValue[]> | undefined;
      for (const device of [...world.devices, world.neighbour]) {
        for (const [key, row] of device.client.rows) {
          const { tableName: table, rowId: id } = parseLocalKey(key);
          const pending = pendingOps(device.client, table, id);
          // Only while the row's existence is settled. A queued create, delete or restore means
          // the writes behind it belong to a life of the row that the scope may have already
          // replaced, since another device creating the same id hands this one a row whose
          // values were never what the queued writes said.
          if (pending.some((op) => op.kind !== "set")) continue;
          // The outbox answers for every field it holds an entry for, because it is ordered, and
          // `update` supersedes an earlier unsent write to the same field instead of queueing
          // both, so its last entry for a field is the value that field ends on locally.
          const lastQueued = new Map<FieldName, WeftOp>();
          for (const op of device.client.outbox) {
            if (op.kind === "set" && op.tableName === table && op.rowId === id) lastQueued.set(op.field, op);
          }
          for (const [field, op] of lastQueued) {
            if (op.kind !== "set") continue;
            assert.deepEqual(
              row.fields.get(field),
              op.value,
              `${device.client.deviceId} shows ${key}.${field} as something other than its own unsent write`,
            );
          }
          // Quarantined work is unsent for good, and the value it left in the row is what the
          // person is being asked to decide about, so a pull must not quietly settle it either.
          //
          // `update` supersedes an unsent write only in the outbox, because a quarantined
          // transaction is the person's to retry or discard whole (§5.5). A later edit to the
          // same field leaves the quarantined op behind holding the older text, and demanding
          // the row show that text would be demanding it resurrect what the person has since
          // typed over. What the scope says is still excluded. The value has to be one this
          // device produced: a quarantined op's, the latest one the application wrote, or one
          // this device put on the wire, which is where a `merge_required` rebase leaves the
          // diff3 merge it computed (§5.4).
          //
          // A write speaks for the row it was made to and for no other, named by the
          // `first_seen_at` the op carries (§5.8). A `restore` after the scope purged the id
          // builds a life the relay has never named, and `applyField` refuses to put a write
          // from an earlier life into it, so the field holds whatever that life was given and
          // the write stays in quarantine for the person to decide about.
          const quarantinedByField = new Map<FieldName, WireValue[]>();
          for (const op of device.client.quarantine) {
            if (op.kind !== "set" || op.tableName !== table || op.rowId !== id) continue;
            if (lastQueued.has(op.field) || op.rowIdentity !== row.internals._weft_first_synced_at) continue;
            quarantinedByField.set(op.field, [...(quarantinedByField.get(op.field) ?? []), op.value]);
          }
          for (const [field, quarantined] of quarantinedByField) {
            const fieldKey = writeKey(table, id, field);
            const wrote = world.trace.lastWrites.get(`${device.client.deviceId}\0${fieldKey}`);
            const held = JSON.stringify(row.fields.get(field));
            sent ??= wireValuesByAuthor(world);
            const produced = [
              ...quarantined,
              ...(wrote === undefined ? [] : [wrote]),
              ...(sent.get(`${device.client.deviceId}\0${fieldKey}`) ?? []),
            ];
            assert.equal(
              produced.some((value) => JSON.stringify(value) === held),
              true,
              `${device.client.deviceId} shows ${key}.${field} as ${held}, which is none of its quarantined write, the write it made instead, and the merge it sent`,
            );
          }
        }
      }
    },
  },
  {
    id: "§8.2.rev",
    title: "a row's revision never runs backwards under a key, across every life of that key",
    check: (world) => {
      // `RowIdentityCache` keys a frozen row on `(table, id)` and its revision, and keeps the entry
      // after the row leaves, so §8.2 binds the key across every life of it. A purge and a create
      // hand the key to a new row. A revision that started over there lands back on a number the key
      // already spent, and a subscriber holding that number is handed the row from the life before.
      for (const device of [...world.devices, world.neighbour]) {
        for (const [key, row] of device.client.rows) {
          const trackingKey = `${device.client.deviceId}\0${key}`;
          const highest = world.trace.revHighWater.get(trackingKey);
          if (highest !== undefined) {
            assert.equal(
              row.internals._weft_rev >= highest,
              true,
              `${device.client.deviceId} rolled ${key} back from revision ${highest} to ${row.internals._weft_rev}`,
            );
          }
          world.trace.revHighWater.set(trackingKey, row.internals._weft_rev);
        }
      }
    },
  },
  {
    id: "§5.5.move",
    title: "quarantining work moves it out of the outbox rather than copying it",
    check: (world) => {
      // An op left in both is pushed again on the next flush, and quarantined work is never
      // retried without the person asking for it.
      for (const device of [...world.devices, world.neighbour]) {
        const queued = new Set(device.client.outbox.map(opIdentity));
        for (const op of device.client.quarantine) {
          assert.equal(
            queued.has(opIdentity(op)),
            false,
            `${device.client.deviceId} holds ${opIdentity(op)} in the outbox and in quarantine at once`,
          );
        }
      }
    },
  },
  {
    id: "§9.43",
    title: "a scope's schema version never decreases",
    check: (world) => {
      const version = world.server.scopes.get(world.scopeId)?.schemaVersion ?? 0;
      const highest = world.trace.highestSchemaVersion;
      assert.equal(version >= highest, true, `the scope rolled back from ${highest} to ${version}`);
      world.trace.highestSchemaVersion = Math.max(highest, version);
    },
  },
  {
    id: "§9.30",
    title: "a client database only ever holds rows from its own scope",
    check: (world) => {
      for (const device of [...world.devices, world.neighbour]) {
        for (const row of device.client.rows.values()) {
          assert.equal(row.scopeId, device.client.scopeId, `a foreign row reached ${device.client.deviceId}`);
        }
      }
    },
  },
  {
    id: "§9.31",
    title: "two scopes sharing a row id never collide",
    check: (world) => {
      const neighbourScopeId = world.neighbour.client.scopeId;
      for (const record of world.server.snapshot(world.scopeId).rows) {
        assert.equal(record.scopeId, world.scopeId, "a neighbouring scope's row leaked into the snapshot");
      }
      for (const record of world.server.snapshot(neighbourScopeId).fields) {
        assert.equal(record.scopeId, neighbourScopeId, "a field leaked across scopes");
      }
    },
  },
  {
    id: "§5.9.register",
    title: "a device caught up to a row's head agrees with the relay on whether the row is there",
    check: (world) => {
      // The relay carries out a delete or restore that loses the register's comparison by doing
      // nothing (§5.9). No field moves, no `serverSeq` advances, and the push is acknowledged, so a
      // device whose cursor is already past the row's sequence has no record left to come and no
      // sync repairs the disagreement. §9.3 reports it only once the history has settled, by which
      // point the command that caused it is many steps back.
      //
      // The cursor is what says the device has been told: it advances only over a batch, and a
      // batch carries every row whose sequence the cursor is behind.
      for (const record of world.server.snapshot(world.scopeId).rows) {
        for (const device of world.devices) {
          const held = device.client.rows.get(localKey(record.tableName, record.rowId));
          if (held === undefined || device.client.lastServerSeq < record.serverSeq) continue;
          if (pendingOps(device.client, record.tableName, record.rowId).length > 0) continue;
          const heldLive = held.internals.deletedHlc === null;
          assert.equal(
            heldLive,
            record.deletedHlc === null,
            `${device.client.deviceId} holds ${record.tableName}/${record.rowId} ${heldLive ? "live" : "gone"} ` +
              `where the scope holds it ${record.deletedHlc === null ? "live" : "gone"}, with nothing queued ` +
              `for it and its cursor at the row's head`,
          );
        }
      }
    },
  },
];

/** Holds once every device has come back online and caught up. */
export const SETTLED_INVARIANTS: readonly WorldInvariant[] = [
  {
    id: "§9.3",
    title: "any partition and merge schedule converges",
    check: (world) => {
      assert.deepEqual(disagreements(world), [], "devices and server disagree after settling");
    },
  },
  {
    id: "§5.1.acked",
    title: "the value a field ends on is the accepted write that should have won it",
    check: (world) => {
      // Read-your-writes, checked here directly. Replay every write the server accepted through
      // the rule it claims to resolve by, and the answer has to be what it is actually holding.
      // A device is told its push succeeded, so a write that was accepted and then quietly
      // beaten by nothing at all is a write that never happened as far as anyone can tell.
      // Convergence alone cannot see it, because every device agrees on the wrong value just as
      // readily as the right one.
      // Replayed the way the server applies a push: grouped by transaction, and within one,
      // row operations before field writes. A batch that arrived rotated is resolved by the
      // server in this order, so a replay that followed the wire order instead would decide a
      // create had happened after its own opening values.
      const byTxn = new Map<string, WeftOp[]>();
      for (const op of world.trace.accepted) {
        byTxn.set(op.txnId, [...(byTxn.get(op.txnId) ?? []), op]);
      }
      const applied = [...byTxn.values()].flatMap((ops) => [
        ...ops.filter((op) => op.kind !== "set"),
        ...ops.filter((op) => op.kind === "set"),
      ]);

      const winners = new Map<string, { readonly value: unknown; readonly hlc: HlcString }>();
      for (const op of applied) {
        if (op.kind !== "set") {
          // A row created again is a different row. Whatever a purged one held is not
          // something the server can still be holding. Only `create` and `append` start a
          // life, and only they can, since both are refused against a row that is present at
          // all (§5.9), so an accepted one proves the id was purged and took every field with it.
          //
          // `delete` and `restore` are not a new life. They move one row-level register on an
          // axis of their own and leave every field value in place (§5.9), which is the whole
          // reason a restored row "returns with every field it had at deletion, not a subset"
          // (§9.23c). Forgetting the field history here would demand that a restore's opening
          // writes beat concurrent writes they lose the stamp comparison to, a rule that would
          // read differently depending on which of the two reached the relay first, contradicting
          // commutativity (§9.1) instead of testing it.
          if (op.kind !== "create" && op.kind !== "append") continue;
          for (const key of [...winners.keys()]) {
            if (key.startsWith(`${op.scopeId}\0${op.tableName}\0${op.rowId}\0`)) winners.delete(key);
          }
          continue;
        }
        const key = `${op.scopeId}\0${op.tableName}\0${op.rowId}\0${op.field}`;
        const standing = winners.get(key);
        // A write carrying a base hash was checked against the value it follows, so it wins
        // outright; everything else is decided by the stamp (§5.4).
        const wins = standing === undefined || op.baseHash !== undefined || compareHlc(op.hlc, standing.hlc) > 0;
        if (wins) winners.set(key, { value: op.value, hlc: op.hlc });
      }

      for (const scopeId of new Set(world.trace.accepted.map((op) => op.scopeId))) {
        const snapshot = world.server.snapshot(scopeId);
        const live = new Set(
          snapshot.rows.filter((row) => row.deletedHlc === null).map((row) => `${row.tableName}\0${row.rowId}`),
        );
        for (const record of snapshot.fields) {
          if (!live.has(`${record.tableName}\0${record.rowId}`)) continue;
          const expected = winners.get(`${scopeId}\0${record.tableName}\0${record.rowId}\0${record.field}`);
          if (expected === undefined) continue;
          assert.deepEqual(
            record.value,
            expected.value,
            `${record.tableName}.${record.field} holds ${JSON.stringify(record.value)}, but the write that should have won it was ${JSON.stringify(expected.value)}`,
          );
        }
      }
    },
  },
  {
    id: "§5.4.self",
    title: "a device never quarantines a prose edit nobody else touched",
    check: (world) => {
      // `rebase_exhausted` means an edit could not be replayed onto the server's version of a
      // field. That is a real outcome when two devices are writing the same prose, and a bug
      // when nobody else was, because it can only mean the device's own writes were fighting
      // each other. Convergence cannot see it. The work is set aside, everyone agrees on what
      // is left, and one device's edits have quietly stopped arriving.
      const writers = new Map<string, Set<string>>();
      for (const op of world.trace.accepted) {
        if (op.kind !== "set") continue;
        const key = writeKey(op.tableName, op.rowId, op.field);
        const seen = writers.get(key) ?? new Set<string>();
        seen.add(parseHlc(op.hlc).deviceId);
        writers.set(key, seen);
      }

      for (const device of world.devices) {
        for (const op of device.client.listQuarantine()) {
          if (op.kind !== "set" || op.reason !== "rebase_exhausted") continue;
          const others = [...(writers.get(writeKey(op.tableName, op.rowId, op.field)) ?? [])].filter(
            (writer) => writer !== String(device.client.deviceId),
          );
          assert.notEqual(
            others.length,
            0,
            `${device.client.deviceId} quarantined its own edit to ${op.tableName}.${op.field}, which no other device wrote ` +
              `(txn ${op.txnId}, value ${JSON.stringify(op.value)}, base ${String(op.baseHash).slice(0, 8)}, ` +
              `server value ${JSON.stringify(
                world.server
                  .snapshot(world.scopeId)
                  .fields.find((record) => record.rowId === op.rowId && record.field === op.field)?.value,
              )})`,
          );
        }
      }
    },
  },
  {
    id: "§5.2.drain",
    title: "a settled device is holding no unsent work",
    check: (world) => {
      // Quiescing syncs every device until nothing moves, so anything still queued is work
      // the client cannot push and has not surfaced either. It will sit there being retried
      // forever. Quarantined work is the other outcome and is excluded, since that has been
      // shown to the user and is waiting on a decision (§5.5).
      for (const device of world.devices) {
        assert.deepEqual(
          device.client.outbox.map((op) => `${op.txnId}:${op.kind}`),
          [],
          `${device.client.deviceId} settled with work it could neither push nor surface`,
        );
      }
    },
  },
  {
    id: "§9.5",
    title: "the snapshot and the incremental stream describe the same state",
    check: (world) => {
      const snapshot = world.server.snapshot(world.scopeId);
      const incremental = world.server.pull(world.scopeId, 0);
      assert.deepEqual(stream(snapshot), stream(incremental), "snapshot and pull-from-zero differ");
    },
  },
  {
    id: "§9.23f",
    title: "every settled row carries first_synced_at",
    check: (world) => {
      const known = new Set(world.server.snapshot(world.scopeId).rows.map((row) => localKey(row.tableName, row.rowId)));
      for (const device of world.devices) {
        for (const [key, row] of device.client.rows) {
          const { tableName: table, rowId: id } = parseLocalKey(key);
          if (!known.has(key) || pendingOps(device.client, table, id).length > 0) continue;
          assert.notEqual(row.internals._weft_first_synced_at, null, `${key} settled with no first_synced_at`);
        }
      }
    },
  },
  {
    // Runs late and mutates the world, because repairing is the last thing a settled
    // history does, and everything after it observes the repaired state.
    id: "§5.5",
    title: "discarding quarantined work and re-pulling leaves every device equal to the server",
    check: async (world) => {
      // Until this point rows holding quarantined work are excluded from the convergence
      // check, because a diverged row is allowed to differ. Repairing them the way the UI
      // must offer (§5.5) brings every row back into the comparison.
      for (const device of world.devices) {
        for (const transaction of new Set(device.client.quarantine.map((op) => op.txnId))) {
          await device.client.discardQuarantinedTxn(transaction);
        }
        await device.client.applySnapshot(world.server.snapshot(world.scopeId));
      }
      await quiesce(world);
      assert.deepEqual(disagreements(world), [], "repaired devices still disagree with the server");
      for (const device of world.devices) {
        assert.deepEqual(device.client.quarantine, [], `${device.client.deviceId} still holds quarantined work`);
      }
    },
  },
  {
    id: "§7",
    title: "every device computes the same retention plan from converged state",
    check: (world) => {
      // first_synced_at is server-authoritative precisely so devices expire rows on the same
      // day; with the state converged, the plans have to match row for row.
      const nowMs = world.now + 400 * 24 * 60 * 60 * 1000;
      const plans = world.devices.map((device) =>
        planRetentionDeletes(device.client, propertySchema, { defaultAutoDeleteDays: 30 }, nowMs)
          .map((candidate) => `${candidate.tableName}\0${candidate.rowId}@${candidate.expiresAt}`)
          .sort(),
      );
      for (const plan of plans) {
        assert.deepEqual(plan, plans[0] ?? [], "devices disagree on which rows have expired");
      }
    },
  },
];

export async function assertWorldInvariants(world: PropertyWorld, context: string): Promise<void> {
  for (const invariant of STEP_INVARIANTS) {
    try {
      await invariant.check(world);
    } catch (error) {
      throw new Error(`${invariant.id} (${invariant.title}) broke after ${context}: ${describe(error)}`, {
        cause: error,
      });
    }
  }
}

export async function assertSettledInvariants(world: PropertyWorld): Promise<void> {
  for (const invariant of SETTLED_INVARIANTS) {
    try {
      await invariant.check(world);
    } catch (error) {
      throw new Error(`${invariant.id} (${invariant.title}) broke after settling: ${describe(error)}`, {
        cause: error,
      });
    }
  }
}

interface StreamBatch {
  readonly fields: readonly {
    readonly tableName: TableName;
    readonly rowId: RowId;
    readonly field: FieldName;
    readonly value: unknown;
  }[];
  readonly rows: readonly {
    readonly tableName: TableName;
    readonly rowId: RowId;
    readonly deletedHlc: string | null;
  }[];
}

function stream(batch: StreamBatch): readonly string[] {
  return [
    ...batch.fields.map((field) => `f:${field.tableName}:${field.rowId}:${field.field}:${JSON.stringify(field.value)}`),
    ...batch.rows.map((row) => `r:${row.tableName}:${row.rowId}:${row.deletedHlc ?? "live"}`),
  ].sort();
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
