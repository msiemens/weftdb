// Bug: nothing validates a field value where it is admitted, so a non-finite number written
// through the ordinary typed mutator is accepted into the row and the outbox — and then
// `JSON.stringify` silently renders NaN and both infinities as `null` on the way to the
// relay. The push is acknowledged, the outbox drains, quarantine stays empty, and every
// device converges on a value nobody wrote.
//
// Rule violated: `shared/storage.ts:41-46` states the hazard in its own docstring —
// "`JSON.stringify` renders `NaN` and both infinities as `null`, so three distinct numbers
// and an actual null all reach storage as one value with one hash" — and `assertWireValue`
// exists to refuse exactly that. The defect is where it is called, not what it does. Stated
// as a rule and proposed as a new number:
//
//   §9.48  A value the wire cannot represent is refused where it is written, not where it is
//          serialized. No write is ever acknowledged as some other value.
//
// Origin: `assertWireValue` is reached from exactly two places — `encodeWireValue`
// (shared/storage.ts:47) and `stableHash` (core.ts:341), and the latter hashes the ancestor
// value during a diff3 base check, never the value being admitted. So:
//   - `client/facade.ts:59-67` (`toWireRecord`) passes values through unchecked;
//   - the generated binding (`codegen/index.ts:356-362`) filters only `undefined`;
//   - `WeftClient.create`/`update`/`append`/`restore` (client/index.ts:112-252) build the op
//     with no check;
//   - `client/transport.ts:60` builds the push body with a bare `JSON.stringify({ ops })`.
// The relay's own `isWireValue` (core.ts:191-198) *does* test `Number.isFinite`, but it can
// never fire: the value was laundered to `null` before the request was serialized.
//
// This is an example test rather than a property over generated histories, and deliberately
// so: the world model in `tests/property-model.ts` hands the client and server to each other
// in one heap, so nothing is ever serialized and the corruption cannot occur there at all.
// The bug lives at the transport boundary, which only the relay harness crosses. The values
// themselves are still generated, over the whole set JSON cannot carry.
//
// Two further faces of the same root cause, verified and reported but not asserted here:
// `WebStorageClientStore.save` (client/web-storage.ts:76-131) also skips `encodeWireValue`
// and stores `null`; while `SqliteClientStore.save` (client/sqlite.ts:110-143) throws — and
// because it rewrites the entire outbox on every call while the poisoned op is never removed,
// every later write on any unrelated row throws too and never reaches disk.
//
// Reproduce:
//   pnpm test -- tests/bughunt-wire-values.test.ts
//   WEFT_PROPERTY_SEED=1 pnpm test -- tests/bughunt-wire-values.test.ts
// Shrunk counterexample: one todo whose `auto_delete_days` is set to NaN — the push is
// acknowledged, the outbox drains, quarantine is empty, and the second device pulls `null`.
import assert from "node:assert/strict";
import { test } from "vitest";
import fc from "fast-check";
import { deviceId, fieldName, rowId, tableName, txnId, type FieldName, type WireValue } from "weftdb/core";
import { httpTransport, WeftClient, type AsyncSyncTransport, type FetchLike } from "weftdb/client";
import { WeftServer } from "weftdb/server";
import { createRelayHandler } from "weftdb/server/relay";
import { schemaHash } from "weftdb/schema";
import { schema } from "weftdb-demo-todo/schema";
import { TODO_SCOPE as DEMO_SCOPE } from "weftdb-demo-todo/scope";
import { demoToken, demoVerifier } from "weftdb-demo-shared/auth";

const TODOS = tableName("todos");
const DAYS = fieldName("auto_delete_days");
const HASH = schemaHash(schema);

/**
 * The values JSON cannot carry. `wireArb` in `tests/property-primitives.test.ts:45-60`
 * deliberately excludes exactly these (`fc.double({ noNaN: true, noDefaultInfinity: true })`),
 * and every numeric arbitrary in `tests/property-model.ts` is an `fc.integer`, which is why
 * no existing test reaches this state.
 */
const unrepresentableArb = fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY);

test("§9.48 a write is never acknowledged as a value other than the one written", async () => {
  await fc.assert(
    fc.asyncProperty(unrepresentableArb, async (unrepresentable) => {
      const server = new WeftServer();
      const alpha = new WeftClient(DEMO_SCOPE, deviceId("alpha"), schema);
      const beta = new WeftClient(DEMO_SCOPE, deviceId("beta"), schema);
      const todo = rowId("todo-1");

      await alpha.create(
        TODOS,
        todo,
        { title: "buy milk", notes: "", done: false, rank: "a0", due_at: null, auto_delete_days: 30 } as Record<
          FieldName,
          WireValue
        >,
        txnId("create-todo"),
      );
      await alpha.syncWith(relay(server, demoToken(DEMO_SCOPE, "alpha")), HASH);

      // An ordinary application arithmetic slip: a division by zero reaching a number field.
      // TypeScript's `number` does not exclude it and no runtime guard stands in the way.
      let rejected = false;
      await alpha.update(TODOS, todo, { [DAYS]: unrepresentable }, txnId("bad-days")).catch(() => {
        rejected = true;
      });
      await alpha.syncWith(relay(server, demoToken(DEMO_SCOPE, "alpha")), HASH);
      await beta.syncWith(relay(server, demoToken(DEMO_SCOPE, "beta")), HASH);

      const converged = beta.getRow(TODOS, todo)?.fields.get(DAYS);

      // Either the write was refused — anywhere, by any layer, in a way the client can see —
      // or the value that landed is the value that was written. What must not happen is the
      // silent third outcome: acknowledged, drained, and stored as something else.
      const refused = rejected || alpha.outbox.length > 0 || alpha.listQuarantine().length > 0;
      assert.equal(
        refused || Object.is(converged, unrepresentable),
        true,
        `writing ${String(unrepresentable)} was acknowledged and drained, but the scope converged on ` +
          `${JSON.stringify(converged)} — a value nobody wrote`,
      );
    }),
    { numRuns: 3 },
  );
});

/** The relay's real handler, reached through real Request/Response objects but no socket. */
function relay(server: WeftServer, token: string): AsyncSyncTransport {
  const handler = createRelayHandler({ server, verifier: demoVerifier });
  const fetchLike: FetchLike = async (input, init) =>
    handler(new Request(`http://relay${input.replace(/^\/api/u, "")}`, init));
  return httpTransport({ baseUrl: "/api", token, fetch: fetchLike });
}
