// Bug: a transaction the server keeps refusing as `clock_skew` is retried forever and is
// never quarantined, because the retry counter is reset by the very call that consumes a
// retry.
//
// Rule violated: §5.5's taxonomy gives clock skew the "Retryable" handling — "Re-stamp with
// corrected clock and retry" — while insisting that quarantine exists so divergence is
// "surfaced in UI" and "must never fail silently". The bound itself is stated numerically
// only for the rebase class (§9.10, "at most 3 retries, then quarantine"), so the rule this
// test asserts is proposed as a new number:
//
//   §9.10a  Every retry class terminates. Work the server refuses on the same ground
//           indefinitely ends in quarantine, where a person can see it — never in an
//           outbox that is retried forever with nothing surfaced.
//
// That this is the intent and not an invention is settled by the code itself:
// packages/weftdb/src/client/index.ts:840 defines `MAX_PUSH_ATTEMPTS = 4` with the comment
// "Rebase and re-stamp each get three tries; the fourth pass exists to notice they failed."
//
// Origin: `applyPushResult` (client/index.ts:388-391) admits a retry when
// `incrementAttempt(op) <= 3`, bumping `outboxAttempts[opKey(op)]` from 0 to 1. It then
// calls `restampTxn` (client/index.ts:772-779), which loops over *every* outbox op sharing
// that txn — the just-incremented op included — and does
// `outboxAttempts.delete(opKey(op)); op.hlc = ...; outboxAttempts.set(opKey(op), 0)`.
// `opKey` (client/index.ts:861-863) is `[txnId, tableName, rowId, kind, field]` and does not
// include the HLC, so the delete and the set hit the very key just incremented and pin it at
// zero. The guard is therefore permanently true. `rebase`, the `merge_required` counterpart,
// never touches `outboxAttempts` — that asymmetry is what marks this as unintended.
//
// Reproduce:
//   pnpm test -- tests/bughunt-skew-retry.test.ts
//   WEFT_PROPERTY_SEED=1 pnpm test -- tests/bughunt-skew-retry.test.ts
// Shrunk counterexample: one create, one flush, against a server that refuses every stamp —
// the outbox still holds all of the transaction's ops and quarantine is empty.
import assert from "node:assert/strict";
import { test } from "vitest";
import fc from "fast-check";
import { rowId, txnId } from "weftdb/core";
import { inProcessTransport } from "weftdb/client";
import { WeftServer } from "weftdb/server";
import {
  AUTO_DELETE_DAYS,
  BASE_NOTES,
  CONSUMED_AT,
  createWorld,
  deviceAt,
  NOTES,
  propertySchemaHash,
  RANK,
  SCENARIO_RUNS,
  STATUS,
  TASKS,
  TITLE,
} from "./property-model.ts";

test("§9.10a work the server always refuses as clock_skew ends in quarantine, not an endless outbox", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 1, max: 4 }),
      fc.integer({ min: 1, max: 6 }),
      fc.string({ minLength: 1, maxLength: 8 }),
      async (rowCount, rounds, title) => {
        // A negative skew threshold refuses every stamp, including one re-stamped to the
        // server's own reported wall clock. That is the shape of a device whose clock the
        // server will not accept however often it corrects itself — a free-running clock, or
        // a threshold configured tighter than the round trip. The point is not the exotic
        // threshold but that the *same* transaction is refused repeatedly on the same
        // ground, which is precisely the case the retry bound exists to end.
        const world = createWorld(1, (now) => new WeftServer(now, -1));
        const device = deviceAt(world, 0);

        for (let index = 0; index < rowCount; index += 1) {
          await device.client.create(
            TASKS,
            rowId(`row-${index}`),
            {
              [TITLE]: `${title}-${index}`,
              [STATUS]: "open",
              [NOTES]: BASE_NOTES,
              [RANK]: `a${index}:seed`,
              [CONSUMED_AT]: world.now,
              [AUTO_DELETE_DAYS]: 30,
            },
            txnId(`create-${index}`),
          );
        }

        for (let round = 0; round < rounds; round += 1) {
          await device.client.syncWith(inProcessTransport(world.server), propertySchemaHash);
        }

        // The rule, asserted over the outcome rather than over the counter: after the client
        // has been given every chance to push, nothing it cannot push is still queued
        // silently. Asserting `outboxAttempts` directly would pin the fix to one mechanism;
        // asserting the count of retries would pin it to one number.
        assert.deepEqual(
          device.client.outbox.map((op) => `${op.txnId}:${op.kind}`),
          [],
          `after ${rounds} sync round(s) the device still holds work it can neither push nor ` +
            `surface (quarantine holds ${device.client.listQuarantine().length} op(s))`,
        );
      },
    ),
    { numRuns: SCENARIO_RUNS },
  );
});
