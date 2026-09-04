/**
 * Property suite for the deterministic world model.
 *
 * Properties: fast-check over generated command sequences; invariants and
 * trace theorems are checked after every step.
 * Negatives: hand-built states that each violate exactly one invariant, so
 * an invariant that can never fire is not confused with one that holds.
 * Witnesses: generated traces actually reach the situations the invariants
 * talk about. Against stub cores these fail, as they should.
 */

import fc from "fast-check";

import { assert, describe, test } from "vitest";

import { ackSeqOf, carrierOf, emissionFloor, transmissionPaused } from "../../packages/weftdb/src/core/client/index.ts";
import type {
  ClientDurableState,
  ClientEffect,
  ClientEvent,
  ClientProtocol,
  ClientState,
} from "../../packages/weftdb/src/core/client/index.ts";
import {
  authorHeldIntent,
  createClientProtocol,
  finalizeTerminals,
  heldIntentBytes,
  heldIntentPressure,
  holdLocalMutation,
  openLocalKeys,
} from "../../packages/weftdb/src/core/client/index.ts";
import type {
  HeldIntent,
  HeldIntentPressure,
  LocalMutationIntent,
} from "../../packages/weftdb/src/core/client/index.ts";
import { ABORT_REASON_RETRY_EXHAUSTED, ABORT_REASON_REWIND } from "../../packages/weftdb/src/core/client/retry.ts";
import { createRelayProtocol, receiptKey, writerKey } from "../../packages/weftdb/src/core/relay/index.ts";
import type {
  AttemptNo,
  AttemptReceipt,
  ClientId,
  CreatorRowSeq,
  DeviceTxnSeq,
  Digest,
  Epoch,
  FieldName,
  FieldRecord,
  Hlc,
  LocalTxnRecordId,
  LogicalIntentId,
  RelaySeq,
  RequestId,
  RowUid,
  SchemaGeneration,
  RowRecord,
  SchemaHash,
  SchemaVersion,
  SemanticAttemptBody,
  SessionId,
  TombstoneSeq,
  TxnId,
  WriterFence,
  WriterId,
  AttemptHash,
} from "../../packages/weftdb/src/core/protocol/index.ts";
import { WEFT_PROTOCOL_VERSION } from "../../packages/weftdb/src/core/protocol/index.ts";
import type { WriterState } from "../../packages/weftdb/src/core/relay/index.ts";
import {
  compareHlc,
  createWorldModel,
  fieldKey,
  findWriter,
  hlcEqual,
  rowKey,
  type WorldCommand,
  type WorldInvariant,
  type WorldState,
} from "./world.ts";
import type { ClientEnvelope } from "../../packages/weftdb/src/core/protocol/messages.ts";
import {
  attemptHashOf,
  canonical,
  craftPush,
  craftPushEnvelope,
  createInitialWorld,
  DEFAULT_WORLD_CONFIG,
  demoAuthoringConfig,
  demoLocalMutationModel,
  EXACT_FIELDS,
  GENESIS_CLIENT_IDS,
  GROUNDED_CLIENT_IDS,
  INITIAL_EPOCH,
  LWW_FIELDS,
  initialDurableState,
  encodeRowUid,
  relayConfigFrom,
  scopeOf,
  SCOPE_ID,
  TABLE,
  valueDigest,
  type DemoMutation,
} from "./world.fixtures.ts";
import { createWorldInvariants, FACTORIES_FOR_TESTING, INVARIANTS_FOR_TESTING } from "./world.invariants.ts";
import { drawsArbitrary, type Draw } from "./world.arbitraries.ts";
import { fuzz, parseFuzzArgs } from "./world.fuzz.ts";
import { fuzzCell, searchCell, shrinkViolation } from "./world.harness.ts";
import { BEYOND_SWEEP_TARGETS, searchToward, traceReaches } from "./world.search.ts";
import {
  DUPLICATE_AFTER_MIGRATION_TRACE,
  EMISSION_FLOOR_AFTER_RETIREMENT_TRACE,
  RETRY_EXHAUSTED_TRACE,
} from "./world.fuzz.trace.ts";
import { formatRun, runDraws, runFailed } from "./world.run.ts";
import { initialHistory, stepHistory } from "./world.history.ts";
import {
  buildMutationFixture,
  groundedEpoch,
  groundedSchemaGeneration,
  MUTATION_CASES,
  runMutation,
} from "./world.mutation.ts";

const clientCore = createClientProtocol({ authoring: demoAuthoringConfig });
const relayCore = createRelayProtocol(relayConfigFrom(DEFAULT_WORLD_CONFIG));

const model = createWorldModel<DemoMutation>({
  clientCore,
  relayCore,
  localMutationModel: demoLocalMutationModel,
});

const invariants = createWorldInvariants(DEFAULT_WORLD_CONFIG);

function freshWorld(): WorldState {
  return createInitialWorld((durable) => clientCore.hydrate(durable));
}

/**
 * Multiplies every property's run count for an unattended soak.
 * `WEFT_SOAK=40 pnpm test world.test.ts` runs forty times the usual search.
 * A multiplier rather than a flat override so relative budgets are kept.
 */
const SOAK = Math.max(1, Number(process.env["WEFT_SOAK"] ?? 1));
const runs = (n: number): number => n * SOAK;

/**
 * Trace length for an unattended soak: a separate dial from `WEFT_SOAK`,
 * and the one that reaches the deep machinery. `WEFT_SOAK` buys more traces
 * at the same length; extra seeds at a shallow length re-tread ground
 * already sampled. `fc.array` at `size: "max"` realises about a third of
 * `maxLength`, so depth 1000 is ~340 commands in a typical trace.
 *
 * Kept out of the default run: short traces shrink; a length-1000
 * counterexample minimises far more slowly. Depth 1000 alone costs ~40x
 * the default run, so holding both `WEFT_SOAK` and depth high multiplies
 * wall clock without exploring further.
 *
 *   WEFT_SOAK_DEPTH=1000 WEFT_SOAK=45 pnpm test world.test.ts
 */
const SOAK_DEPTH = Number(process.env["WEFT_SOAK_DEPTH"] ?? 0);
const depth = (n: number): number => (SOAK_DEPTH > 0 ? Math.max(n, SOAK_DEPTH) : n);

/**
 * Pins the search the adversarial property runs, so a reported failure can be
 * replayed. Unset, `fast-check` draws its own seed and the failure reports the
 * one it drew.
 *
 *   WEFT_SEED=1234567 pnpm test world.test.ts
 */
const WORLD_SEED = process.env["WEFT_SEED"] === undefined ? null : Number(process.env["WEFT_SEED"]);

/**
 * §7.13. One local mutation through the real path: the demo schema turns a
 * `DemoMutation` into application intent, and `ClientProtocol.step` authors
 * it. Negatives must start from a transaction the shipping path produces :
 * a fixture-authored one would let a negative pass against a shape the core
 * never emits.
 */
function authorLocally(client: ClientState, mutation: DemoMutation, nowMs: number): ClientState {
  const intent = demoLocalMutationModel.intent(client, mutation, nowMs);
  assert.ok(intent !== null, `the demo schema affords no ${mutation.kind} here`);
  return clientCore.step(client, { kind: "local_mutation", intent, nowMs }).state;
}

// ===========================================================================
// Properties
// ===========================================================================

describe("world model properties", () => {
  test("no invariant or trace theorem fails under an adversarial command sequence", () => {
    // `fc.check`. `fc.assert` reports only the raw shrunk draw integers and
    // discards whatever the property threw. Re-run the shrunk draws here so
    // the failure message is `formatRun`'s breadcrumbs.
    const details = fc.check(
      fc.property(drawsArbitrary(depth(40)), (draws) => {
        const result = runDraws(model, invariants, freshWorld(), draws);
        return !runFailed(result);
      }),
      { numRuns: runs(300), seed: WORLD_SEED ?? undefined },
    );
    if (!details.failed) return;
    const shrunk = details.counterexample?.[0] ?? [];
    const replayed = runDraws(model, invariants, freshWorld(), shrunk);
    // The seed reproduces the whole search; the breadcrumbs say what happened.
    throw new Error(
      `\nWEFT_SEED=${String(details.seed)}\n${shrunk.length} command(s) after ${details.numShrinks} shrinks:\n\n${formatRun(replayed)}\n`,
    );
  });

  test("step is a pure function of (world, command) and mutates nothing", () => {
    fc.assert(
      fc.property(drawsArbitrary(depth(20)), (draws) => {
        const start = freshWorld();
        const first = runDraws(model, invariants, start, draws, {
          stopOnFailure: false,
        });
        const second = runDraws(model, invariants, start, draws, {
          stopOnFailure: false,
        });
        // Same draws, same world produce the same trace, including the notes.
        assert.deepEqual(
          first.steps.map((s) => [s.command, s.traceNotes]),
          second.steps.map((s) => [s.command, s.traceNotes]),
        );
        assert.deepEqual(first.world, second.world);
        return true;
      }),
      { numRuns: runs(60) },
    );
  });

  test("a world is never mutated in place by a step", () => {
    fc.assert(
      fc.property(drawsArbitrary(depth(15)), (draws) => {
        const start = freshWorld();
        const snapshot = structuredClone(start);
        runDraws(model, invariants, start, draws, { stopOnFailure: false });
        assert.deepEqual(start, snapshot);
        return true;
      }),
      { numRuns: runs(40) },
    );
  });

  /**
   * §7.1 / §7.2, §8.30. The relay stores no interpreted copy of a merge
   * declaration; its only relay-visible effect is which universal primitive
   * the client emits. Two field registers in identical states must receive
   * identical verdicts for an identical op, even though one field is
   * declared `lww` and the other `diff3`. Both registers must actually be in
   * the same state or the comparison says nothing. Vacuous while no writer
   * and no live row have been reached.
   */
  test("the relay is blind to which fields the client schema declares diff3", () => {
    fc.assert(
      fc.property(drawsArbitrary(depth(25)), (draws) => {
        const reached = runDraws(model, invariants, freshWorld(), draws, {
          stopOnFailure: false,
        }).world;
        const scope = scopeOf(reached.relay);
        const writerKey = Object.keys(reached.relay.writers).sort()[0];
        const rowKeyName = Object.keys(scope?.rows ?? {}).sort()[0];
        if (writerKey === undefined || rowKeyName === undefined || scope === null) return true;
        const writer = reached.relay.writers[writerKey];
        const row = scope.rows[rowKeyName];
        if (row.liveness.state !== "live") return true;

        // Compared by ADDRESS, not by the relay's map key.
        const heldAddresses = new Set(Object.values(scope.fields).map(fieldKey));
        const absentAt = (field: FieldName): boolean =>
          !heldAddresses.has(fieldKey({ table: row.table, rowUid: row.rowUid, field }));
        const lwwField = LWW_FIELDS.find(absentAt);
        const exactField = EXACT_FIELDS.find(absentAt);
        if (lwwField === undefined || exactField === undefined) return true;

        const probe = (
          field: FieldName,
        ): {
          receipts: readonly AttemptReceipt[];
          fields: number;
        } => {
          const injected = injectPush(reached, writer, row, field);
          const after = model.step(injected.world, {
            kind: "deliver",
            messageId: injected.messageId,
          }).state;
          return {
            receipts: Object.keys(after.relay.receipts)
              .sort()
              .map((k) => after.relay.receipts[k]),
            fields: Object.keys(scopeOf(after.relay)?.fields ?? {}).length,
          };
        };

        const lww = probe(lwwField);
        const diff3 = probe(exactField);
        assert.strictEqual(
          lww.receipts.length,
          diff3.receipts.length,
          "verdict differed for two registers in identical states",
        );
        lww.receipts.forEach((r, i) => {
          assert.strictEqual(r.outcome.kind, diff3.receipts[i].outcome.kind);
          assert.strictEqual(r.terminal, diff3.receipts[i].terminal);
        });
        assert.strictEqual(lww.fields, diff3.fields);
        return true;
      }),
      { numRuns: runs(40) },
    );
  });
});

/** Puts one push for `field` in flight, identical in every other respect. */
function injectPush(
  world: WorldState,
  writer: WriterState,
  row: RowRecord,
  field: FieldName,
): { world: WorldState; messageId: ReturnType<typeof probeMessageId> } {
  const clientKey = Object.keys(world.clients).sort()[0];
  const client = world.clients[clientKey];
  const hlc: Hlc = {
    wallMs: world.nowMs,
    logicalCounter: 0,
    writerId: writer.writerId,
  };
  const body = {
    protocolVersion: 1 as const,
    writerId: writer.writerId,
    deviceTxnSeq: (Number(writer.processedTxnSeq) + 1) as DeviceTxnSeq,
    txnId: "txn:probe" as TxnId,
    attemptNo: 0 as AttemptNo,
    authoredEpoch: world.relay.scopes[String(SCOPE_ID)].epoch,
    authoredSchemaGeneration: world.relay.scopes[String(SCOPE_ID)].schemaGeneration,
    kind: "mutation" as const,
    ops: [
      {
        kind: "set" as const,
        mode: "lww" as const,
        table: row.table,
        rowUid: row.rowUid,
        field,
        value: canonical("probe"),
        hlc,
      },
    ],
  };
  const messageId = probeMessageId();
  return {
    world: {
      ...world,
      network: [
        ...world.network,
        {
          id: messageId,
          direction: "client_to_relay",
          clientId: client.durable.clientId,
          envelope: {
            kind: "session_envelope",
            scopeId: SCOPE_ID,
            sessionId: (client.ephemeral.sessionId ?? "sess:probe") as never,
            requestId: "req:probe" as never,
            body: {
              kind: "push",
              writerId: writer.writerId,
              writerFence: writer.fence,
              receiptAckSeq: writer.acknowledgedReceiptSeq,
              attempt: body,
              attemptHash: "h:probe" as AttemptHash,
            },
          },
        },
      ],
    },
    messageId,
  };
}

function probeMessageId() {
  return "probe:0" as never;
}

// ===========================================================================
// Shrinking evidence
// ===========================================================================

/** A genesis client's `local_mutation`, its handshake request, the response, then the push. */
const GENESIS_MINIMUM_COMMANDS = 4;

describe("shrinking", () => {
  /**
   * Injected defect that needs two local transactions. A grounded client
   * reaches that in two commands. §2.12 holds a genesis client's writes until
   * a handshake completes, so `c3` needs its request and response delivered
   * first and cannot go below four. Which client the search lands on is not
   * fixed, so both minima count. If shrinking only removed trailing commands
   * or only simplified draw values, this would still report a long sequence.
   */
  test("a two-command defect shrinks to a minimal counterexample", () => {
    const saboteur = createWorldModel<DemoMutation>({
      // §7.13 authoring lives in the client core. Sabotaging the world's
      // mutation model would only change application intent, and the core
      // would still author a correct transaction.
      clientCore: sabotagedCore((durable) => {
        const keys = Object.keys(durable.pendingTransactions).sort();
        if (keys.length < 2) return durable;
        // Break §2.13: point a pending dependency at a record that is not
        // retained. `inv_pending_refs_consistent` must catch it.
        const victimKey = keys[1];
        const victim = durable.pendingTransactions[victimKey];
        return {
          ...durable,
          pendingTransactions: {
            ...durable.pendingTransactions,
            [victimKey]: {
              ...victim,
              opMetadata: victim.opMetadata.map((m) => ({
                ...m,
                baseSource: {
                  kind: "pending" as const,
                  localTxnRecordId: "ltr:vanished" as never,
                  opIndex: 0,
                },
              })),
            },
          },
        };
      }),
      relayCore,
      localMutationModel: demoLocalMutationModel,
    });

    const found = shrinkCounterexample(saboteur, 300);
    assert.ok(found !== null, "the injected defect was never found");
    const shrunk = found.draws;
    assert.ok(
      shrunk.length <= GENESIS_MINIMUM_COMMANDS,
      `expected at most ${GENESIS_MINIMUM_COMMANDS} commands, got ${shrunk.length}:\n${found.report}`,
    );

    // The replayed counterexample must be readable. Raw shrunk draw
    // integers hide the command that failed.
    const replayed = runDraws(saboteur, invariants, freshWorld(), shrunk);
    const text = formatRun(replayed);
    assert.match(text, /local_mutation/);
    assert.match(text, /inv_pending_refs_consistent/);
  });

  test("a one-command defect shrinks to a one-command counterexample", () => {
    const saboteur = createWorldModel<DemoMutation>({
      clientCore: sabotagedCore((durable) => {
        // Break §2.12: store a record under a key that is not its own id.
        const entries = Object.entries(durable.pendingTransactions);
        if (entries.length === 0) return durable;
        const moved: Record<string, (typeof entries)[number][1]> = {};
        for (const [key, txn] of entries) moved[`moved/${key}`] = txn;
        return { ...durable, pendingTransactions: moved };
      }),
      relayCore,
      localMutationModel: demoLocalMutationModel,
    });

    const found = shrinkCounterexample(saboteur, 200);
    assert.ok(found !== null, "the injected defect was never found");
    assert.strictEqual(found.draws.length, 1);
  });
});

/**
 * A client core that authors correctly and then corrupts its own durable
 * state, for exactly one event kind. Corruption runs only after
 * `local_mutation`, so the defect appears once per generated mutation and
 * the shrinker has a clean minimum.
 */
function sabotagedCore(corrupt: (durable: ClientDurableState) => ClientDurableState): ClientProtocol {
  return {
    config: clientCore.config,
    hydrate: (durable) => clientCore.hydrate(durable),
    step(state, event) {
      const transition = clientCore.step(state, event);
      if (event.kind !== "local_mutation") return transition;
      return {
        ...transition,
        state: {
          durable: corrupt(transition.state.durable),
          ephemeral: transition.state.ephemeral,
        },
      };
    },
  };
}

/**
 * Runs the main property against a broken model and returns the shrunk
 * draw list. The raw failing run is up to 40 commands; what comes back
 * must be the minimum that still reproduces.
 */
function shrinkCounterexample(
  broken: typeof model,
  numRuns: number,
): {
  readonly draws: readonly Draw[];
  readonly report: string;
  readonly shrinks: number;
} | null {
  // `fc.check` rather than `fc.assert`: assert throws a formatted Error and
  // does not expose the shrunk input, which is what this test is checking.
  const details = fc.check(
    fc.property(drawsArbitrary(depth(40)), (draws) => {
      const result = runDraws(broken, invariants, freshWorld(), draws);
      if (runFailed(result)) throw new Error(formatRun(result));
      return true;
    }),
    { numRuns },
  );
  if (!details.failed) return null;
  const counterexample = details.counterexample;
  if (counterexample === null) return null;
  return {
    draws: counterexample[0],
    report: details.errorInstance instanceof Error ? details.errorInstance.message : String(details.errorInstance),
    shrinks: details.numShrinks,
  };
}

// ===========================================================================
// Negatives: each invariant must actually be able to fire
// ===========================================================================

function fires(invariant: WorldInvariant, world: WorldState, needle: string): void {
  const failure = invariant.check(world);
  assert.ok(failure !== null, `${invariant.name} did not fire on a state that violates it`);
  assert.match(failure.detail, new RegExp(needle));
}

function holds(invariant: WorldInvariant, world: WorldState): void {
  const failure = invariant.check(world);
  assert.strictEqual(
    failure === null,
    true,
    `${invariant.name} fired on a clean state: ${failure === null ? "" : failure.detail}`,
  );
}

const ROW_UID = encodeRowUid("w-c1" as WriterId, 1 as CreatorRowSeq);

function liveRow(overrides: Partial<RowRecord> = {}): RowRecord {
  return {
    scopeId: SCOPE_ID,
    table: TABLE,
    rowUid: ROW_UID,
    liveness: {
      state: "live",
      hlc: { wallMs: 10, logicalCounter: 0, writerId: "w-c1" as WriterId },
    },
    relaySeq: 1 as RelaySeq,
    ...overrides,
  };
}

function fieldRecord(overrides: Partial<FieldRecord> = {}): FieldRecord {
  return {
    scopeId: SCOPE_ID,
    table: TABLE,
    rowUid: ROW_UID,
    field: "title" as FieldName,
    value: canonical("alpha"),
    hlc: { wallMs: 10, logicalCounter: 1, writerId: "w-c1" as WriterId },
    relaySeq: 1 as RelaySeq,
    ...overrides,
  };
}

function receipt(overrides: Partial<AttemptReceipt> = {}): AttemptReceipt {
  return {
    scopeId: SCOPE_ID,
    writerId: "w-c1" as WriterId,
    deviceTxnSeq: 1 as DeviceTxnSeq,
    txnId: "txn:1" as TxnId,
    attemptNo: 0 as AttemptNo,
    attemptHash: "h:1" as AttemptHash,
    outcomeEpoch: INITIAL_EPOCH,
    terminal: true,
    outcome: { kind: "committed", changedCurrentState: true, opDispositions: [] },
    outcomeRelaySeq: 1 as RelaySeq,
    ...overrides,
  };
}

function writerState(overrides: Partial<WriterState> = {}): WriterState {
  return {
    scopeId: SCOPE_ID,
    writerId: "w-c1" as WriterId,
    installationId: "inst-c1" as never,
    epoch: INITIAL_EPOCH,
    processedTxnSeq: 1 as DeviceTxnSeq,
    acknowledgedReceiptSeq: 1 as DeviceTxnSeq,
    maxCreatedRowSeq: 1 as CreatorRowSeq,
    fence: 1 as WriterFence,
    status: "active",
    lastSeenRelayMs: 1000,
    openSlot: null,
    ...overrides,
  };
}

type ScopeRecords = Pick<WorldState["relay"]["scopes"][string], "rows" | "fields">;

/** `rows`/`fields` route onto the fixture's one scope; everything else patches `RelayState` directly. */
function withRelay(
  base: WorldState,
  patch: Partial<Omit<WorldState["relay"], "scopes">> & Partial<ScopeRecords>,
): WorldState {
  const { rows, fields, ...rest } = patch;
  let relay = { ...base.relay, ...rest };
  if (rows !== undefined || fields !== undefined) {
    const scope = relay.scopes[String(SCOPE_ID)];
    relay = {
      ...relay,
      scopes: {
        ...relay.scopes,
        [String(SCOPE_ID)]: {
          ...scope,
          ...(rows !== undefined ? { rows } : {}),
          ...(fields !== undefined ? { fields } : {}),
        },
      },
    };
  }
  return { ...base, relay };
}

function withScope(base: WorldState, patch: Partial<WorldState["relay"]["scopes"][string]>): WorldState {
  return {
    ...base,
    relay: {
      ...base.relay,
      scopes: {
        ...base.relay.scopes,
        [String(SCOPE_ID)]: { ...base.relay.scopes[String(SCOPE_ID)], ...patch },
      },
    },
  };
}

describe("invariant negatives", () => {
  test("the initial world satisfies every invariant", () => {
    const failures = model.checkInvariants(freshWorld(), invariants);
    assert.deepEqual(
      failures.map((f) => `${f.name}: ${f.detail}`),
      [],
    );
  });

  test("inv_server_seq_bound [§4.1, §8.31]", () => {
    const w = withRelay(freshWorld(), {
      rows: { r: liveRow({ relaySeq: 9 as RelaySeq }) },
    });
    fires(INVARIANTS_FOR_TESTING.inv_server_seq_bound, w, "relaySeq 9");
  });

  test("inv_no_orphan_fields [§2.14]", () => {
    const w = withRelay(freshWorld(), { fields: { f: fieldRecord() } });
    fires(INVARIANTS_FOR_TESTING.inv_no_orphan_fields, w, "has no row record");
  });

  test("inv_tombstone_floor [§6.9, §8.27]", () => {
    const w = withScope(
      withRelay(freshWorld(), {
        rows: {
          r: liveRow({
            liveness: {
              state: "deleted",
              hlc: { wallMs: 11, logicalCounter: 0, writerId: "w-c1" as WriterId },
              tombstoneSeq: 2 as TombstoneSeq,
              tombstonedAtRelayMs: 500,
            },
          }),
        },
      }),
      { tombstoneFloorSeq: 5 as TombstoneSeq, relaySeq: 9 as RelaySeq },
    );
    fires(INVARIANTS_FOR_TESTING.inv_tombstone_floor, w, "survives with tombstoneSeq");
  });

  // The live-row case of §4.12/§4.13 is now a type invariant
  // (`LivenessRegister`'s "live" variant has no `tombstoneSeq`). What remains
  // checkable is a positive tombstone generation, exercised below.
  test("inv_tombstone_generation_shape [§4.12, §4.13, §8.26]", () => {
    const w = withRelay(freshWorld(), {
      rows: {
        r: liveRow({
          liveness: {
            state: "deleted",
            hlc: { wallMs: 11, logicalCounter: 0, writerId: "w-c1" as WriterId },
            tombstoneSeq: 0 as TombstoneSeq,
            tombstonedAtRelayMs: 500,
          },
        }),
      },
    });
    fires(INVARIANTS_FOR_TESTING.inv_tombstone_generation_shape, w, "deleted row .* has tombstoneSeq=0");
  });

  test("inv_tombstone_age_relay_sourced [§6.6, §8.28]", () => {
    const w = withRelay(freshWorld(), {
      rows: {
        r: liveRow({
          liveness: {
            state: "deleted",
            hlc: { wallMs: 11, logicalCounter: 0, writerId: "w-c1" as WriterId },
            tombstoneSeq: 2 as TombstoneSeq,
            // The relay's safe time in the initial fixture is 1000.
            tombstonedAtRelayMs: 99_999,
          },
        }),
      },
    });
    fires(INVARIANTS_FOR_TESTING.inv_tombstone_age_relay_sourced, w, "relay safe time");
  });

  // The writer map key is the relay's scope-prefixed `writerKey`, not the
  // bare writer id. Looking writers up by unqualified `writerId` never
  // matches a `scopeId + writerId` map key, so these tests would pass vacuously.
  const W_KEY = writerKey(SCOPE_ID, "w-c1" as WriterId);

  test("inv_row_uid_below_watermark [§2.6, §8.8]", () => {
    const w = withRelay(freshWorld(), {
      rows: {
        r: liveRow({
          rowUid: encodeRowUid("w-c1" as WriterId, 7 as CreatorRowSeq),
        }),
      },
      writers: { [W_KEY]: writerState() },
    });
    fires(INVARIANTS_FOR_TESTING.inv_row_uid_below_watermark, w, "maxCreatedRowSeq");
  });

  test("inv_terminal_absorbing [§3.9, §8.3, §8.12]: terminal receipt and later attempts", () => {
    const base = freshWorld();
    const aboveProcessed = withRelay(base, {
      writers: {
        [W_KEY]: writerState({ processedTxnSeq: 0 as DeviceTxnSeq, acknowledgedReceiptSeq: 0 as DeviceTxnSeq }),
      },
      receipts: { a: receipt() },
    });
    fires(INVARIANTS_FOR_TESTING.inv_terminal_absorbing, aboveProcessed, "sits above processedTxnSeq");

    // §3.11's legitimate retention: an earlier retryable attempt survives
    // alongside the later terminal attempt. A weaker "no retryable receipt
    // at/below processedTxnSeq" encoding rejected this shape wrongly.
    const legitimateRetention = withRelay(base, {
      writers: {
        [W_KEY]: writerState({ processedTxnSeq: 1 as DeviceTxnSeq, acknowledgedReceiptSeq: 0 as DeviceTxnSeq }),
      },
      receipts: {
        a: receipt({
          attemptNo: 0 as AttemptNo,
          terminal: false,
          outcome: { kind: "merge_required", conflicts: [] },
        }),
        b: receipt({ attemptNo: 1 as AttemptNo, attemptHash: "h:2" as AttemptHash }),
      },
    });
    holds(INVARIANTS_FOR_TESTING.inv_terminal_absorbing, legitimateRetention);

    // A stored receipt naming an attempt at or after the slot's terminal
    // attempt: impossible under §3.9, since a terminal slot refuses every
    // further push.
    const pastTerminalAttempt = withRelay(base, {
      writers: {
        [W_KEY]: writerState({ processedTxnSeq: 1 as DeviceTxnSeq, acknowledgedReceiptSeq: 0 as DeviceTxnSeq }),
      },
      receipts: {
        a: receipt({ attemptNo: 1 as AttemptNo }),
        b: receipt({
          attemptNo: 2 as AttemptNo,
          attemptHash: "h:2" as AttemptHash,
          terminal: false,
          outcome: { kind: "merge_required", conflicts: [] },
        }),
      },
    });
    fires(INVARIANTS_FOR_TESTING.inv_terminal_absorbing, pastTerminalAttempt, "the slot is absorbed");
  });

  test("inv_receipts_above_ack_watermark [§3.11]", () => {
    // §3.11: ack GC drops a writer's receipts through acknowledgedReceiptSeq
    // uniformly, terminal or not, so nothing may be stored at or below it :
    // regardless of processedTxnSeq.
    const w = withRelay(freshWorld(), {
      writers: {
        [W_KEY]: writerState({ processedTxnSeq: 3 as DeviceTxnSeq, acknowledgedReceiptSeq: 2 as DeviceTxnSeq }),
      },
      receipts: {
        a: receipt({
          terminal: false,
          outcome: { kind: "merge_required", conflicts: [] },
        }),
      },
    });
    fires(INVARIANTS_FOR_TESTING.inv_receipts_above_ack_watermark, w, "ack GC should have dropped it");
  });

  test("inv_one_terminal_per_slot [§3.10, §8.2]", () => {
    const w = withRelay(freshWorld(), {
      writers: { "w-c1": writerState() },
      receipts: {
        a: receipt(),
        b: receipt({ attemptNo: 1 as AttemptNo, attemptHash: "h:2" as AttemptHash }),
      },
    });
    fires(INVARIANTS_FOR_TESTING.inv_one_terminal_per_slot, w, "two terminal receipts");
  });

  test("inv_retryable_set_is_narrow [§3.10]: both directions", () => {
    const terminalWithRetryableOutcome = withRelay(freshWorld(), {
      writers: { "w-c1": writerState() },
      receipts: {
        a: receipt({ terminal: true, outcome: { kind: "merge_required", conflicts: [] } }),
      },
    });
    fires(
      INVARIANTS_FOR_TESTING.inv_retryable_set_is_narrow,
      terminalWithRetryableOutcome,
      "terminal but carries retryable outcome",
    );

    const retryableWithTerminalOutcome = withRelay(freshWorld(), {
      writers: {
        "w-c1": writerState({ processedTxnSeq: 0 as DeviceTxnSeq, acknowledgedReceiptSeq: 0 as DeviceTxnSeq }),
      },
      receipts: { a: receipt({ terminal: false }) },
    });
    fires(
      INVARIANTS_FOR_TESTING.inv_retryable_set_is_narrow,
      retryableWithTerminalOutcome,
      "retryable but carries terminal outcome",
    );
  });

  test("inv_conflicts_are_terminal [§3.10]", () => {
    const w = withRelay(freshWorld(), {
      writers: {
        [W_KEY]: writerState({ processedTxnSeq: 0 as DeviceTxnSeq, acknowledgedReceiptSeq: 0 as DeviceTxnSeq }),
      },
      receipts: {
        a: receipt({
          terminal: false,
          outcome: {
            kind: "rejected",
            disposition: "missing_row",
            failedOpIndex: 0,
            detail: null,
          },
        }),
      },
    });
    fires(INVARIANTS_FOR_TESTING.inv_conflicts_are_terminal, w, "is not terminal");
  });

  test("inv_open_slot_binding [§3.8, §8.35]", () => {
    const w = withRelay(freshWorld(), {
      writers: {
        [W_KEY]: writerState({
          processedTxnSeq: 0 as DeviceTxnSeq,
          acknowledgedReceiptSeq: 0 as DeviceTxnSeq,
          openSlot: {
            txnId: "txn:other" as TxnId,
            attemptNo: 0 as AttemptNo,
            attemptHash: "h:1" as AttemptHash,
            retryableCount: 1,
          },
        }),
      },
      receipts: {
        a: receipt({
          terminal: false,
          outcome: { kind: "merge_required", conflicts: [] },
        }),
      },
    });
    fires(INVARIANTS_FOR_TESTING.inv_open_slot_binding, w, "txnId");
  });

  // §3.11, §8.36. `inv_receipt_bound` counts a writer's own receipts by
  // `(scopeId, writerId)`, not by map key. Both directions: it fires when
  // the writer holds too many, and it does not miscount a foreign writer's
  // receipts against it.
  test("inv_receipt_bound [§3.11, §8.36]: counts by (scopeId, writerId), both directions", () => {
    const factory = FACTORIES_FOR_TESTING.makeReceiptBound(DEFAULT_WORLD_CONFIG);
    const bound =
      DEFAULT_WORLD_CONFIG.maxUnackedTerminalSlotsPerWriter * (DEFAULT_WORLD_CONFIG.maxRetryableReceiptsPerSlot + 1) +
      DEFAULT_WORLD_CONFIG.maxRetryableReceiptsPerSlot;

    const ownReceipts: Record<string, AttemptReceipt> = {};
    for (let i = 0; i <= bound; i += 1) {
      ownReceipts[`a${i}`] = receipt({ attemptHash: `h${i}` as AttemptHash });
    }
    fires(factory, withRelay(freshWorld(), { writers: { [W_KEY]: writerState() }, receipts: ownReceipts }), "retains");

    const foreignReceipts: Record<string, AttemptReceipt> = {};
    for (let i = 0; i <= bound; i += 1) {
      foreignReceipts[`a${i}`] = receipt({
        writerId: "someone-else" as WriterId,
        attemptHash: `h${i}` as AttemptHash,
      });
    }
    holds(factory, withRelay(freshWorld(), { writers: { [W_KEY]: writerState() }, receipts: foreignReceipts }));
  });

  test("inv_schema_selection_is_registered [§7.5]", () => {
    const w = withScope(freshWorld(), {
      schemaVersion: 7 as SchemaVersion,
      schemaHash: "sha-v7" as SchemaHash,
    });
    fires(INVARIANTS_FOR_TESTING.inv_schema_selection_is_registered, w, "not in the registry");
  });

  test("inv_pinned_selection_stable [§7.7]", () => {
    const w = withScope(freshWorld(), {
      schemaPinned: true,
      pinnedVersion: 1 as SchemaVersion,
      schemaVersion: 1 as SchemaVersion,
    });
    holds(INVARIANTS_FOR_TESTING.inv_pinned_selection_stable, w);

    const drifted = withScope(freshWorld(), {
      schemaPinned: true,
      pinnedVersion: 1 as SchemaVersion,
      schemaVersion: 2 as SchemaVersion,
      schemaHash: "sha-v2" as SchemaHash,
      schemaRegistry: {
        "1": { hash: "sha-v1" as SchemaHash, firstGeneration: 1 as never },
        "2": { hash: "sha-v2" as SchemaHash, firstGeneration: 1 as never },
      },
    });
    fires(INVARIANTS_FOR_TESTING.inv_pinned_selection_stable, drifted, "currently selects");
  });

  test("inv_equal_version_agrees [§5.11, §5.12, §8.9]", () => {
    const base = freshWorld();
    const clientKey = Object.keys(base.clients).sort()[0];
    const client = base.clients[clientKey];
    const w: WorldState = withRelay(
      {
        ...base,
        clients: {
          ...base.clients,
          [clientKey]: {
            ...client,
            durable: {
              ...client.durable,
              shadow: {
                epoch: INITIAL_EPOCH,
                rows: {},
                // Same address, same HLC, different bytes.
                fields: {
                  [fieldKey({ table: TABLE, rowUid: ROW_UID, field: "title" as FieldName })]: fieldRecord({
                    value: canonical("DIFFERENT"),
                  }),
                },
              },
            },
          },
        },
      },
      { rows: { r: liveRow() }, fields: { f: fieldRecord() } },
    );
    fires(INVARIANTS_FOR_TESTING.inv_equal_version_agrees, w, "at one HLC holds two values");
  });

  test("inv_local_identity_independent [§2.12]", () => {
    const base = freshWorld();
    const clientKey = Object.keys(base.clients).sort()[0];
    const mutated = authorLocally(
      base.clients[clientKey],
      { kind: "create_row", field: "title" as FieldName, value: "a" },
      base.nowMs,
    );
    const [only] = Object.entries(mutated.durable.pendingTransactions);
    const w: WorldState = {
      ...base,
      clients: {
        ...base.clients,
        [clientKey]: {
          ...mutated,
          durable: {
            ...mutated.durable,
            pendingTransactions: { "wrong/key": only[1] },
          },
        },
      },
    };
    fires(INVARIANTS_FOR_TESTING.inv_local_identity_independent, w, "calls itself");

    // §2.12 held intent is local transaction storage too, keyed the same
    // way. Misfiling it loses the identity it was accepted under.
    const held: WorldState = {
      ...base,
      clients: {
        ...base.clients,
        [clientKey]: {
          ...mutated,
          durable: {
            ...mutated.durable,
            pendingTransactions: {},
            heldIntents: {
              "wrong/key": {
                localTxnRecordId: "L-held" as LocalTxnRecordId,
                logicalIntentId: "G-held" as LogicalIntentId,
                intent: { ops: [{ kind: "create", table: TABLE }] },
                reservedRows: [],
                acceptedAtRevision: mutated.durable.revision,
              },
            },
          },
        },
      },
    };
    fires(
      INVARIANTS_FOR_TESTING.inv_local_identity_independent,
      held,
      "held intent stored at 'wrong/key' calls itself",
    );
  });

  test("inv_slot_state_coherent [§3.8, §3.9, §5.5, §8.12]", () => {
    const base = freshWorld();
    const clientKey = Object.keys(base.clients).sort()[0];
    const mutated = authorLocally(
      base.clients[clientKey],
      { kind: "create_row", field: "title" as FieldName, value: "a" },
      base.nowMs,
    );
    const [key, txn] = Object.entries(mutated.durable.pendingTransactions)[0];
    // §5.5: finalized while the cursor is still below outcomeRelaySeq.
    const w: WorldState = {
      ...base,
      clients: {
        ...base.clients,
        [clientKey]: {
          ...mutated,
          durable: {
            ...mutated.durable,
            pendingTransactions: {
              [key]: {
                ...txn,
                slotState: {
                  kind: "terminal_finalized",
                  terminalAttemptNo: 0 as AttemptNo,
                  receipt: receipt({
                    writerId: txn.writerId,
                    deviceTxnSeq: txn.deviceTxnSeq,
                    outcomeRelaySeq: 42 as RelaySeq,
                  }),
                },
              },
            },
          },
        },
      },
    };
    fires(INVARIANTS_FOR_TESTING.inv_slot_state_coherent, w, "below outcomeRelaySeq");

    // §2.9 / §5.16 the same shape is not a violation once the receipt belongs
    // to an abandoned epoch: a relay sequence numbers one epoch's history, so
    // after a §1.4 restoration the replacement shadow's cursor and an
    // old-epoch outcome sequence measure different histories. Without this
    // direction, scoping the check and breaking it look identical.
    const crossEpoch: WorldState = {
      ...w,
      clients: {
        ...w.clients,
        [clientKey]: {
          ...w.clients[clientKey],
          durable: {
            ...w.clients[clientKey].durable,
            pendingTransactions: {
              [key]: {
                ...txn,
                slotState: {
                  kind: "terminal_finalized",
                  terminalAttemptNo: 0 as AttemptNo,
                  receipt: receipt({
                    writerId: txn.writerId,
                    deviceTxnSeq: txn.deviceTxnSeq,
                    outcomeRelaySeq: 42 as RelaySeq,
                    outcomeEpoch: `${String(INITIAL_EPOCH)}/abandoned` as Epoch,
                  }),
                },
              },
            },
          },
        },
      },
    };
    holds(INVARIANTS_FOR_TESTING.inv_slot_state_coherent, crossEpoch);
  });

  test("inv_pending_refs_consistent [§2.13, §3.19, §8.22, §8.25]", () => {
    const base = freshWorld();
    const clientKey = Object.keys(base.clients).sort()[0];
    const created = authorLocally(
      base.clients[clientKey],
      { kind: "create_row", field: EXACT_FIELDS[0], value: "a" },
      base.nowMs,
    );
    const edited = authorLocally(
      created,
      { kind: "exact_edit", targetIndex: 0, field: EXACT_FIELDS[0], value: "b" },
      base.nowMs,
    );
    const referring = Object.values(edited.durable.pendingTransactions).find((t) =>
      t.opMetadata.some((m) => m.baseSource?.kind === "pending"),
    );
    if (referring === undefined) {
      throw new Error("the mutation model produced no PENDING reference");
    }

    // Re-stamp the referenced op without re-stamping the reference: §6.4's
    // suffix repair done wrong. A range-only check would not notice.
    const pendingMeta = referring.opMetadata.find((m) => m.baseSource?.kind === "pending");
    if (pendingMeta === undefined || pendingMeta.baseSource?.kind !== "pending") {
      throw new Error("the referring record lost its PENDING reference");
    }
    const targetKey = String(pendingMeta.baseSource.localTxnRecordId);
    const targetTxn = edited.durable.pendingTransactions[targetKey];
    if (targetTxn === undefined) throw new Error("no referenced record");
    const targetBody = targetTxn.attempts[0].semanticBody;
    assert.strictEqual(targetBody.kind, "mutation");
    const rebased = {
      ...targetTxn,
      attempts: [
        {
          ...targetTxn.attempts[0],
          semanticBody: {
            ...targetBody,
            ops: (targetBody as { ops: readonly { hlc: Hlc }[] }).ops.map((op) => ({
              ...op,
              hlc: { ...op.hlc, logicalCounter: op.hlc.logicalCounter + 100 },
            })),
          } as never,
        },
      ],
    };
    const w: WorldState = {
      ...base,
      clients: {
        ...base.clients,
        [clientKey]: {
          ...edited,
          durable: {
            ...edited.durable,
            pendingTransactions: {
              ...edited.durable.pendingTransactions,
              [targetKey]: rebased,
            },
          },
        },
      },
    };
    fires(INVARIANTS_FOR_TESTING.inv_pending_refs_consistent, w, "no longer equals the HLC");
  });

  test("inv_relay_base_is_newest [§2.13]", () => {
    const base = freshWorld();
    const clientKey = Object.keys(base.clients).sort()[0];
    const client = base.clients[clientKey];
    const field = EXACT_FIELDS[0];
    const rowAddress = { table: TABLE, rowUid: ROW_UID };
    const synced: ClientState = {
      ...client,
      durable: {
        ...client.durable,
        shadow: {
          ...client.durable.shadow,
          rows: { ...client.durable.shadow.rows, [rowKey(rowAddress)]: liveRow() },
          fields: {
            ...client.durable.shadow.fields,
            [fieldKey({ ...rowAddress, field })]: fieldRecord({
              field,
              value: canonical("A"),
              hlc: { wallMs: 5, logicalCounter: 0, writerId: "w-remote" as WriterId },
            }),
          },
        },
      },
    };

    // §4.10: T1 writes A -> B and stays unresolved; T2 is authored while T1's
    // B is the newest live version, ahead of the shadow's still-unmoved A.
    const t1 = authorLocally(synced, { kind: "exact_edit", targetIndex: 0, field, value: "B" }, base.nowMs);
    const t2 = authorLocally(t1, { kind: "exact_edit", targetIndex: 0, field, value: "C" }, base.nowMs + 1);

    const w: WorldState = { ...base, clients: { ...base.clients, [clientKey]: t2 } };
    holds(INVARIANTS_FOR_TESTING.inv_relay_base_is_newest, w);
  });

  test("inv_below_floor_needs_snapshot [§5.7]", () => {
    const base = freshWorld();
    const clientKey = Object.keys(base.clients).sort()[0];
    const client = base.clients[clientKey];
    const w: WorldState = {
      ...base,
      clients: {
        ...base.clients,
        [clientKey]: {
          ...client,
          durable: {
            ...client.durable,
            lastRelaySeq: 1 as RelaySeq,
            tombstoneFloorSeq: 5 as TombstoneSeq,
            resyncRequired: false,
          },
        },
      },
    };
    fires(INVARIANTS_FOR_TESTING.inv_below_floor_needs_snapshot, w, "resyncRequired is false");
  });

  test("inv_cursor_bound [§5.7, §8.19]", () => {
    const base = freshWorld();
    const clientKey = Object.keys(base.clients).sort()[0];
    const client = base.clients[clientKey];
    const w: WorldState = {
      ...base,
      clients: {
        ...base.clients,
        [clientKey]: {
          ...client,
          durable: { ...client.durable, lastRelaySeq: 5 as RelaySeq },
        },
      },
    };
    fires(INVARIANTS_FOR_TESTING.inv_cursor_bound, w, "exceeds relay relaySeq");
  });

  test("inv_shadow_sound [§1.5, §5.3, §8.10, §8.19]", () => {
    const base = freshWorld();
    const clientKey = Object.keys(base.clients).sort()[0];
    const client = base.clients[clientKey];
    const fk = fieldKey({ table: TABLE, rowUid: ROW_UID, field: "title" as FieldName });
    const w = withScope(
      withRelay(
        {
          ...base,
          clients: {
            ...base.clients,
            [clientKey]: {
              ...client,
              durable: {
                ...client.durable,
                shadow: {
                  epoch: INITIAL_EPOCH,
                  rows: {},
                  fields: {
                    [fk]: fieldRecord({
                      hlc: {
                        wallMs: 999,
                        logicalCounter: 0,
                        writerId: "w-c1" as WriterId,
                      },
                    }),
                  },
                },
              },
            },
          },
        },
        { rows: { r: liveRow() }, fields: { f: fieldRecord() } },
      ),
      { relaySeq: 5 as RelaySeq },
    );
    fires(INVARIANTS_FOR_TESTING.inv_shadow_sound, w, "a version the relay never had");
  });

  test("inv_shadow_complete [§5.4, §8.21]", () => {
    const base = freshWorld();
    const clientKey = Object.keys(base.clients).sort()[0];
    const client = base.clients[clientKey];
    const w = withScope(
      withRelay(
        {
          ...base,
          clients: {
            ...base.clients,
            [clientKey]: {
              ...client,
              // Caught up to sequence 1, but holding nothing.
              durable: { ...client.durable, lastRelaySeq: 1 as RelaySeq },
            },
          },
        },
        { rows: { r: liveRow() }, fields: { f: fieldRecord() } },
      ),
      { relaySeq: 1 as RelaySeq },
    );
    fires(INVARIANTS_FOR_TESTING.inv_shadow_complete, w, "is missing row");
  });

  test("inv_overlay_matches_shadow_per_key [§2.12, §5.5, §8.21]: unowned overlay entry", () => {
    const base = freshWorld();
    const clientKey = Object.keys(base.clients).sort()[0];
    const client = base.clients[clientKey];
    const address = { table: TABLE, rowUid: ROW_UID, field: "title" as FieldName };
    const fk = fieldKey(address);
    const w: WorldState = {
      ...base,
      clients: {
        ...base.clients,
        [clientKey]: {
          ...client,
          durable: {
            ...client.durable,
            // Nothing outstanding, yet the user sees a value the shadow does not.
            overlay: {
              fields: { [fk]: { ...address, value: canonical("ghost") } },
              rows: {},
            },
          },
        },
      },
    };
    fires(INVARIANTS_FOR_TESTING.inv_overlay_matches_shadow_per_key, w, "that its shadow does not hold");
  });

  test("inv_overlay_matches_shadow_per_key [§8.21]: authoritative state hidden from the application", () => {
    const base = freshWorld();
    const clientKey = Object.keys(base.clients).sort()[0];
    const client = base.clients[clientKey];
    const address = { table: TABLE, rowUid: ROW_UID, field: "title" as FieldName };
    const w: WorldState = {
      ...base,
      clients: {
        ...base.clients,
        [clientKey]: {
          ...client,
          durable: {
            ...client.durable,
            // Shadow holds authoritative state; overlay shows nothing, and no
            // unsettled intent justifies hiding it.
            shadow: {
              epoch: INITIAL_EPOCH,
              rows: {},
              fields: { [fieldKey(address)]: fieldRecord() },
            },
            overlay: { fields: {}, rows: {} },
          },
        },
      },
    };
    fires(INVARIANTS_FOR_TESTING.inv_overlay_matches_shadow_per_key, w, "shows the application nothing there");
  });

  test("inv_overlay_matches_shadow_per_key [§8.21]: an address owned by open intent is exempt", () => {
    // Same divergence is legal while unsettled intent owns that key and
    // illegal once it does not.
    const base = freshWorld();
    const clientKey = Object.keys(base.clients).sort()[0];
    const authored = authorLocally(
      base.clients[clientKey],
      { kind: "create_row", field: "title" as FieldName, value: "draft" },
      base.nowMs,
    );
    assert.ok(Object.keys(authored.durable.overlay.fields).length > 0, "the mutation model wrote no overlay entry");
    const withIntent: WorldState = {
      ...base,
      clients: { ...base.clients, [clientKey]: authored },
    };
    holds(INVARIANTS_FOR_TESTING.inv_overlay_matches_shadow_per_key, withIntent);

    // Drop the intent, keep the overlay: the exemption is gone and it fires.
    const withoutIntent: WorldState = {
      ...base,
      clients: {
        ...base.clients,
        [clientKey]: {
          ...authored,
          durable: { ...authored.durable, pendingTransactions: {} },
        },
      },
    };
    fires(INVARIANTS_FOR_TESTING.inv_overlay_matches_shadow_per_key, withoutIntent, "no unsettled intent owns it");
  });

  /**
   * §2.12 / §7.11 / §8.21 row overlay, both directions. §7.11 compiles local
   * queries against an un-prefixed liveness column, so whether a row exists
   * is an overlay value and §5.5 governs it identically. "Differ" includes
   * absence.
   */
  test("inv_overlay_matches_shadow_per_key [§2.12, §7.11, §8.21]: row overlay, both directions", () => {
    const base = freshWorld();
    const clientKey = Object.keys(base.clients).sort()[0];
    const client = base.clients[clientKey];
    const row = liveRow();
    const rk = rowKey(row);

    // 1. the overlay says live, authoritative state says deleted, nothing owns it
    const stale: WorldState = {
      ...base,
      clients: {
        ...base.clients,
        [clientKey]: {
          ...client,
          durable: {
            ...client.durable,
            shadow: {
              epoch: INITIAL_EPOCH,
              rows: {
                [rk]: liveRow({
                  liveness: {
                    state: "deleted",
                    hlc: { wallMs: 20, logicalCounter: 0, writerId: "w-c1" as WriterId },
                    tombstoneSeq: 1 as TombstoneSeq,
                    tombstonedAtRelayMs: 20,
                  },
                }),
              },
              fields: {},
            },
            overlay: { fields: {}, rows: { [rk]: { ...row, liveness: "live" } } },
          },
        },
      },
    };
    fires(INVARIANTS_FOR_TESTING.inv_overlay_matches_shadow_per_key, stale, "while authoritative state says deleted");

    // 2. authoritative row state hidden from the application entirely
    const hidden: WorldState = {
      ...base,
      clients: {
        ...base.clients,
        [clientKey]: {
          ...client,
          durable: {
            ...client.durable,
            shadow: { epoch: INITIAL_EPOCH, rows: { [rk]: row }, fields: {} },
            overlay: { fields: {}, rows: {} },
          },
        },
      },
    };
    fires(INVARIANTS_FOR_TESTING.inv_overlay_matches_shadow_per_key, hidden, "shows the application nothing there");
  });

  /**
   * A locally authored `delete` that has not settled may hide a row the
   * shadow still says is live; the same shape is a violation once nothing
   * owns it.
   */
  test("inv_overlay_matches_shadow_per_key [§2.12, §7.11]: a row owned by open intent is exempt", () => {
    const base = freshWorld();
    const clientKey = Object.keys(base.clients).sort()[0];
    const row = liveRow();
    const rk = rowKey(row);
    // Give the client authoritative row state, then delete the row locally.
    const seeded: ClientState = {
      ...base.clients[clientKey],
      durable: {
        ...base.clients[clientKey].durable,
        shadow: { epoch: INITIAL_EPOCH, rows: { [rk]: row }, fields: {} },
        overlay: { fields: {}, rows: { [rk]: { ...row, liveness: "live" } } },
      },
    };
    const deleted = authorLocally(seeded, { kind: "delete_row", targetIndex: 0 }, base.nowMs);
    assert.strictEqual(
      deleted.durable.overlay.rows[rk].liveness,
      "deleted",
      "the core did not make the local delete optimistically visible",
    );

    const withIntent: WorldState = {
      ...base,
      clients: { ...base.clients, [clientKey]: deleted },
    };
    holds(INVARIANTS_FOR_TESTING.inv_overlay_matches_shadow_per_key, withIntent);

    // Drop the intent, keep the overlay: the exemption is gone and it fires.
    const withoutIntent: WorldState = {
      ...base,
      clients: {
        ...base.clients,
        [clientKey]: {
          ...deleted,
          durable: { ...deleted.durable, pendingTransactions: {}, heldIntents: {} },
        },
      },
    };
    fires(
      INVARIANTS_FOR_TESTING.inv_overlay_matches_shadow_per_key,
      withoutIntent,
      "while authoritative state says live",
    );
  });

  test("inv_converged [§1.3, §5.14, §8.33]", () => {
    const base = freshWorld();
    const w = withRelay(base, { rows: { r: liveRow({ relaySeq: 0 as RelaySeq }) } });
    fires(INVARIANTS_FOR_TESTING.inv_converged, w, "is missing row");
  });

  test("inv_no_split_transaction [§8.24]", () => {
    const base = freshWorld();
    const clientKey = Object.keys(base.clients).sort()[0];
    const mutated = authorLocally(
      base.clients[clientKey],
      { kind: "create_row", field: "title" as FieldName, value: "a" },
      base.nowMs,
    );
    const [key, txn] = Object.entries(mutated.durable.pendingTransactions)[0];
    const w: WorldState = {
      ...base,
      clients: {
        ...base.clients,
        [clientKey]: {
          ...mutated,
          durable: {
            ...mutated.durable,
            lastRelaySeq: 1 as RelaySeq,
            pendingTransactions: {
              [key]: {
                ...txn,
                slotState: {
                  kind: "terminal_finalized",
                  terminalAttemptNo: 0 as AttemptNo,
                  receipt: receipt({
                    writerId: txn.writerId,
                    deviceTxnSeq: txn.deviceTxnSeq,
                  }),
                },
              },
            },
            quarantine: {
              q: {
                id: "q",
                logicalIntentId: txn.logicalIntentId,
                originalWriterId: txn.writerId,
                originalDeviceTxnSeq: txn.deviceTxnSeq,
                txnId: txn.txnId,
                reason: "missing_row",
                recoveryClassification: null,
                ops: [],
              },
            },
          },
        },
      },
    };
    fires(INVARIANTS_FOR_TESTING.inv_no_split_transaction, w, "quarantined AND holds a committed outcome");
  });

  /**
   * §2.1 / §2.12. The state `authoringPaused`'s genesis disjunct prevents: an
   * authored, durable, permanently unpushable attempt on a client that never
   * had an epoch confirmed. Built by grounding a client, authoring through
   * the real core, then removing the epoch.
   */
  test("inv_no_ungrounded_epoch_stamp [§2.1, §2.12, §3.5, §3.8]", () => {
    const base = freshWorld();
    const clientKey = String(GROUNDED_CLIENT_IDS[0]);
    const mutated = authorLocally(
      base.clients[clientKey],
      { kind: "create_row", field: "title" as FieldName, value: "a" },
      base.nowMs,
    );
    const w: WorldState = {
      ...base,
      clients: {
        ...base.clients,
        [clientKey]: {
          ...mutated,
          durable: { ...mutated.durable, writerEpoch: null },
        },
      },
    };
    fires(
      INVARIANTS_FOR_TESTING.inv_no_ungrounded_epoch_stamp,
      w,
      "never had an epoch confirmed yet holds authored transaction",
    );
  });

  /**
   * §7.5. Authoring now holds the intent when a client has a confirmed epoch
   * and no schema generation (writer fenced, schema refused). The violating
   * state is assembled the other way. Author through the core, then remove
   * the generation. The attempt is real, stamped by `mutation.ts`.
   */
  test("inv_no_ungrounded_schema_generation_stamp [§2.3, §7.5, §7.6]", () => {
    const base = freshWorld();
    const clientKey = String(GROUNDED_CLIENT_IDS[0]);
    const authored = authorLocally(
      base.clients[clientKey],
      { kind: "create_row", field: "title" as FieldName, value: "a" },
      base.nowMs,
    );
    assert.strictEqual(
      Object.keys(authored.durable.pendingTransactions).length,
      1,
      "the fixture authored nothing, so this negative would pass vacuously",
    );
    const stripped = clientCore.hydrate({
      ...authored.durable,
      schemaGeneration: null,
    });
    const w: WorldState = {
      ...base,
      clients: { ...base.clients, [clientKey]: stripped },
    };
    fires(INVARIANTS_FOR_TESTING.inv_no_ungrounded_schema_generation_stamp, w, "authored transaction");
  });

  /**
   * Through the real path: a client with no schema generation holds.
   * Authoring would stamp a generation no relay issued.
   */
  test("§2.12 a client with no negotiated schema generation holds rather than authors", () => {
    const base = freshWorld();
    const clientKey = String(GROUNDED_CLIENT_IDS[0]);
    const ungrounded = clientCore.hydrate({
      ...base.clients[clientKey].durable,
      schemaGeneration: null,
    });
    const mutated = authorLocally(
      ungrounded,
      { kind: "create_row", field: "title" as FieldName, value: "a" },
      base.nowMs,
    );
    assert.strictEqual(
      Object.keys(mutated.durable.pendingTransactions).length,
      0,
      "an attempt was stamped with a generation no relay ever issued",
    );
    assert.strictEqual(Object.keys(mutated.durable.heldIntents).length, 1);
    // The epoch is grounded here, so this passes only because §7.5's two
    // outcomes are checked separately, not one standing in for the other.
    assert.notStrictEqual(mutated.durable.writerEpoch, null);
  });

  /**
   * §2.12's visibility obligation. Both states take a real held create
   * (authored through the core at genesis) and undo exactly one of the two
   * things §2.12 requires of it.
   */
  test("inv_held_intent_is_visible [§1.4, §2.6, §2.12, §7.13]", () => {
    const base = freshWorld();
    const clientKey = String(GENESIS_CLIENT_IDS[0]);
    const genesis = base.clients[clientKey];
    assert.strictEqual(genesis.durable.writerEpoch, null, "not a genesis client");
    const heldState = authorLocally(
      genesis,
      { kind: "create_row", field: "title" as FieldName, value: "a" },
      base.nowMs,
    );
    const [heldKey, held] = Object.entries(heldState.durable.heldIntents)[0];
    assert.ok(held.reservedRows.length > 0, "the create reserved nothing to strip");

    const withClient = (durable: ClientDurableState): WorldState => ({
      ...base,
      clients: { ...base.clients, [clientKey]: { ...heldState, durable } },
    });

    // No row identity, though the writer is stable: a held create fell out
    // of the overlay entirely.
    fires(
      INVARIANTS_FOR_TESTING.inv_held_intent_is_visible,
      withClient({
        ...heldState.durable,
        heldIntents: {
          ...heldState.durable.heldIntents,
          [heldKey]: { ...held, reservedRows: [] },
        },
        overlay: { fields: {}, rows: {} },
      }),
      "reserved no uid, and no §3.17 migration is under way",
    );

    // Identity allocated, row withheld: the uid exists, the application is
    // shown nothing at it.
    fires(
      INVARIANTS_FOR_TESTING.inv_held_intent_is_visible,
      withClient({ ...heldState.durable, overlay: { fields: {}, rows: {} } }),
      "but the application is shown nothing there",
    );
  });
});

// ===========================================================================
// Command coverage: every WorldCommand variant must be exercised
// ===========================================================================

describe("world command coverage", () => {
  test("every WorldCommand variant is reachable and has an observable effect", () => {
    const w0 = freshWorld();
    const c1 = "c1" as never;

    // local_mutation
    const m1 = model.step(w0, {
      kind: "local_mutation",
      clientId: c1,
      mutation: { kind: "create_row", field: "title" as FieldName, value: "a" },
    });
    assert.strictEqual(Object.keys(m1.state.clients.c1.durable.pendingTransactions).length, 1);
    assert.match(m1.traceNotes.join("\n"), /local_mutation/);

    // checkpoint_client / rollback_client
    const cp = model.step(m1.state, {
      kind: "checkpoint_client",
      clientId: c1,
      checkpointId: "ck0" as never,
    });
    assert.ok(cp.state.clientCheckpoints.ck0);
    const m2 = model.step(cp.state, {
      kind: "local_mutation",
      clientId: c1,
      mutation: { kind: "create_row", field: "tag" as FieldName, value: "b" },
    });
    assert.strictEqual(Object.keys(m2.state.clients.c1.durable.pendingTransactions).length, 2);
    const rb = model.step(m2.state, {
      kind: "rollback_client",
      clientId: c1,
      checkpointId: "ck0" as never,
    });
    assert.strictEqual(
      Object.keys(rb.state.clients.c1.durable.pendingTransactions).length,
      1,
      "a rollback must restore the earlier durable state",
    );
    assert.match(rb.traceNotes.join("\n"), /§2\.5/);

    // clone_client: the clone shares the writer identity, which is the point
    const cl = model.step(rb.state, {
      kind: "clone_client",
      sourceClientId: c1,
      newClientId: "c1x" as never,
    });
    assert.strictEqual(String(cl.state.clients.c1x.durable.writerId), String(cl.state.clients.c1.durable.writerId));
    assert.ok(cl.state.authByClient.c1x, "a clone inherits the auth context");

    // restart_client
    const rs = model.step(cl.state, { kind: "restart_client", clientId: c1 });
    assert.deepEqual(
      rs.state.clients.c1.durable,
      cl.state.clients.c1.durable,
      "a restart preserves durable state exactly",
    );

    // advance_time / fire_timer
    const at = model.step(rs.state, { kind: "advance_time", byMs: 500 });
    assert.strictEqual(at.state.nowMs, rs.state.nowMs + 500);
    const ft = model.step(at.state, {
      kind: "fire_timer",
      clientId: c1,
      timerId: "t-none" as never,
    });
    assert.match(ft.traceNotes.join("\n"), /not scheduled/);

    // network commands, driven off a synthetic in-flight message
    const withMessage: WorldState = {
      ...at.state,
      network: [
        {
          id: "m1" as never,
          direction: "client_to_relay",
          clientId: c1,
          envelope: {
            kind: "handshake_envelope",
            requestId: "r1" as never,
            body: {
              kind: "handshake",
              scopeId: SCOPE_ID,
              installationId: "inst-c1" as never,
              schemaVersion: 1 as SchemaVersion,
              schemaHash: "sha-v1" as SchemaHash,
              cursorEpoch: null,
              lastRelaySeq: null,
              // No writer to fence, so §3.6 has nothing to acquire.
              acquireWriterFence: false,
              retiredWriter: null,
              writer: null,
            },
          },
        },
      ],
    };
    const dup = model.step(withMessage, {
      kind: "duplicate",
      messageId: "m1" as never,
      duplicateId: "m1b" as never,
    });
    assert.strictEqual(dup.state.network.length, 2);
    const drop = model.step(dup.state, { kind: "drop", messageId: "m1b" as never });
    assert.strictEqual(drop.state.network.length, 1);
    const del = model.step(drop.state, { kind: "deliver", messageId: "m1" as never });
    assert.strictEqual(
      del.state.network.some((m) => String(m.id) === "m1"),
      false,
      "delivery consumes the copy",
    );
    assert.match(del.traceNotes.join("\n"), /deliver m1 -> relay/);

    // client_event
    const ce = model.step(del.state, {
      kind: "client_event",
      clientId: c1,
      event: { kind: "wake_sync", nowMs: del.state.nowMs },
    });
    assert.match(ce.traceNotes.join("\n"), /wake_sync/);

    // gc
    const gc = model.step(ce.state, { kind: "gc", scopeId: SCOPE_ID });
    assert.match(gc.traceNotes.join("\n"), /^gc scope-1/m);

    // checkpoint_relay / restore_relay
    const cr = model.step(gc.state, { kind: "checkpoint_relay", backupId: "bk0" as never });
    assert.ok(cr.state.relayBackups.bk0);
    const rr = model.step(cr.state, {
      kind: "restore_relay",
      backupId: "bk0" as never,
      newEpochByScope: { [String(SCOPE_ID)]: "E1/1" as Epoch },
    });
    assert.strictEqual(String(rr.state.relay.scopes[String(SCOPE_ID)].epoch), "E1/1");
    assert.match(rr.traceNotes.join("\n"), /epochs minted/);

    // A restore that mints no epoch is representable, and says so.
    const rrBad = model.step(cr.state, {
      kind: "restore_relay",
      backupId: "bk0" as never,
      newEpochByScope: {},
    });
    assert.match(rrBad.traceNotes.join("\n"), /NOT minted/);

    // schema_rollback
    const sr = model.step(rr.state, {
      kind: "schema_rollback",
      scopeId: SCOPE_ID,
      schemaVersion: 1 as SchemaVersion,
      schemaHash: "sha-v1" as SchemaHash,
    });
    assert.match(sr.traceNotes.join("\n"), /schema_rollback/);
  });
});

// ===========================================================================
// Relay-side scenario
//
// The client core's outbound sync loop is not implemented, so no generated
// trace puts a request on the wire and every relay-side invariant would be
// vacuous. This drives the relay through the world's real `deliver` command
// with hand-built envelopes: the §1.4 threat model of an authenticated
// client whose behaviour the relay does not assume. Every invariant and
// every trace theorem is checked after each step.
// ===========================================================================

interface RelayDrive {
  world: WorldState;
  history: ReturnType<typeof initialHistory>;
}

function driveDeliver(drive: RelayDrive, messageId: string, label: string): RelayDrive {
  const command = { kind: "deliver" as const, messageId: messageId as never };
  const transition = model.step(drive.world, command);
  const observed = stepHistory(drive.history, drive.world, command, transition.state);
  const invariantFailures = model.checkInvariants(transition.state, invariants);
  const problems = [
    ...invariantFailures.map((f) => `INVARIANT ${f.name}: ${f.detail}`),
    ...observed.failures.map((f) => `TRACE ${f.name}: ${f.detail}`),
  ];
  assert.strictEqual(
    problems.length,
    0,
    `after ${label}:\n${problems.join("\n")}\n${transition.traceNotes.join("\n")}`,
  );
  return { world: transition.state, history: observed.history };
}

function driveCommand(drive: RelayDrive, command: Parameters<typeof model.step>[1], label: string): RelayDrive {
  const transition = model.step(drive.world, command);
  const observed = stepHistory(drive.history, drive.world, command, transition.state);
  const problems = [
    ...model.checkInvariants(transition.state, invariants).map((f) => `INVARIANT ${f.name}: ${f.detail}`),
    ...observed.failures.map((f) => `TRACE ${f.name}: ${f.detail}`),
  ];
  assert.strictEqual(problems.length, 0, `after ${label}:\n${problems.join("\n")}`);
  return { world: transition.state, history: observed.history };
}

function injectClientMessage(
  world: WorldState,
  id: string,
  clientId: WorldState["clients"][string]["durable"]["clientId"],
  envelope: Parameters<typeof model.step>[0] extends never ? never : ClientEnvelope,
): WorldState {
  return {
    ...world,
    network: [...world.network, { id: id as never, direction: "client_to_relay", clientId, envelope }],
  };
}

function lastHandshakeResponse(world: WorldState) {
  for (let i = world.network.length - 1; i >= 0; i -= 1) {
    const m = world.network[i];
    if (m.direction !== "relay_to_client") continue;
    if (m.envelope.kind !== "handshake_envelope") continue;
    return m.envelope.body;
  }
  return null;
}

describe("relay scenario (synthetic well-formed client)", () => {
  test("handshake, create, duplicate delivery, delete, GC", () => {
    let drive: RelayDrive = {
      world: freshWorld(),
      history: initialHistory(freshWorld()),
    };
    const d = drive.world.clients.c1.durable;

    // --- handshake: acquires a writer fence (§3.6) -------------------------
    drive = {
      ...drive,
      world: injectClientMessage(drive.world, "hs", d.clientId, {
        kind: "handshake_envelope",
        requestId: "r-hs" as never,
        body: {
          kind: "handshake",
          scopeId: SCOPE_ID,
          installationId: d.installationId,
          schemaVersion: d.schemaVersion,
          schemaHash: d.schemaHash,
          cursorEpoch: null,
          lastRelaySeq: null,
          acquireWriterFence: true,
          writer: {
            writerId: d.writerId,
            writerEpoch: d.writerEpoch,
            nextDeviceTxnSeq: d.nextDeviceTxnSeq,
            receiptAckSeq: ackSeqOf(d, d.writerId),
          },
          retiredWriter: null,
        },
      }),
    };
    drive = driveDeliver(drive, "hs", "handshake");
    const hs = lastHandshakeResponse(drive.world);
    assert.ok(hs !== null, "the relay sent no handshake response");
    assert.strictEqual(hs.disposition, "normal");
    assert.ok(hs.writer !== null, "the handshake issued no writer fence");
    const fence = hs.writer.writerFence;
    const sessionId = hs.sessionId;
    assert.strictEqual(Object.keys(drive.world.relay.writers).length, 1, "the handshake registered no writer");

    // --- push: create a row and set a field (§4.3, §4.6) -------------------
    const rowUid = encodeRowUid(d.writerId, 1 as CreatorRowSeq);
    const createHlc: Hlc = {
      wallMs: drive.world.nowMs,
      logicalCounter: 0,
      writerId: d.writerId,
    };
    const setHlc: Hlc = { ...createHlc, logicalCounter: 1 };
    const attemptBody = {
      protocolVersion: 1 as const,
      writerId: d.writerId,
      deviceTxnSeq: 1 as DeviceTxnSeq,
      txnId: "txn:1" as TxnId,
      attemptNo: 0 as AttemptNo,
      authoredEpoch: hs.epoch,
      authoredSchemaGeneration: hs.schemaGeneration,
      kind: "mutation" as const,
      ops: [
        {
          kind: "create" as const,
          table: TABLE,
          rowUid,
          creatorRowSeq: 1 as CreatorRowSeq,
          hlc: createHlc,
        },
        {
          kind: "set" as const,
          mode: "lww" as const,
          table: TABLE,
          rowUid,
          field: "title" as FieldName,
          value: canonical("alpha"),
          hlc: setHlc,
        },
      ],
    };
    const pushEnvelope: ClientEnvelope = {
      kind: "session_envelope",
      scopeId: SCOPE_ID,
      sessionId,
      requestId: "r-push" as never,
      body: {
        kind: "push",
        writerId: d.writerId,
        writerFence: fence,
        receiptAckSeq: 0 as DeviceTxnSeq,
        attempt: attemptBody,
        attemptHash: attemptHashOf(attemptBody),
      },
    };
    drive = {
      ...drive,
      world: injectClientMessage(drive.world, "p1", d.clientId, pushEnvelope),
    };
    drive = driveDeliver(drive, "p1", "push (create + set)");
    assert.strictEqual(
      Object.keys(scopeOf(drive.world.relay)?.rows ?? {}).length,
      1,
      "the create did not reach authoritative state",
    );
    assert.strictEqual(Object.keys(scopeOf(drive.world.relay)?.fields ?? {}).length, 1);
    assert.strictEqual(Object.keys(drive.world.relay.receipts).length, 1);

    // --- §8.2 / §3.3: an exact duplicate returns the stored outcome -------
    const relaySeqAfterPush = Number(drive.world.relay.scopes[String(SCOPE_ID)].relaySeq);
    drive = {
      ...drive,
      world: injectClientMessage(drive.world, "p1dup", d.clientId, pushEnvelope),
    };
    drive = driveDeliver(drive, "p1dup", "exact duplicate push");
    assert.strictEqual(
      Number(drive.world.relay.scopes[String(SCOPE_ID)].relaySeq),
      relaySeqAfterPush,
      "a duplicate allocated a second server_seq",
    );
    assert.strictEqual(Object.keys(drive.world.relay.receipts).length, 1, "a duplicate stored a second receipt");

    // --- exact-base successor over the committed value (§4.7, §8.22) ------
    // Without this the exact-base ancestry theorem would never see an
    // accepted diff3 write and would hold vacuously.
    const exactBody = {
      ...attemptBody,
      deviceTxnSeq: 2 as DeviceTxnSeq,
      txnId: "txn:exact" as TxnId,
      ops: [
        {
          kind: "set" as const,
          mode: "exact_base" as const,
          table: TABLE,
          rowUid,
          field: "body" as FieldName,
          value: canonical("prose v2"),
          hlc: { ...createHlc, logicalCounter: 3 },
          // §2.10: the `body` field has never been written, and absent is
          // distinct from every present value.
          base: { kind: "absent" as const },
        },
      ],
    };
    drive = {
      ...drive,
      world: injectClientMessage(drive.world, "px", d.clientId, {
        kind: "session_envelope",
        scopeId: SCOPE_ID,
        sessionId,
        requestId: "r-pushx" as never,
        body: {
          kind: "push",
          writerId: d.writerId,
          writerFence: fence,
          receiptAckSeq: 1 as DeviceTxnSeq,
          attempt: exactBody,
          attemptHash: attemptHashOf(exactBody),
        },
      }),
    };
    drive = driveDeliver(drive, "px", "push (exact-base set over ABSENT)");
    assert.strictEqual(
      Object.keys(scopeOf(drive.world.relay)?.fields ?? {}).length,
      2,
      "the exact-base set did not install a field",
    );

    // --- delete, so a tombstone generation exists (§4.12, §8.26) ----------
    const deleteBody = {
      ...attemptBody,
      deviceTxnSeq: 3 as DeviceTxnSeq,
      txnId: "txn:2" as TxnId,
      ops: [
        {
          kind: "delete" as const,
          table: TABLE,
          rowUid,
          hlc: { ...createHlc, logicalCounter: 5 },
        },
      ],
    };
    drive = {
      ...drive,
      world: injectClientMessage(drive.world, "p2", d.clientId, {
        kind: "session_envelope",
        scopeId: SCOPE_ID,
        sessionId,
        requestId: "r-push2" as never,
        body: {
          kind: "push",
          writerId: d.writerId,
          writerFence: fence,
          receiptAckSeq: 2 as DeviceTxnSeq,
          attempt: deleteBody,
          attemptHash: attemptHashOf(deleteBody),
        },
      }),
    };
    drive = driveDeliver(drive, "p2", "push (delete)");
    const deleted = Object.values(scopeOf(drive.world.relay)?.rows ?? {}).filter((r) => r.liveness.state === "deleted");
    assert.strictEqual(deleted.length, 1, "the delete produced no tombstone");
    assert.ok(deleted[0].liveness.state === "deleted" && deleted[0].liveness.tombstoneSeq > 0);

    // --- §6.8 GC after the tombstone TTL: a prefix sweep -----------------
    drive = driveCommand(
      drive,
      { kind: "advance_time", byMs: DEFAULT_WORLD_CONFIG.tombstoneTtlMs * 3 },
      "advance past the tombstone TTL",
    );
    drive = driveCommand(drive, { kind: "gc", scopeId: SCOPE_ID }, "gc");
    assert.strictEqual(
      Object.keys(scopeOf(drive.world.relay)?.rows ?? {}).length,
      0,
      "GC did not purge an over-age tombstone",
    );

    // --- §8.20: an arbitrarily delayed pre-purge copy cannot resurrect ----
    drive = {
      ...drive,
      world: injectClientMessage(drive.world, "p1late", d.clientId, pushEnvelope),
    };
    drive = driveDeliver(drive, "p1late", "delayed pre-purge duplicate push");
    assert.strictEqual(
      Object.keys(scopeOf(drive.world.relay)?.rows ?? {}).length,
      0,
      "a delayed pre-purge push recreated a hard-purged row",
    );
  });

  test("a stale writer fence creates no outcome (§3.4, §8.4)", () => {
    let drive: RelayDrive = {
      world: freshWorld(),
      history: initialHistory(freshWorld()),
    };
    const d = drive.world.clients.c1.durable;
    const handshake = (id: string, requestId: string): void => {
      drive = {
        ...drive,
        world: injectClientMessage(drive.world, id, d.clientId, {
          kind: "handshake_envelope",
          requestId: requestId as never,
          body: {
            kind: "handshake",
            scopeId: SCOPE_ID,
            installationId: d.installationId,
            schemaVersion: d.schemaVersion,
            schemaHash: d.schemaHash,
            cursorEpoch: null,
            lastRelaySeq: null,
            acquireWriterFence: true,
            writer: {
              writerId: d.writerId,
              writerEpoch: d.writerEpoch,
              nextDeviceTxnSeq: d.nextDeviceTxnSeq,
              receiptAckSeq: ackSeqOf(d, d.writerId),
            },
            retiredWriter: null,
          },
        }),
      };
      drive = driveDeliver(drive, id, `handshake ${id}`);
    };

    handshake("hsA", "r-a");
    const first = lastHandshakeResponse(drive.world);
    assert.ok(first !== null && first.writer !== null);
    const staleFence = first.writer.writerFence;

    // A second handshake (a clone, or the same client reconnecting) takes
    // a newer fence, which must revoke every copy transmitted under the old one.
    handshake("hsB", "r-b");
    const second = lastHandshakeResponse(drive.world);
    assert.ok(second !== null && second.writer !== null);
    assert.ok(Number(second.writer.writerFence) > Number(staleFence), "the second handshake did not advance the fence");

    const body = {
      protocolVersion: 1 as const,
      writerId: d.writerId,
      deviceTxnSeq: 1 as DeviceTxnSeq,
      txnId: "txn:stale" as TxnId,
      attemptNo: 0 as AttemptNo,
      authoredEpoch: second.epoch,
      authoredSchemaGeneration: second.schemaGeneration,
      kind: "mutation" as const,
      ops: [
        {
          kind: "create" as const,
          table: TABLE,
          rowUid: encodeRowUid(d.writerId, 1 as CreatorRowSeq),
          creatorRowSeq: 1 as CreatorRowSeq,
          hlc: {
            wallMs: drive.world.nowMs,
            logicalCounter: 0,
            writerId: d.writerId,
          },
        },
      ],
    };
    drive = {
      ...drive,
      world: injectClientMessage(drive.world, "stale", d.clientId, {
        kind: "session_envelope",
        scopeId: SCOPE_ID,
        sessionId: first.sessionId,
        requestId: "r-stale" as never,
        body: {
          kind: "push",
          writerId: d.writerId,
          writerFence: staleFence,
          receiptAckSeq: 0 as DeviceTxnSeq,
          attempt: body,
          attemptHash: attemptHashOf(body),
        },
      }),
    };
    drive = driveDeliver(drive, "stale", "push under a revoked fence");
    assert.strictEqual(
      Object.keys(scopeOf(drive.world.relay)?.rows ?? {}).length,
      0,
      "a push under a revoked fence created authoritative state",
    );
    assert.strictEqual(
      Object.keys(drive.world.relay.receipts).length,
      0,
      "a push under a revoked fence stored a receipt",
    );
  });
});

describe("trace theorem negatives", () => {
  /**
   * §3.9 / §3.11. Distinguishes the shape §3.11 mandates (a slot retaining
   * its retryable receipts alongside its one terminal receipt) from the
   * transition §3.9 forbids (a retryable receipt stored for a slot that
   * already went terminal). Both directions, so a theorem that stopped
   * firing is not confused with one that had nothing to catch.
   */
  test("hist_terminal_slot_absorbing [§3.9, §8.12]: both directions", () => {
    const world = freshWorld();
    const scope = SCOPE_ID;
    const writerId = world.clients.c1.durable.writerId;
    const slotReceipt = (attemptNo: number, terminal: boolean): AttemptReceipt => ({
      scopeId: scope,
      writerId,
      deviceTxnSeq: 1 as DeviceTxnSeq,
      txnId: "T1" as TxnId,
      attemptNo: attemptNo as AttemptNo,
      attemptHash: `h${attemptNo}` as AttemptHash,
      outcomeEpoch: INITIAL_EPOCH,
      terminal,
      outcomeRelaySeq: 1 as RelaySeq,
      outcome: terminal
        ? { kind: "committed", changedCurrentState: true, opDispositions: [] }
        : { kind: "merge_required", conflicts: [] },
    });
    const key = (n: number) => receiptKey(scope, writerId, 1 as DeviceTxnSeq, n as AttemptNo);
    const withReceipts = (from: WorldState, receipts: Record<string, AttemptReceipt>): WorldState => ({
      ...from,
      relay: { ...from.relay, receipts },
    });
    const noop = { kind: "advance_time", byMs: 0 } as const;

    let history = initialHistory(world);
    const retryable = withReceipts(world, { [key(0)]: slotReceipt(0, false) });
    let observed = stepHistory(history, world, noop, retryable);
    history = observed.history;
    assert.deepEqual(observed.failures, [], "storing a retryable receipt is not a violation");

    // §3.11 the terminal receipt joins the retryable ones it followed.
    const terminal = withReceipts(retryable, {
      [key(0)]: slotReceipt(0, false),
      [key(1)]: slotReceipt(1, true),
    });
    observed = stepHistory(history, retryable, noop, terminal);
    history = observed.history;
    assert.deepEqual(observed.failures, [], "§3.11 a slot retains its retryable receipts beside its terminal one");

    // And the retained pair must not re-fire on every later step.
    observed = stepHistory(history, terminal, noop, terminal);
    history = observed.history;
    assert.deepEqual(observed.failures, [], "a retained retryable receipt re-fired on an idle step");

    // §3.9 the transition the theorem is actually about.
    const violation = withReceipts(terminal, {
      ...terminal.relay.receipts,
      [key(2)]: slotReceipt(2, false),
    });
    observed = stepHistory(history, terminal, noop, violation);
    assert.ok(
      observed.failures.some((f) => f.name.startsWith("hist_terminal_slot_absorbing")),
      "a NEW retryable receipt for an already-terminal slot was not caught",
    );
  });
});

/**
 * §2.8 / §2.11. `emitted_hlc` is the effect `authorLocalMutation` reports for
 * a stamp it genuinely minted this step, as opposed to an op that merely
 * reappears in `pendingTransactions` (`rollback_client` restoring an earlier
 * durable revision; §8.34, no transmission record is historical proof across
 * it). The theorem reads `clientEffects`, never a diff of consecutive states.
 */
describe("hist_client_emission_above_floor [§2.8, §2.11]", () => {
  const CLIENT_ID = GROUNDED_CLIENT_IDS[0];
  const clientKey = String(CLIENT_ID);

  const createMutation = (value: string): DemoMutation => ({
    kind: "create_row",
    field: "title" as FieldName,
    value,
  });

  test("does not fire while the real core authors above the floor", () => {
    const w0 = freshWorld();
    let history = initialHistory(w0);

    // First emission: `emissionFloor` is still null (nothing emitted or
    // observed yet), so there is nothing to check.
    const m1 = model.step(w0, { kind: "local_mutation", clientId: CLIENT_ID, mutation: createMutation("a") });
    let observed = stepHistory(
      history,
      w0,
      { kind: "local_mutation", clientId: CLIENT_ID, mutation: createMutation("a") },
      m1.state,
      undefined,
      m1.clientEffects,
    );
    history = observed.history;
    assert.deepEqual(
      observed.failures.filter((f) => f.name.startsWith("hist_client_emission_above_floor")),
      [],
    );

    // Second emission: `lastEmittedHlc` is now set, so `emissionFloor` is real.
    const m2 = model.step(m1.state, { kind: "local_mutation", clientId: CLIENT_ID, mutation: createMutation("b") });
    assert.ok(
      m2.clientEffects?.some((e) => e.kind === "emitted_hlc"),
      "fixture: the second local_mutation did not emit an HLC at all",
    );
    observed = stepHistory(
      history,
      m1.state,
      { kind: "local_mutation", clientId: CLIENT_ID, mutation: createMutation("b") },
      m2.state,
      undefined,
      m2.clientEffects,
    );
    assert.deepEqual(
      observed.failures.filter((f) => f.name.startsWith("hist_client_emission_above_floor")),
      [],
    );
  });

  /**
   * §2.11's clock-repair fix in `recoverAmbiguous` (`migration.ts`) once
   * seeded its stamp chain from `observedHlcFloor` alone; a writer with
   * unconfirmed local writes then stamped below its own last emission. That
   * call site is not instrumented by this pass (see the task report), so this
   * reproduces the regression as a corrupted effect, shaped like what a
   * client core with the pre-fix arithmetic would report.
   */
  test("fires when a reported stamp lands below the floor", () => {
    const w0 = freshWorld();
    const m1 = model.step(w0, { kind: "local_mutation", clientId: CLIENT_ID, mutation: createMutation("a") });
    const floor = emissionFloor(m1.state.clients[clientKey].durable);
    assert.ok(floor !== null, "fixture: no floor established after the first emission");

    const m2 = model.step(m1.state, { kind: "local_mutation", clientId: CLIENT_ID, mutation: createMutation("b") });
    const real = m2.clientEffects ?? [];
    assert.ok(
      real.some((e) => e.kind === "emitted_hlc"),
      "fixture: the second local_mutation emitted nothing",
    );
    const corrupted: readonly ClientEffect[] = real.map((effect) =>
      effect.kind === "emitted_hlc" ? { ...effect, hlc: { ...effect.hlc, wallMs: 0, logicalCounter: 0 } } : effect,
    );

    const observed = stepHistory(
      initialHistory(m1.state),
      m1.state,
      { kind: "local_mutation", clientId: CLIENT_ID, mutation: createMutation("b") },
      m2.state,
      undefined,
      corrupted,
    );
    assert.ok(
      observed.failures.some((f) => f.name.startsWith("hist_client_emission_above_floor")),
      "a stamp below the emission floor was not caught",
    );
  });

  /**
   * §1.4 / §8.34. `rollback_client` restores an earlier durable revision, so
   * the restored `pendingTransactions` carry stamps an earlier incarnation
   * already emitted. A state diff cannot tell that apart from a fresh
   * emission; this theorem does not need to, because restoring emits nothing.
   */
  test("a rollback restoring older stamps does not fire", () => {
    const w0 = freshWorld();
    const m1 = model.step(w0, { kind: "local_mutation", clientId: CLIENT_ID, mutation: createMutation("a") });
    const cp = model.step(m1.state, { kind: "checkpoint_client", clientId: CLIENT_ID, checkpointId: "ck0" as never });
    const m2 = model.step(cp.state, { kind: "local_mutation", clientId: CLIENT_ID, mutation: createMutation("b") });
    assert.ok(
      Object.keys(m2.state.clients[clientKey].durable.pendingTransactions).length === 2,
      "fixture: the second local_mutation did not commit",
    );

    const rollbackCommand: WorldCommand<DemoMutation> = {
      kind: "rollback_client",
      clientId: CLIENT_ID,
      checkpointId: "ck0" as never,
    };
    const rb = model.step(m2.state, rollbackCommand);
    assert.strictEqual(
      Object.keys(rb.state.clients[clientKey].durable.pendingTransactions).length,
      1,
      "fixture: the rollback did not restore the earlier revision",
    );

    const observed = stepHistory(
      initialHistory(m2.state),
      m2.state,
      rollbackCommand,
      rb.state,
      undefined,
      rb.clientEffects,
    );
    assert.deepEqual(
      observed.failures.filter((f) => f.name.startsWith("hist_client_emission_above_floor")),
      [],
      "a restored op was treated as a fresh emission",
    );
  });
});

// ===========================================================================
// Client recovery scenarios
//
// Scripted: the generator reaches these only thinly, enough to make
// invariants non-vacuous, not enough to rely on for a specific shape.
// Writer migration is a conjunction (divergence, fenced scan, retirement,
// and its response delivered while the session survives). Seeding the
// durable precondition and driving the rest through `model.step` lets
// every invariant and trace theorem evaluate at each step.
// ===========================================================================

/** Replace one client's durable state, leaving the rest of the world alone. */
function seedClient(
  world: WorldState,
  clientKey: string,
  patch: Partial<WorldState["clients"][string]["durable"]>,
): WorldState {
  const client = world.clients[clientKey];
  return {
    ...world,
    clients: {
      ...world.clients,
      [clientKey]: { ...client, durable: { ...client.durable, ...patch } },
    },
  };
}

describe("client recovery scenarios (scripted)", () => {
  test("§4.9 a merge_required receipt is rebased onto the current exact version", () => {
    const base = freshWorld();
    const d = base.clients.c1.durable;
    const rowUid = encodeRowUid(d.writerId, 1 as CreatorRowSeq);
    const address = { table: TABLE, rowUid, field: EXACT_FIELDS[0] };

    const body: SemanticAttemptBody = {
      protocolVersion: WEFT_PROTOCOL_VERSION,
      writerId: d.writerId,
      deviceTxnSeq: 1 as DeviceTxnSeq,
      txnId: "T-merge" as TxnId,
      attemptNo: 0 as AttemptNo,
      authoredEpoch: groundedEpoch(d),
      authoredSchemaGeneration: groundedSchemaGeneration(d),
      kind: "mutation",
      ops: [
        {
          kind: "set",
          mode: "exact_base",
          table: TABLE,
          rowUid,
          field: EXACT_FIELDS[0],
          value: canonical("mine"),
          hlc: { wallMs: 2000, logicalCounter: 0, writerId: d.writerId },
          base: {
            kind: "present",
            hlc: { wallMs: 900, logicalCounter: 0, writerId: d.writerId },
            hash: "stale" as Digest,
          },
        },
      ],
    };
    // §4.9 the retryable receipt includes the current exact field state the
    // client needs to rebase.
    const current: FieldRecord = {
      ...address,
      scopeId: d.scopeId,
      value: canonical("theirs"),
      hlc: { wallMs: 3000, logicalCounter: 0, writerId: d.writerId },
      relaySeq: 4 as RelaySeq,
    };
    const receipt: AttemptReceipt = {
      scopeId: d.scopeId,
      writerId: d.writerId,
      deviceTxnSeq: 1 as DeviceTxnSeq,
      txnId: "T-merge" as TxnId,
      attemptNo: 0 as AttemptNo,
      attemptHash: attemptHashOf(body),
      outcomeEpoch: groundedEpoch(d),
      terminal: false,
      outcome: {
        kind: "merge_required",
        conflicts: [{ opIndex: 0, current: { kind: "present", record: current } }],
      },
      outcomeRelaySeq: 4 as RelaySeq,
    };

    const world = seedClient(base, "c1", {
      pendingTransactions: {
        L1: {
          localTxnRecordId: "L1" as LocalTxnRecordId,
          logicalIntentId: "G1" as LogicalIntentId,
          writerId: d.writerId,
          deviceTxnSeq: 1 as DeviceTxnSeq,
          txnId: "T-merge" as TxnId,
          attempts: [{ attemptNo: 0 as AttemptNo, semanticBody: body, attemptHash: attemptHashOf(body) }],
          slotState: {
            kind: "retryable",
            currentAttemptNo: 0 as AttemptNo,
            latestEvaluatedAttemptNo: 0 as AttemptNo,
            receipt,
          },
          opMetadata: [{ opIndex: 0, baseValue: canonical("orig"), baseSource: { kind: "relay" } }],
          rebaseAttempts: 0,
          skewAttempts: 0,
          recoveryClassification: null,
          explicitlyRecovered: false,
          withdrawnTo: null,
        },
      },
    });

    let drive: RelayDrive = { world, history: initialHistory(world) };
    drive = driveCommand(
      drive,
      { kind: "client_event", clientId: d.clientId, event: { kind: "wake_sync", nowMs: world.nowMs } },
      "wake after a merge_required receipt",
    );

    const txn = drive.world.clients.c1.durable.pendingTransactions.L1;
    assert.ok(txn !== undefined, "the record was dropped rather than repaired");
    assert.strictEqual(txn.attempts.length, 2, "no repaired attempt was authored");
    assert.strictEqual(txn.rebaseAttempts, 1, "§3.20 the rebase budget was not consumed");
    assert.strictEqual(
      txn.slotState.kind,
      "unprocessed",
      "a repaired attempt must return the slot to UNPROCESSED so it is transmitted",
    );
    const repaired = txn.attempts[1].semanticBody;
    assert.ok(repaired.kind === "mutation");
    const op = repaired.ops[0];
    assert.ok(op.kind === "set" && op.mode === "exact_base");
    // §4.9 step 1: the current relay version becomes the new declared ancestor.
    assert.ok(op.base.kind === "present");
    assert.ok(
      hlcEqual(op.base.hlc, current.hlc),
      "§4.9 the rebased attempt did not adopt the current exact version as its base",
    );
    // §4.7 an accepted exact-base successor can never move a version backward.
    assert.ok(
      compareHlc(op.hlc, current.hlc) > 0,
      "§4.7 the rebased stamp is not above the version it was rebased onto",
    );
    // §3.8 numbered from the slot binding the relay reported.
    assert.strictEqual(repaired.attemptNo, 1 as AttemptNo);
  });

  test("§3.17 a diverged writer is retired and its intent is inboxed", () => {
    // A real handshake first, so the relay holds the writer at the fence the
    // retirement will present (§3.7 requires the current one).
    const base = freshWorld();
    const d0 = base.clients.c1.durable;
    let drive: RelayDrive = { world: base, history: initialHistory(base) };
    drive = driveCommand(
      drive,
      { kind: "client_event", clientId: d0.clientId, event: { kind: "wake_sync", nowMs: base.nowMs } },
      "wake to handshake",
    );
    // Two delivery rounds: the response exists only after the request is
    // delivered, so the network is re-read each round.
    for (let round = 0; round < 2; round += 1) {
      for (const message of [...drive.world.network]) {
        drive = driveCommand(drive, { kind: "deliver", messageId: message.id }, "deliver handshake");
      }
    }
    const fenced = drive.world.clients.c1.durable;
    assert.ok(fenced.writerFence !== null, "the handshake did not acquire a fence");

    // §3.13 has classified this slot as foreign: the relay gave it to a
    // different semantic transaction, so the writer has diverged (§3.14).
    const rowUid = encodeRowUid(fenced.writerId, 1 as CreatorRowSeq);
    const body: SemanticAttemptBody = {
      protocolVersion: WEFT_PROTOCOL_VERSION,
      writerId: fenced.writerId,
      deviceTxnSeq: 1 as DeviceTxnSeq,
      txnId: "T-foreign" as TxnId,
      attemptNo: 0 as AttemptNo,
      authoredEpoch: groundedEpoch(fenced),
      authoredSchemaGeneration: groundedSchemaGeneration(fenced),
      kind: "mutation",
      ops: [
        {
          kind: "create",
          table: TABLE,
          rowUid,
          creatorRowSeq: 1 as CreatorRowSeq,
          hlc: { wallMs: 1000, logicalCounter: 0, writerId: fenced.writerId },
        },
      ],
    };
    drive = {
      ...drive,
      world: seedClient(drive.world, "c1", {
        pendingTransactions: {
          L1: {
            localTxnRecordId: "L1" as LocalTxnRecordId,
            logicalIntentId: "G1" as LogicalIntentId,
            writerId: fenced.writerId,
            deviceTxnSeq: 1 as DeviceTxnSeq,
            txnId: "T-foreign" as TxnId,
            attempts: [{ attemptNo: 0 as AttemptNo, semanticBody: body, attemptHash: attemptHashOf(body) }],
            slotState: {
              kind: "unprocessed",
              currentAttemptNo: 0 as AttemptNo,
              latestEvaluatedAttemptNo: null,
            },
            opMetadata: [{ opIndex: 0, baseValue: null, baseSource: null }],
            rebaseAttempts: 0,
            skewAttempts: 0,
            recoveryClassification: "proven_foreign",
            explicitlyRecovered: false,
            withdrawnTo: null,
          },
        },
      }),
    };

    // §3.17 step 1: the wake issues `retire_writer`; then relay and client
    // exchange until the rotation lands.
    drive = driveCommand(
      drive,
      { kind: "client_event", clientId: d0.clientId, event: { kind: "wake_sync", nowMs: drive.world.nowMs } },
      "wake with proven_foreign intent",
    );
    for (let round = 0; round < 4; round += 1) {
      for (const message of [...drive.world.network]) {
        drive = driveCommand(drive, { kind: "deliver", messageId: message.id }, `deliver round ${round}`);
      }
    }

    const after = drive.world.clients.c1.durable;
    assert.notStrictEqual(
      String(after.writerId),
      String(fenced.writerId),
      "§3.17 the writer was not rotated after retirement",
    );
    const relayWriter = Object.values(drive.world.relay.writers).find(
      (w) => String(w.writerId) === String(fenced.writerId),
    );
    assert.strictEqual(relayWriter?.status, "retired", "§3.7 the old writer was not retired");

    const rewritten = Object.values(after.pendingTransactions).find(
      (t) => String(t.writerId) === String(after.writerId),
    );
    assert.strictEqual(rewritten, undefined, "§3.17 inboxed the recoverable set; it must not mint a rewritten body");
    assert.strictEqual(after.quarantine.L1?.reason, "inbox");
    assert.strictEqual(String(after.quarantine.L1.logicalIntentId), "G1");
  });

  test("§3.17 a bound retryable is aborted under the fence before the writer retires", () => {
    const base = freshWorld();
    const d0 = base.clients.c1.durable;
    let drive: RelayDrive = { world: base, history: initialHistory(base) };
    drive = driveCommand(
      drive,
      { kind: "client_event", clientId: d0.clientId, event: { kind: "wake_sync", nowMs: base.nowMs } },
      "wake to handshake",
    );
    for (let round = 0; round < 2; round += 1) {
      for (const message of [...drive.world.network]) {
        drive = driveCommand(drive, { kind: "deliver", messageId: message.id }, "deliver handshake");
      }
    }
    const fenced = drive.world.clients.c1.durable;
    assert.ok(fenced.writerFence !== null, "the handshake did not acquire a fence");

    const rowUid = encodeRowUid(fenced.writerId, 1 as CreatorRowSeq);
    const address = { table: TABLE, rowUid, field: EXACT_FIELDS[0] };
    const retryHlc = { wallMs: 2000, logicalCounter: 0, writerId: fenced.writerId };
    const retryBody: SemanticAttemptBody = {
      protocolVersion: WEFT_PROTOCOL_VERSION,
      writerId: fenced.writerId,
      deviceTxnSeq: 1 as DeviceTxnSeq,
      txnId: "T-retry" as TxnId,
      attemptNo: 0 as AttemptNo,
      authoredEpoch: groundedEpoch(fenced),
      authoredSchemaGeneration: groundedSchemaGeneration(fenced),
      kind: "mutation",
      ops: [
        {
          kind: "set",
          mode: "exact_base",
          table: TABLE,
          rowUid,
          field: EXACT_FIELDS[0],
          value: canonical("mine"),
          hlc: retryHlc,
          base: {
            kind: "present",
            hlc: { wallMs: 900, logicalCounter: 0, writerId: fenced.writerId },
            hash: "stale" as Digest,
          },
        },
      ],
    };
    const current: FieldRecord = {
      ...address,
      scopeId: fenced.scopeId,
      value: canonical("theirs"),
      hlc: { wallMs: 3000, logicalCounter: 0, writerId: fenced.writerId },
      relaySeq: 4 as RelaySeq,
    };
    const retryReceipt: AttemptReceipt = {
      scopeId: fenced.scopeId,
      writerId: fenced.writerId,
      deviceTxnSeq: 1 as DeviceTxnSeq,
      txnId: "T-retry" as TxnId,
      attemptNo: 0 as AttemptNo,
      attemptHash: attemptHashOf(retryBody),
      outcomeEpoch: groundedEpoch(fenced),
      terminal: false,
      outcome: {
        kind: "merge_required",
        conflicts: [{ opIndex: 0, current: { kind: "present", record: current } }],
      },
      outcomeRelaySeq: 4 as RelaySeq,
    };
    const puBody: SemanticAttemptBody = {
      protocolVersion: WEFT_PROTOCOL_VERSION,
      writerId: fenced.writerId,
      deviceTxnSeq: 2 as DeviceTxnSeq,
      txnId: "T-pu" as TxnId,
      attemptNo: 0 as AttemptNo,
      authoredEpoch: groundedEpoch(fenced),
      authoredSchemaGeneration: groundedSchemaGeneration(fenced),
      kind: "mutation",
      ops: [
        {
          kind: "set",
          mode: "exact_base",
          table: TABLE,
          rowUid,
          field: EXACT_FIELDS[0],
          value: canonical("follow"),
          hlc: { wallMs: 2100, logicalCounter: 0, writerId: fenced.writerId },
          base: {
            kind: "present",
            hlc: retryHlc,
            hash: "pending" as Digest,
          },
        },
      ],
    };

    const wk = writerKey(fenced.scopeId, fenced.writerId);
    const rk = receiptKey(fenced.scopeId, fenced.writerId, 1 as DeviceTxnSeq, 0 as AttemptNo);
    const relayWriter = drive.world.relay.writers[wk];
    assert.ok(relayWriter !== undefined, "handshake did not register the writer");

    drive = {
      ...drive,
      world: {
        ...seedClient(drive.world, "c1", {
          nextDeviceTxnSeq: 3 as DeviceTxnSeq,
          pendingTransactions: {
            L1: {
              localTxnRecordId: "L1" as LocalTxnRecordId,
              logicalIntentId: "G-retry" as LogicalIntentId,
              writerId: fenced.writerId,
              deviceTxnSeq: 1 as DeviceTxnSeq,
              txnId: "T-retry" as TxnId,
              attempts: [{ attemptNo: 0 as AttemptNo, semanticBody: retryBody, attemptHash: attemptHashOf(retryBody) }],
              slotState: {
                kind: "retryable",
                currentAttemptNo: 0 as AttemptNo,
                latestEvaluatedAttemptNo: 0 as AttemptNo,
                receipt: retryReceipt,
              },
              opMetadata: [{ opIndex: 0, baseValue: canonical("orig"), baseSource: { kind: "relay" } }],
              rebaseAttempts: 0,
              skewAttempts: 0,
              recoveryClassification: null,
              explicitlyRecovered: false,
              withdrawnTo: null,
            },
            L2: {
              localTxnRecordId: "L2" as LocalTxnRecordId,
              logicalIntentId: "G-pu" as LogicalIntentId,
              writerId: fenced.writerId,
              deviceTxnSeq: 2 as DeviceTxnSeq,
              txnId: "T-pu" as TxnId,
              attempts: [{ attemptNo: 0 as AttemptNo, semanticBody: puBody, attemptHash: attemptHashOf(puBody) }],
              slotState: {
                kind: "unprocessed",
                currentAttemptNo: 0 as AttemptNo,
                latestEvaluatedAttemptNo: null,
              },
              opMetadata: [
                {
                  opIndex: 0,
                  baseValue: canonical("mine"),
                  baseSource: { kind: "pending", localTxnRecordId: "L1" as LocalTxnRecordId, opIndex: 0 },
                },
              ],
              rebaseAttempts: 0,
              skewAttempts: 0,
              recoveryClassification: "proven_unprocessed",
              explicitlyRecovered: false,
              withdrawnTo: null,
            },
          },
        }),
        relay: {
          ...drive.world.relay,
          writers: {
            ...drive.world.relay.writers,
            [wk]: {
              ...relayWriter,
              processedTxnSeq: 0 as DeviceTxnSeq,
              openSlot: {
                txnId: "T-retry" as TxnId,
                attemptNo: 0 as AttemptNo,
                attemptHash: attemptHashOf(retryBody),
                retryableCount: 1,
              },
            },
          },
          receipts: {
            ...drive.world.relay.receipts,
            [rk]: retryReceipt,
          },
        },
      },
    };

    drive = driveCommand(
      drive,
      { kind: "client_event", clientId: d0.clientId, event: { kind: "wake_sync", nowMs: drive.world.nowMs } },
      "wake: drop PENDING, abort bound slot, do not retire yet",
    );
    const afterAbort = drive.world.clients.c1.durable;
    const abortAttempt = afterAbort.pendingTransactions.L1?.attempts;
    const abortBody = abortAttempt?.[abortAttempt.length - 1]?.semanticBody;
    assert.ok(abortBody !== undefined && abortBody.kind === "abort", "§3.17 step 5 no rewind abort was authored");
    assert.strictEqual(abortBody.reason, ABORT_REASON_REWIND);
    assert.strictEqual(
      afterAbort.pendingTransactions.L2?.opMetadata[0]?.baseSource?.kind,
      "relay",
      "§3.17 step 4 did not drop the inbox-bound PENDING edge",
    );
    assert.strictEqual(
      String(afterAbort.writerId),
      String(fenced.writerId),
      "retired before the abort was transmitted",
    );

    for (let round = 0; round < 12; round += 1) {
      const rotated = String(drive.world.clients.c1.durable.writerId) !== String(fenced.writerId);
      const abortLanded = Object.values(drive.world.relay.receipts).some(
        (r) => r.outcome.kind === "aborted" && r.outcome.reason === ABORT_REASON_REWIND,
      );
      if (rotated && abortLanded) break;
      const messages = [...drive.world.network];
      if (messages.length === 0) {
        drive = driveCommand(
          drive,
          { kind: "client_event", clientId: d0.clientId, event: { kind: "wake_sync", nowMs: drive.world.nowMs } },
          `wake rewind round ${round}`,
        );
        continue;
      }
      for (const message of messages) {
        drive = driveCommand(drive, { kind: "deliver", messageId: message.id }, `deliver rewind round ${round}`);
      }
    }

    const after = drive.world.clients.c1.durable;
    assert.notStrictEqual(
      String(after.writerId),
      String(fenced.writerId),
      "§3.17 the writer was not rotated after abort-then-retire",
    );
    const retired = Object.values(drive.world.relay.writers).find(
      (w) => String(w.writerId) === String(fenced.writerId),
    );
    assert.strictEqual(retired?.status, "retired", "§3.7 the old writer was not retired");
    assert.ok(
      Object.values(drive.world.relay.receipts).some(
        (r) => r.outcome.kind === "aborted" && r.outcome.reason === ABORT_REASON_REWIND,
      ),
      "§3.17 the bound retryable was not aborted at the relay before retirement",
    );
    assert.strictEqual(retired?.openSlot, null, "the retired writer still names an open retryable slot");
    assert.strictEqual(after.quarantine.L2?.reason, "inbox");
    const leftover = after.quarantine.L1;
    if (leftover !== undefined) {
      assert.strictEqual(leftover.reason, "inbox");
      assert.ok(leftover.ops.length > 0, "rewind abort inboxed empty leftover");
    }
    assert.strictEqual(
      Object.values(after.pendingTransactions).find((t) => String(t.writerId) === String(after.writerId)),
      undefined,
      "§3.17 inboxed leftover; it must not mint a rewritten body",
    );
  });

  /**
   * §3.16. Recover mints a fresh logical intent. The quarantined record's
   * stored id names the abandoned lineage; substituting the quarantine
   * storage key would claim a lineage that never existed.
   */
  test("§3.16 recover mints a fresh logical_intent_id", () => {
    const base = freshWorld();
    const d = base.clients.c1.durable;
    const rowUid = encodeRowUid(d.writerId, 1 as CreatorRowSeq);
    const address = { table: TABLE, rowUid, field: LWW_FIELDS[0] };
    const row = liveRow({ rowUid, relaySeq: 1 as RelaySeq });

    const world = seedClient(base, "c1", {
      shadow: {
        ...d.shadow,
        rows: { ...d.shadow.rows, [rowKey(row)]: row },
      },
      overlay: {
        ...d.overlay,
        rows: {
          ...d.overlay.rows,
          [rowKey(row)]: { table: TABLE, rowUid, liveness: "live" as const },
        },
      },
      quarantine: {
        Q1: {
          id: "Q1",
          logicalIntentId: "G-retained" as LogicalIntentId,
          originalWriterId: d.writerId,
          originalDeviceTxnSeq: 1 as DeviceTxnSeq,
          txnId: "T-old" as TxnId,
          reason: "lineage_uncertain",
          recoveryClassification: "historically_ambiguous",
          ops: [
            {
              kind: "set",
              mode: "lww",
              ...address,
              value: canonical("recovered"),
              hlc: { wallMs: 1500, logicalCounter: 0, writerId: d.writerId },
            },
          ],
        },
      },
    });

    let drive: RelayDrive = { world, history: initialHistory(world) };
    drive = driveCommand(
      drive,
      {
        kind: "client_event",
        clientId: d.clientId,
        event: {
          kind: "resolve_quarantined",
          quarantineId: "Q1",
          decision: "recover",
          nowMs: world.nowMs,
        },
      },
      "§3.16 an explicit decision to recover",
    );

    const after = drive.world.clients.c1.durable;
    assert.strictEqual(after.quarantine.Q1, undefined, "the quarantined record was not consumed");
    const recovered = Object.values(after.pendingTransactions).find((t) => t.explicitlyRecovered);
    assert.ok(recovered !== undefined, "§3.16 recovery authored nothing");
    assert.notStrictEqual(
      String(recovered.logicalIntentId),
      "G-retained",
      "§3.16 recover must mint a fresh logical intent, not continue the abandoned one",
    );
    assert.notStrictEqual(
      String(recovered.logicalIntentId),
      "Q1",
      "§2.12 the quarantine record's STORAGE KEY was substituted for the logical intent id",
    );
    assert.notStrictEqual(String(recovered.txnId), "T-old", "the incarnation must be new");
  });

  /**
   * §5.5 / §8.21. A settling transaction releases only the keys nothing else
   * still owns. Overwriting every settled key from the shadow destroys a
   * still-unsettled transaction's optimistic value on the same key; the
   * overlay is the only place that value exists. Both directions: a key
   * another transaction owns keeps the local value; a key nothing owns takes
   * the authoritative one.
   */
  test("§5.5 finalization does not clobber a key another unsettled transaction owns", () => {
    const base = freshWorld();
    const clientKey = "c1";
    const d0 = base.clients[clientKey].durable;
    const rowUid = encodeRowUid(d0.writerId, 1 as CreatorRowSeq);
    const shared = { table: TABLE, rowUid, field: LWW_FIELDS[0] };
    const solo = { table: TABLE, rowUid, field: LWW_FIELDS[1] };
    const row = liveRow({ rowUid, relaySeq: 1 as RelaySeq });

    // Authoritative state the client already holds for both fields.
    const seeded: ClientState = {
      ...base.clients[clientKey],
      durable: {
        ...d0,
        lastRelaySeq: 5 as RelaySeq,
        shadow: {
          epoch: INITIAL_EPOCH,
          rows: { [rowKey(row)]: row },
          fields: {
            [fieldKey(shared)]: fieldRecord({ ...shared, value: canonical("server-shared") }),
            [fieldKey(solo)]: fieldRecord({ ...solo, value: canonical("server-solo") }),
          },
        },
        overlay: {
          fields: {
            [fieldKey(shared)]: { ...shared, value: canonical("server-shared") },
            [fieldKey(solo)]: { ...solo, value: canonical("server-solo") },
          },
          rows: { [rowKey(row)]: { table: TABLE, rowUid, liveness: "live" } },
        },
      },
    };

    // Two local transactions. The first writes both fields; the second writes
    // only the shared one, and outlives the first.
    const first = authorLocally(
      seeded,
      { kind: "set_field", targetIndex: 0, field: LWW_FIELDS[0], value: "first-shared" },
      base.nowMs,
    );
    const withSolo = authorLocally(
      first,
      { kind: "set_field", targetIndex: 0, field: LWW_FIELDS[1], value: "first-solo" },
      base.nowMs,
    );
    const second = authorLocally(
      withSolo,
      { kind: "set_field", targetIndex: 0, field: LWW_FIELDS[0], value: "second-shared" },
      base.nowMs,
    );

    const records = Object.entries(second.durable.pendingTransactions).sort(
      (a, b) => (a[1].deviceTxnSeq as number) - (b[1].deviceTxnSeq as number),
    );
    assert.strictEqual(records.length, 3, "the three local transactions were not all authored");
    // Terminalize the first two (the one owning both fields, and the one
    // owning only `solo`) while the third still owns `shared`.
    const settledPending = { ...second.durable.pendingTransactions };
    for (const [id, txn] of records.slice(0, 2)) {
      settledPending[id] = {
        ...txn,
        slotState: {
          kind: "terminal_awaiting_cursor",
          terminalAttemptNo: 0 as AttemptNo,
          receipt: receipt({
            writerId: txn.writerId,
            deviceTxnSeq: txn.deviceTxnSeq,
            txnId: txn.txnId,
            attemptHash: txn.attempts[0].attemptHash,
            outcomeRelaySeq: 3 as RelaySeq,
          }),
        },
      };
    }

    const finalized = finalizeTerminals({
      ...second.durable,
      pendingTransactions: settledPending,
    });

    // The key the third transaction still owns keeps its optimistic value.
    assert.strictEqual(
      new TextDecoder().decode(finalized.overlay.fields[fieldKey(shared)].value),
      "second-shared",
      "§5.5 finalization destroyed a still-unsettled transaction's optimistic value",
    );
    // And the key nothing owns any more takes the authoritative one.
    assert.strictEqual(
      new TextDecoder().decode(finalized.overlay.fields[fieldKey(solo)].value),
      "server-solo",
      "§5.5 a settled key was not reconciled to authoritative state",
    );
  });

  /**
   * §2.12. A local mutation is never refused. While authoring is paused
   * (§6.3 blocked clock), the domain change commits and the intent is
   * recorded with no semantic attempt. The attempt is authored when
   * authoring resumes. This is the authoring pause; §3.13's scan pauses
   * transmission only.
   */
  test("§2.12 / §6.3 a local mutation during a blocked clock is held, then authored", () => {
    const base = freshWorld();
    const clientKey = "c1";
    const d = base.clients[clientKey].durable;
    const rowUid = encodeRowUid(d.writerId, 1 as CreatorRowSeq);
    // §6.3: the accepted observation floor has run so far ahead of relay
    // time that no stamp above it could be accepted, so the skew repair has
    // no valid correction. That is what holds `blockedClock` across the
    // wake; a bare flag would be cleared by `reconcileRetryables` (§6.6).
    const relayNowMs = 1_000;
    const floor: Hlc = { wallMs: 500_000, logicalCounter: 0, writerId: d.writerId };
    const skewedBody: SemanticAttemptBody = {
      protocolVersion: WEFT_PROTOCOL_VERSION,
      writerId: d.writerId,
      deviceTxnSeq: 1 as DeviceTxnSeq,
      txnId: "T-skew" as TxnId,
      attemptNo: 0 as AttemptNo,
      authoredEpoch: groundedEpoch(d),
      authoredSchemaGeneration: groundedSchemaGeneration(d),
      kind: "mutation",
      ops: [
        {
          kind: "create",
          table: TABLE,
          rowUid,
          creatorRowSeq: 1 as CreatorRowSeq,
          hlc: { wallMs: 900_000, logicalCounter: 0, writerId: d.writerId },
        },
      ],
    };
    const skewed: ClientState = {
      ...base.clients[clientKey],
      durable: {
        ...d,
        observedHlcFloor: floor,
        nextDeviceTxnSeq: 2 as DeviceTxnSeq,
        nextCreatorRowSeq: 2 as CreatorRowSeq,
        pendingTransactions: {
          L1: {
            localTxnRecordId: "L1" as LocalTxnRecordId,
            logicalIntentId: "G-skew" as LogicalIntentId,
            writerId: d.writerId,
            deviceTxnSeq: 1 as DeviceTxnSeq,
            txnId: "T-skew" as TxnId,
            attempts: [
              {
                attemptNo: 0 as AttemptNo,
                semanticBody: skewedBody,
                attemptHash: attemptHashOf(skewedBody),
              },
            ],
            slotState: {
              kind: "retryable",
              currentAttemptNo: 0 as AttemptNo,
              latestEvaluatedAttemptNo: 0 as AttemptNo,
              receipt: receipt({
                writerId: d.writerId,
                deviceTxnSeq: 1 as DeviceTxnSeq,
                txnId: "T-skew" as TxnId,
                attemptHash: attemptHashOf(skewedBody),
                terminal: false,
                outcome: {
                  kind: "clock_skew",
                  relayNowMs,
                  maximumAcceptedWallMs: relayNowMs,
                  offendingOpIndexes: [0],
                },
              }),
            },
            opMetadata: [{ opIndex: 0, baseValue: null, baseSource: null }],
            rebaseAttempts: 0,
            skewAttempts: 0,
            recoveryClassification: null,
            explicitlyRecovered: false,
            withdrawnTo: null,
          },
        },
      },
    };
    // The wake that discovers §6.3's condition and enters the blocked state.
    const blocked = clientCore.step(skewed, { kind: "wake_sync", nowMs: base.nowMs }).state;
    assert.strictEqual(blocked.durable.blockedClock, true, "§6.3 the blocked-clock state was not entered");

    const intent = demoLocalMutationModel.intent(
      blocked,
      { kind: "create_row", field: LWW_FIELDS[0], value: "while-blocked" },
      base.nowMs,
    );
    assert.ok(intent !== null);
    const held = clientCore.step(blocked, {
      kind: "local_mutation",
      intent,
      nowMs: base.nowMs,
    }).state;

    const heldRecords = Object.values(held.durable.heldIntents);
    assert.strictEqual(heldRecords.length, 1, "§2.12 the local write was refused, not held");
    // §2.12: §6.3's writer is stable (only the clock is blocked), so the
    // row takes its identity now and is visible now. §6.3 has no bounded
    // duration; withholding it would be the refusal §2.12 exists to avoid.
    const reserved = heldRecords[0].reservedRows;
    assert.strictEqual(reserved.length, 1, "§2.12 the held create reserved no row identity");
    assert.ok(
      held.durable.overlay.rows[rowKey({ table: TABLE, rowUid: reserved[0].rowUid })] !== undefined,
      "§2.12 the row created while the clock was blocked is not visible to the application",
    );
    assert.strictEqual(
      Object.keys(held.durable.pendingTransactions).length,
      1,
      "§6.3 an attempt was authored against a clock the relay is known to reject",
    );
    const record = heldRecords[0];

    // §6.3 the accepted floor is no longer ahead of relay time, so a valid
    // correction exists again. §6.6 is why this is self-clearing: otherwise
    // the client could escape only by taking a new writer and discarding
    // slot state for a transient clock condition.
    const unblocked: ClientState = {
      ...held,
      durable: { ...held.durable, observedHlcFloor: null },
    };
    const resumed = clientCore.step(unblocked, {
      kind: "wake_sync",
      nowMs: base.nowMs,
    }).state;

    assert.strictEqual(
      resumed.durable.blockedClock,
      false,
      "§6.3/§6.6 the blocked state did not clear once a correction became possible",
    );
    assert.strictEqual(
      Object.keys(resumed.durable.heldIntents).length,
      0,
      "§2.12 held intent was not authored once authoring resumed",
    );
    const authored = resumed.durable.pendingTransactions[String(record.localTxnRecordId)];
    assert.ok(
      authored !== undefined,
      "§2.12 the authored record did not keep the local record id it was accepted under",
    );
    assert.strictEqual(
      String(authored.logicalIntentId),
      String(record.logicalIntentId),
      "§2.12 the retained intent did not survive being held",
    );
    assert.strictEqual(authored.attempts.length, 1, "no attempt was authored");
    // §2.6 the row uid comes from the writer that will push it, unchanged
    // across a §6.3 hold, which is why §2.12 allocates it at hold time. The
    // attempt is authored under the identity the row is already visible under,
    // not a second one drawn from `nextCreatorRowSeq`.
    const body = authored.attempts[0].semanticBody;
    assert.ok(body.kind === "mutation");
    const create = body.ops[0];
    assert.ok(create.kind === "create");
    assert.strictEqual(String(create.rowUid), String(encodeRowUid(resumed.durable.writerId, 2 as CreatorRowSeq)));
    assert.strictEqual(
      String(create.rowUid),
      String(reserved[0].rowUid),
      "§2.12 the authored create replaced the row the user could already see with a different one",
    );
  });

  /**
   * §3.13. A fenced status scan pauses transmission. Authoring continues.
   * The scan classifies what was unresolved when it began, so a
   * transaction authored afterwards is not in the set being classified.
   */
  test("§3.13 a fenced status scan pauses transmission but not authoring", () => {
    const base = freshWorld();
    const clientKey = "c1";
    const d = base.clients[clientKey].durable;
    const body: SemanticAttemptBody = {
      protocolVersion: WEFT_PROTOCOL_VERSION,
      writerId: d.writerId,
      deviceTxnSeq: 1 as DeviceTxnSeq,
      txnId: "T-scan" as TxnId,
      attemptNo: 0 as AttemptNo,
      authoredEpoch: groundedEpoch(d),
      authoredSchemaGeneration: groundedSchemaGeneration(d),
      kind: "mutation",
      ops: [
        {
          kind: "create",
          table: TABLE,
          rowUid: encodeRowUid(d.writerId, 1 as CreatorRowSeq),
          creatorRowSeq: 1 as CreatorRowSeq,
          hlc: { wallMs: 1000, logicalCounter: 0, writerId: d.writerId },
        },
      ],
    };
    const withIntent: ClientState = {
      ...base.clients[clientKey],
      durable: {
        ...d,
        nextDeviceTxnSeq: 2 as DeviceTxnSeq,
        nextCreatorRowSeq: 2 as CreatorRowSeq,
        pendingTransactions: {
          L1: {
            localTxnRecordId: "L1" as LocalTxnRecordId,
            logicalIntentId: "G1" as LogicalIntentId,
            writerId: d.writerId,
            deviceTxnSeq: 1 as DeviceTxnSeq,
            txnId: "T-scan" as TxnId,
            attempts: [{ attemptNo: 0 as AttemptNo, semanticBody: body, attemptHash: attemptHashOf(body) }],
            slotState: {
              kind: "unprocessed",
              currentAttemptNo: 0 as AttemptNo,
              latestEvaluatedAttemptNo: null,
            },
            opMetadata: [{ opIndex: 0, baseValue: null, baseSource: null }],
            rebaseAttempts: 0,
            skewAttempts: 0,
            recoveryClassification: null,
            explicitlyRecovered: false,
            withdrawnTo: null,
          },
        },
      },
    };

    // §3.13 steps 1-2: a restart with unresolved intent begins the scan.
    const scanning = clientCore.step(withIntent, {
      kind: "restart",
      nowMs: base.nowMs,
    }).state;
    assert.ok(scanning.ephemeral.statusScan !== null, "the scan did not begin");
    assert.strictEqual(transmissionPaused(scanning.ephemeral), true, "§3.13(1) transmission was not paused");

    const intent = demoLocalMutationModel.intent(
      scanning,
      { kind: "create_row", field: LWW_FIELDS[0], value: "during-scan" },
      base.nowMs,
    );
    assert.ok(intent !== null);
    const authored = clientCore.step(scanning, {
      kind: "local_mutation",
      intent,
      nowMs: base.nowMs,
    }).state;

    assert.strictEqual(
      Object.keys(authored.durable.heldIntents).length,
      0,
      "§3.13 pauses TRANSMISSION only; intent authored after the scan began is simply not in the set being classified",
    );
    assert.strictEqual(
      Object.keys(authored.durable.pendingTransactions).length,
      2,
      "the new intent was not authored during a transmission-only pause",
    );
    // And the scan still holds transmission: no push may go out for this writer.
    assert.ok(!authored.ephemeral.carriers.push, "§3.13(1) a mutation was transmitted while the scan was in progress");
  });

  /**
   * §3.9 / §3.13. Entering `diverged` must begin the recovery. Waiting
   * for an unrelated restart would leave the slot holding its writer
   * sequence while nothing in the loop asks about it.
   */
  test("§3.9 entering DIVERGED begins §3.13's fenced status scan", () => {
    const base = freshWorld();
    const d = base.clients.c1.durable;
    const rowUid = encodeRowUid(d.writerId, 1 as CreatorRowSeq);
    const body: SemanticAttemptBody = {
      protocolVersion: WEFT_PROTOCOL_VERSION,
      writerId: d.writerId,
      deviceTxnSeq: 1 as DeviceTxnSeq,
      txnId: "T-div" as TxnId,
      attemptNo: 0 as AttemptNo,
      authoredEpoch: groundedEpoch(d),
      authoredSchemaGeneration: groundedSchemaGeneration(d),
      kind: "mutation",
      ops: [
        {
          kind: "create",
          table: TABLE,
          rowUid,
          creatorRowSeq: 1 as CreatorRowSeq,
          hlc: { wallMs: 1000, logicalCounter: 0, writerId: d.writerId },
        },
      ],
    };
    const sessionId = "sess:div" as SessionId;
    const requestId = "req:div" as RequestId;
    const state: ClientState = {
      durable: {
        ...d,
        nextDeviceTxnSeq: 2 as DeviceTxnSeq,
        nextCreatorRowSeq: 2 as CreatorRowSeq,
        pendingTransactions: {
          L1: {
            localTxnRecordId: "L1" as LocalTxnRecordId,
            logicalIntentId: "G1" as LogicalIntentId,
            writerId: d.writerId,
            deviceTxnSeq: 1 as DeviceTxnSeq,
            txnId: "T-div" as TxnId,
            attempts: [{ attemptNo: 0 as AttemptNo, semanticBody: body, attemptHash: attemptHashOf(body) }],
            slotState: {
              kind: "unprocessed",
              currentAttemptNo: 0 as AttemptNo,
              latestEvaluatedAttemptNo: null,
            },
            opMetadata: [{ opIndex: 0, baseValue: null, baseSource: null }],
            rebaseAttempts: 0,
            skewAttempts: 0,
            recoveryClassification: null,
            explicitlyRecovered: false,
            withdrawnTo: null,
          },
        },
      },
      ephemeral: {
        ...base.clients.c1.ephemeral,
        sessionId,
        carriers: {
          push: {
            kind: "push",
            requestId,
            openedAtMs: base.nowMs,
            writerId: d.writerId,
            deviceTxnSeq: 1 as DeviceTxnSeq,
            attemptNo: 0 as AttemptNo,
          },
        },
      },
    };

    // §3.9: a receipt for an attempt number above every attempt this
    // database ever prepared. Only a different copy of this writer could
    // have authored it.
    const after = clientCore.step(state, {
      kind: "receive",
      nowMs: base.nowMs,
      envelope: {
        kind: "session_envelope",
        scopeId: SCOPE_ID,
        sessionId,
        requestId,
        body: {
          kind: "push_receipt",
          receipt: receipt({
            writerId: d.writerId,
            deviceTxnSeq: 1 as DeviceTxnSeq,
            txnId: "T-div" as TxnId,
            attemptNo: 7 as AttemptNo,
            attemptHash: "h:foreign" as AttemptHash,
          }),
        },
      },
    }).state;

    assert.strictEqual(
      after.durable.pendingTransactions.L1.slotState.kind,
      "diverged",
      "§3.9 the slot did not diverge on a receipt above every locally prepared attempt",
    );
    assert.ok(
      after.ephemeral.statusScan !== null,
      "§3.13 entering DIVERGED did not begin the fenced status scan; the slot would hold its writer sequence until an unrelated restart",
    );
    assert.strictEqual(
      transmissionPaused(after.ephemeral),
      true,
      "§3.13(1) the scan did not pause transmission for this writer",
    );
    assert.strictEqual(
      after.ephemeral.sessionId,
      null,
      "§3.13(2) the session must be dropped so the next handshake IS the fence acquisition",
    );
  });
});

// ===========================================================================
// Genesis: a client that has never negotiated anything (§2.1, §7.5)
//
// The world seeds `c3` from `client/bootstrap.ts`'s shape. The generated
// sweep reaches both conditions (`w_genesis_*`); these say what each does.
// ===========================================================================

/**
 * Newest in-flight message in one direction, for stepping a scenario.
 * Split by direction so the envelope discriminant narrows the type.
 */
function newestToRelay(world: WorldState) {
  for (let i = world.network.length - 1; i >= 0; i -= 1) {
    const m = world.network[i];
    if (m.direction === "client_to_relay") return m;
  }
  return null;
}

function newestToClient(world: WorldState) {
  for (let i = world.network.length - 1; i >= 0; i -= 1) {
    const m = world.network[i];
    if (m.direction === "relay_to_client") return m;
  }
  return null;
}

describe("genesis client (§2.1, §7.5)", () => {
  const GENESIS = String(GENESIS_CLIENT_IDS[0]);

  /**
   * Epoch path through the ordinary machinery. §2.12 holds the write,
   * §7.5's handshake grounds the client, and the held queue drains into a
   * transaction stamped with the epoch the relay returned. The handshake
   * is the client core's own request, delivered by the world.
   */
  test("§2.12 local mutation is held before the first handshake, and authored after it", () => {
    let drive: RelayDrive = {
      world: freshWorld(),
      history: initialHistory(freshWorld()),
    };
    const genesis0 = drive.world.clients[GENESIS].durable;
    assert.strictEqual(
      genesis0.writerEpoch,
      null,
      "the world no longer seeds a genesis client; this scenario is meaningless without one",
    );
    assert.strictEqual(Number(genesis0.schemaGeneration), 0);

    // --- a write arrives before anything has been negotiated ---------------
    drive = driveCommand(
      drive,
      {
        kind: "local_mutation",
        clientId: GENESIS_CLIENT_IDS[0],
        mutation: { kind: "create_row", field: "title" as FieldName, value: "a" },
      },
      "local mutation at genesis",
    );
    const held = drive.world.clients[GENESIS].durable;
    assert.strictEqual(Object.keys(held.heldIntents).length, 1, "§2.12 the write was not accepted-and-held");
    assert.strictEqual(
      Object.keys(held.pendingTransactions).length,
      0,
      "an attempt was authored before any epoch was confirmed: it could never be pushed (§2.1)",
    );

    // --- the client's own handshake, delivered by the world ----------------
    drive = driveCommand(
      drive,
      {
        kind: "client_event",
        clientId: GENESIS_CLIENT_IDS[0],
        event: { kind: "wake_sync", nowMs: drive.world.nowMs },
      },
      "genesis wake_sync",
    );
    const request = newestToRelay(drive.world);
    assert.ok(request !== null, "the genesis client sent nothing on waking");
    assert.strictEqual(request.envelope.kind, "handshake_envelope");
    drive = driveDeliver(drive, String(request.id), "genesis handshake");
    const response = newestToClient(drive.world);
    assert.ok(response !== null, "the relay answered no handshake");
    drive = driveDeliver(drive, String(response.id), "genesis handshake response");

    // --- grounded, and the held intent authored under what it was told -----
    const grounded = drive.world.clients[GENESIS].durable;
    const scope = drive.world.relay.scopes[String(SCOPE_ID)];
    assert.strictEqual(
      String(grounded.writerEpoch),
      String(scope.epoch),
      "§7.5 the handshake did not ground the client's epoch",
    );
    assert.strictEqual(
      Number(grounded.schemaGeneration),
      Number(scope.schemaGeneration),
      "§7.5 the handshake did not negotiate a schema generation",
    );
    assert.strictEqual(
      Object.keys(grounded.heldIntents).length,
      0,
      "§2.12 the held queue did not drain once authoring resumed",
    );
    const authored = Object.values(grounded.pendingTransactions);
    assert.strictEqual(authored.length, 1, "the held intent produced no transaction");
    const body = authored[0].attempts[0].semanticBody;
    assert.strictEqual(String(body.authoredEpoch), String(scope.epoch));
    assert.strictEqual(Number(body.authoredSchemaGeneration), Number(scope.schemaGeneration));
  });

  /**
   * §2.12 allocates row identity at hold time wherever the writer is
   * stable; §1.4 says a client that never reaches a relay still works.
   * Under §6.2 / §6.3 the hold is brief; under §2.1 it lasts until the
   * first successful handshake.
   *
   * The uid the row is already visible under must be the uid that is
   * authored. A second one from `nextCreatorRowSeq` would swap rows
   * underneath the application and dangle every §2.13 reference to the first.
   */
  test("§2.12 a create held at genesis is visible immediately, and is authored under the same row uid", () => {
    let drive: RelayDrive = {
      world: freshWorld(),
      history: initialHistory(freshWorld()),
    };
    const genesis0 = drive.world.clients[GENESIS].durable;
    assert.strictEqual(genesis0.writerEpoch, null);
    const seqBefore = Number(genesis0.nextCreatorRowSeq);

    drive = driveCommand(
      drive,
      {
        kind: "local_mutation",
        clientId: GENESIS_CLIENT_IDS[0],
        mutation: { kind: "create_row", field: "title" as FieldName, value: "offline" },
      },
      "create at genesis",
    );
    const held = drive.world.clients[GENESIS].durable;

    // §2.6 the uid is `encode(this writer, this creation sequence)` and
    // the watermark moved with it, durably, or two held creates would collide.
    const expectedUid = encodeRowUid(held.writerId, seqBefore as CreatorRowSeq);
    assert.strictEqual(
      Number(held.nextCreatorRowSeq),
      seqBefore + 1,
      "§2.6 the creation watermark did not advance when the uid was handed out",
    );
    const record = Object.values(held.heldIntents)[0];
    assert.ok(record !== undefined, "§2.12 the write was not accepted-and-held");
    assert.deepStrictEqual(
      record.reservedRows.map((r) => String(r.rowUid)),
      [String(expectedUid)],
      "§2.12 the held create reserved no row identity, though the writer is stable",
    );

    // The row is visible to the application.
    const address = { table: TABLE, rowUid: expectedUid };
    const shownRow = held.overlay.rows[rowKey(address)];
    assert.ok(
      shownRow !== undefined,
      "§2.12/§1.4 a create held at genesis put nothing in the overlay: the row the user made does not exist in any projection",
    );
    assert.strictEqual(shownRow.liveness, "live", "§4.3 a create establishes a LIVE row");
    const shownField = held.overlay.fields[fieldKey({ ...address, field: "title" as FieldName })];
    assert.ok(
      shownField !== undefined,
      "the opening field of a held create is not visible either: the row would render blank",
    );
    assert.deepStrictEqual(shownField.value, canonical("offline"));

    // And the invariant that says so is watching this exact state.
    assert.strictEqual(INVARIANTS_FOR_TESTING.inv_held_intent_is_visible.check(drive.world), null);

    // --- grounded: the same row -------------------------------------------
    drive = driveCommand(
      drive,
      {
        kind: "client_event",
        clientId: GENESIS_CLIENT_IDS[0],
        event: { kind: "wake_sync", nowMs: drive.world.nowMs },
      },
      "genesis wake_sync",
    );
    const request = newestToRelay(drive.world);
    assert.ok(request !== null);
    drive = driveDeliver(drive, String(request.id), "genesis handshake");
    const response = newestToClient(drive.world);
    assert.ok(response !== null);
    drive = driveDeliver(drive, String(response.id), "genesis handshake response");

    const grounded = drive.world.clients[GENESIS].durable;
    assert.strictEqual(Object.keys(grounded.heldIntents).length, 0);
    const authored = grounded.pendingTransactions[String(record.localTxnRecordId)];
    assert.ok(authored !== undefined);
    const body = authored.attempts[0].semanticBody;
    assert.ok(body.kind === "mutation");
    const create = body.ops[0];
    assert.ok(create.kind === "create");
    assert.strictEqual(
      String(create.rowUid),
      String(expectedUid),
      "§2.12/§2.7 the authored create took a DIFFERENT uid than the one the row was already visible under: the user's row was replaced by another row",
    );
    assert.strictEqual(
      Number(create.creatorRowSeq),
      seqBefore,
      "the reserved creation sequence was not the one authored",
    );
    assert.strictEqual(
      Number(grounded.nextCreatorRowSeq),
      seqBefore + 1,
      "§2.6 authoring consumed a second creation sequence for a row that already had one",
    );
    // The row never blinked: same key, still live, still holding its title.
    assert.ok(grounded.overlay.rows[rowKey(address)] !== undefined);
    assert.deepStrictEqual(
      grounded.overlay.fields[fieldKey({ ...address, field: "title" as FieldName })]?.value,
      canonical("offline"),
    );
  });

  /**
   * §7.5. `authoringPaused` has a disjunct on `schemaGeneration === null`,
   * beside the epoch's rather than inside it. §7.5 adopts `schemaGeneration`
   * on a compatible schema verdict and `writerEpoch` when the writer is
   * fenced. `relayHandshake` fences the writer before it computes the
   * disposition, independently of the schema verdict. A `schema_mismatch`
   * handshake therefore returns a fence and an epoch while refusing the schema.
   *
   * Checking only the epoch would let authoring proceed. `mutation.ts` would
   * stamp generation 0 into an attempt whose identity §3.8 has already
   * fixed. No relay generation equals 0, so `relayPush` refuses it
   * `schema_generation_changed` for the life of the record and §2.3 bricks
   * that writer's sequence. Holding (§2.12) lets the write survive the upgrade.
   *
   * Not reached by the generated sweep. Every world client presents the one
   * schema identity the scope starts with, so every handshake accepts the schema.
   */
  test("§7.6 a schema-refusing handshake still fences; the genesis client holds rather than stamping the never-negotiated generation", () => {
    // A scope some newer build already advanced to v2. Reached by the
    // relay's own `schemaHandshake`; this world's fixtures offer only one
    // schema identity.
    const relayAhead = withScope(freshWorld(), {
      schemaVersion: 2 as SchemaVersion,
      schemaHash: "sha-v2" as SchemaHash,
      schemaGeneration: 2 as SchemaGeneration,
      schemaRegistry: {
        "1": { hash: "sha-v1" as SchemaHash, firstGeneration: 1 as SchemaGeneration },
        "2": { hash: "sha-v2" as SchemaHash, firstGeneration: 2 as SchemaGeneration },
      },
    });

    let world = model.step(relayAhead, {
      kind: "client_event",
      clientId: GENESIS_CLIENT_IDS[0],
      event: { kind: "wake_sync", nowMs: relayAhead.nowMs },
    }).state;
    const request = newestToRelay(world);
    assert.ok(request !== null);
    world = model.step(world, { kind: "deliver", messageId: request.id }).state;

    const response = newestToClient(world);
    assert.ok(response !== null && response.envelope.kind === "handshake_envelope");
    const hs = response.envelope.body;
    assert.strictEqual(hs.disposition, "schema_mismatch");
    assert.ok(hs.writer !== null, "the premise of this defect: §3.6 fences the writer even when it refuses the schema");

    world = model.step(world, { kind: "deliver", messageId: response.id }).state;
    const admitted = world.clients[GENESIS].durable;
    assert.notStrictEqual(
      admitted.writerEpoch,
      null,
      "the writer half was not adopted; the defect's precondition is gone",
    );
    assert.strictEqual(
      admitted.schemaGeneration,
      null,
      "the schema half stayed unnegotiated, which is this state's whole premise",
    );
    // §2.12 the refusal is retained, so the application can say which one
    // it is held behind rather than queueing writes in silence.
    assert.strictEqual(admitted.schemaRefusal, "schema_mismatch");

    // §7.5. Authoring is paused on the generation alone; the epoch is
    // grounded here, so this passes only because the two are checked separately.
    world = model.step(world, {
      kind: "local_mutation",
      clientId: GENESIS_CLIENT_IDS[0],
      mutation: { kind: "create_row", field: "title" as FieldName, value: "a" },
    }).state;
    const heldState = world.clients[GENESIS].durable;
    assert.strictEqual(
      Object.keys(heldState.heldIntents).length,
      1,
      "the mutation was authored against a generation no relay ever issued",
    );
    assert.strictEqual(
      Object.keys(heldState.pendingTransactions).length,
      0,
      "an attempt was allocated while the generation was still unnegotiated",
    );

    // Nothing to stamp means nothing to refuse: no push is even attempted, so
    // §2.3 never bricks the writer's sequence behind a permanently dead slot.
    world = model.step(world, {
      kind: "client_event",
      clientId: GENESIS_CLIENT_IDS[0],
      event: { kind: "wake_sync", nowMs: world.nowMs },
    }).state;
    const outbound = newestToRelay(world);
    assert.ok(
      outbound === null || outbound.envelope.kind !== "session_envelope" || outbound.envelope.body.kind !== "push",
      "a held intent must not reach the wire",
    );
  });
});

// ===========================================================================
// §2.12 the bound on accepted-but-unauthored intent
// ===========================================================================

describe("§2.12 the bound on held intent", () => {
  const GENESIS = String(GENESIS_CLIENT_IDS[0]);
  const LIMIT = DEFAULT_WORLD_CONFIG.heldIntentLimitBytes;

  function createIntent(client: ClientState, value: string, nowMs: number): LocalMutationIntent {
    const intent = demoLocalMutationModel.intent(
      client,
      { kind: "create_row", field: "title" as FieldName, value },
      nowMs,
    );
    assert.ok(intent !== null, "the local mutation model produced no intent for a create");
    return intent;
  }

  /** One write against a client whose authoring is paused. */
  function write(client: ClientState, value: string, nowMs: number) {
    return clientCore.step(client, {
      kind: "local_mutation",
      intent: createIntent(client, value, nowMs),
      nowMs,
    });
  }

  function genesisClient(world: WorldState): ClientState {
    const client = world.clients[GENESIS];
    assert.strictEqual(
      client.durable.writerEpoch,
      null,
      "the world no longer seeds a genesis client, so authoring is not paused and nothing is held",
    );
    return client;
  }

  /**
   * §2.12: held intent accumulates while the condition lasts, so a bound is
   * declared and the pressure exposed. Both routes in are open-ended, so
   * without this a device takes writes it can never send until storage runs
   * out, with the person's work inside it.
   *
   * The refusal is what a bound costs. Dropping the oldest would discard
   * accepted writes with nothing recorded; dropping the newest would report
   * a success that did not happen. Refusing new work while keeping the old
   * is the one shape that loses nothing.
   */
  test("§2.12 a paused client stops accepting once the queue is full, and keeps what it already holds", () => {
    const world = freshWorld();
    let client = genesisClient(world);
    let refusal: HeldIntentPressure | null = null;
    let accepted = 0;

    for (let i = 0; i < 24 && refusal === null; i += 1) {
      const transition = write(client, `v${String(i)}`, world.nowMs);
      if (transition.heldIntentRefusal !== undefined) {
        refusal = transition.heldIntentRefusal;
        assert.strictEqual(
          transition.state,
          client,
          "a refused write changed durable state: the domain change would commit with no intent behind it (§7.13)",
        );
        break;
      }
      client = transition.state;
      accepted += 1;
    }

    assert.ok(
      refusal !== null,
      `the queue took ${String(accepted)} writes and never closed: the bound is not enforced`,
    );
    assert.ok(
      accepted >= 2,
      "the bound refused the second write: §2.12 binds on accumulation, and a queue that never holds two intents is a refusal dressed as a bound",
    );
    assert.strictEqual(refusal.limitBytes, LIMIT);
    assert.strictEqual(refusal.bytes, heldIntentBytes(client.durable), "the refusal reported pressure it did not have");
    assert.strictEqual(refusal.atLimit, true, "the queue refused a write while reporting room for one");

    // Nothing was dropped to make room, and nothing more goes in.
    const heldBefore = { ...client.durable.heldIntents };
    assert.strictEqual(Object.keys(heldBefore).length, accepted);
    for (let i = 0; i < 3; i += 1) {
      const again = write(client, `after${String(i)}`, world.nowMs);
      assert.ok(again.heldIntentRefusal !== undefined, "the queue reopened without draining");
    }
    assert.deepStrictEqual(
      Object.keys(client.durable.heldIntents).sort(),
      Object.keys(heldBefore).sort(),
      "held intent was dropped to make room for a write that was refused anyway",
    );
    for (const [key, held] of Object.entries(heldBefore)) {
      assert.deepStrictEqual(client.durable.heldIntents[key].intent.ops, held.intent.ops);
    }
  });

  /**
   * §2.12's accept-never-refuse rule governs anything the application could
   * have written with authoring live. One intent larger than the whole bound
   * would otherwise be refused for a condition the application can neither
   * observe nor influence, which is the invisible failure the rule exists to
   * prevent. The bound is on accumulation, so it binds from the second
   * intent on.
   */
  test("§2.12 one intent larger than the whole bound still goes into an empty queue", () => {
    const world = freshWorld();
    const client = genesisClient(world);

    const oversized = write(client, "x".repeat(LIMIT), world.nowMs);
    assert.strictEqual(
      oversized.heldIntentRefusal,
      undefined,
      "a write the application could have made with authoring live was refused for the pause alone",
    );
    assert.strictEqual(Object.keys(oversized.state.durable.heldIntents).length, 1);
    assert.ok(
      heldIntentBytes(oversized.state.durable) > LIMIT,
      "the value did not exceed the bound, so this scenario proves nothing",
    );

    const pressure = heldIntentPressure(oversized.state.durable, demoAuthoringConfig);
    assert.strictEqual(pressure.atLimit, true, "the queue is over the bound and still reports room");
    const next = write(oversized.state, "a", world.nowMs);
    assert.ok(next.heldIntentRefusal !== undefined, "the carve-out applied twice: the bound never binds");
  });

  /**
   * A delete or a restore carries no value, so a bound counting only
   * canonical bytes would let them accumulate for free, which is exactly the
   * unbounded queue §2.12 forbids. Each op is charged for the record stored
   * beside its value.
   */
  test("§2.12 ops that carry no value are charged, so a value-free queue still closes", () => {
    const world = freshWorld();
    let client = write(genesisClient(world), "seed", world.nowMs).state;
    const address = Object.values(client.durable.heldIntents)[0].reservedRows[0];
    assert.ok(address !== undefined, "the held create reserved no row, so there is nothing to delete");

    let refused = false;
    let accepted = 0;
    for (let i = 0; i < 24 && !refused; i += 1) {
      const intent = demoLocalMutationModel.intent(
        client,
        i % 2 === 0 ? { kind: "delete_row", targetIndex: 0 } : { kind: "restore_row", targetIndex: 0 },
        world.nowMs,
      );
      assert.ok(intent !== null, "the model named no row to delete");
      assert.ok(
        intent.ops.every((op) => op.kind !== "set"),
        "this scenario needs ops with no canonical value",
      );
      const transition = clientCore.step(client, { kind: "local_mutation", intent, nowMs: world.nowMs });
      if (transition.heldIntentRefusal !== undefined) {
        refused = true;
        break;
      }
      client = transition.state;
      accepted += 1;
    }
    assert.ok(refused, `${String(accepted)} value-free ops accumulated without the bound ever binding`);
  });

  /**
   * The bound counts what is held now, so the queue drains into authored
   * transactions once the pause clears and takes writes again. A bound that
   * outlived the pause would turn a transient condition into a permanent one.
   */
  test("§2.12 the queue takes writes again once the pause clears and it has drained", () => {
    let drive: RelayDrive = { world: freshWorld(), history: initialHistory(freshWorld()) };
    let filled = 0;
    for (let i = 0; i < 24; i += 1) {
      const client = drive.world.clients[GENESIS];
      const probe = write(client, `v${String(i)}`, drive.world.nowMs);
      if (probe.heldIntentRefusal !== undefined) break;
      drive = driveCommand(
        drive,
        {
          kind: "local_mutation",
          clientId: GENESIS_CLIENT_IDS[0],
          mutation: { kind: "create_row", field: "title" as FieldName, value: `v${String(i)}` },
        },
        `fill ${String(i)}`,
      );
      filled += 1;
    }
    assert.ok(filled >= 2, "the queue never filled");
    assert.ok(
      write(drive.world.clients[GENESIS], "blocked", drive.world.nowMs).heldIntentRefusal !== undefined,
      "the queue is not at the bound, so nothing here shows it reopening",
    );

    // The client's own handshake, delivered by the world, ends the pause.
    drive = driveCommand(
      drive,
      {
        kind: "client_event",
        clientId: GENESIS_CLIENT_IDS[0],
        event: { kind: "wake_sync", nowMs: drive.world.nowMs },
      },
      "genesis wake_sync",
    );
    const request = newestToRelay(drive.world);
    assert.ok(request !== null);
    drive = driveDeliver(drive, String(request.id), "genesis handshake");
    const response = newestToClient(drive.world);
    assert.ok(response !== null);
    drive = driveDeliver(drive, String(response.id), "genesis handshake response");

    const grounded = drive.world.clients[GENESIS].durable;
    assert.strictEqual(Object.keys(grounded.heldIntents).length, 0, "§2.12 the held queue did not drain");
    assert.strictEqual(
      Object.keys(grounded.pendingTransactions).length,
      filled,
      "the drain lost intent that had been accepted",
    );
    const pressure = heldIntentPressure(grounded, demoAuthoringConfig);
    assert.strictEqual(pressure.bytes, 0);
    assert.strictEqual(pressure.atLimit, false, "the bound outlived the pause it was measuring");
  });

  /**
   * The invariant fires on accumulation and not on the one intent the
   * carve-out admits, so it cannot be satisfied by simply never holding
   * anything.
   */
  test("inv_held_intent_bounded [§2.12]", () => {
    const factory = FACTORIES_FOR_TESTING.makeHeldIntentBound(DEFAULT_WORLD_CONFIG);
    const world = freshWorld();
    const oversized = write(genesisClient(world), "x".repeat(LIMIT), world.nowMs).state;
    const one: WorldState = { ...world, clients: { ...world.clients, [GENESIS]: oversized } };
    holds(factory, one);

    const only = Object.values(oversized.durable.heldIntents)[0];
    const twin: HeldIntent = { ...only, localTxnRecordId: "ltr:twin" as LocalTxnRecordId };
    const two: WorldState = {
      ...world,
      clients: {
        ...world.clients,
        [GENESIS]: {
          ...oversized,
          durable: {
            ...oversized.durable,
            heldIntents: { ...oversized.durable.heldIntents, "ltr:twin": twin },
          },
        },
      },
    };
    fires(factory, two, "above the declared bound");
  });
});

// ===========================================================================
// §8.1 mutation testing
//
// Each case authorizes against state A, changes one authority dimension to
// reach state B, then commits against B using A's `Auth`. That is the stale
// re-read §8.1 forbids. A mutation that commits and is noticed by nothing
// is a hole in this harness.
//
// `relayPushWith` is called directly, below `RelayProtocol.step`, because
// a pure `step` cannot represent a stale re-read. See `world.mutation.ts`.
// ===========================================================================

describe("§8.1 mutation testing (relayPushWith)", () => {
  for (const mutationCase of MUTATION_CASES) {
    test(`${mutationCase.dimension}: ${mutationCase.name}`, () => {
      const result = runMutation(
        model,
        invariants,
        relayConfigFrom(DEFAULT_WORLD_CONFIG),
        DEFAULT_WORLD_CONFIG,
        freshWorld(),
        mutationCase,
      );
      // Two acceptable outcomes: the relay refused because that dimension
      // is read from the committing state rather than from `Auth`, or the
      // commit went through and an invariant or theorem caught the state.
      // Anything else is a stale-authority commit that landed unnoticed.
      assert.ok(
        result.refused || result.caughtBy.length > 0,
        `MUTATION SURVIVED: a push committed against state B carrying state A's authority ` +
          `(${result.dimension}) and no invariant or trace theorem noticed. ` +
          `Relay response: ${result.responseKind}. This is a hole in the invariant set, not a passing test.`,
      );
    });
  }

  test("the mutation suite is not vacuous: most cases reach the invariants", () => {
    const results = MUTATION_CASES.map((mutationCase) =>
      runMutation(
        model,
        invariants,
        relayConfigFrom(DEFAULT_WORLD_CONFIG),
        DEFAULT_WORLD_CONFIG,
        freshWorld(),
        mutationCase,
      ),
    );
    const caught = results.filter((r) => r.caughtBy.length > 0);
    // If every mutation were merely refused by the relay, the cases would
    // prove nothing about the invariants.
    assert.ok(
      caught.length >= results.length / 2,
      `only ${caught.length}/${results.length} mutations reached the invariants; the rest were refused by the relay before any state changed:\n${results
        .map((r) => `  ${r.caughtBy.length > 0 ? "CAUGHT  " : "refused "} ${r.dimension} (${r.responseKind})`)
        .join("\n")}`,
    );
  });
});

// ===========================================================================
// §7.1 adversary channel: an envelope no client core produced, targeting the
// six outcomes a well-formed client cannot reach by construction.
// ===========================================================================

describe("§7.1 adversary channel", () => {
  interface AdversaryFixture {
    readonly world: WorldState;
    readonly clientId: ClientId;
    readonly sessionId: SessionId;
    readonly writerId: WriterId;
    readonly writerFence: WriterFence;
    readonly epoch: Epoch;
    readonly schemaGeneration: SchemaGeneration;
  }

  /** A client with a real, admitted handshake: a session and a registered writer. */
  function adversaryFixture(): AdversaryFixture {
    const fixture = buildMutationFixture(model, freshWorld());
    return {
      world: fixture.world,
      clientId: fixture.clientId,
      sessionId: fixture.sessionId,
      writerId: fixture.durable.writerId,
      writerFence: fixture.writer.fence,
      epoch: fixture.scope.epoch,
      schemaGeneration: fixture.scope.schemaGeneration,
    };
  }

  /** Places `envelope` on the wire with no client core involved, then delivers it. */
  function inject(world: WorldState, clientId: ClientId, envelope: ClientEnvelope, messageId: string): WorldState {
    return model.step(
      {
        ...world,
        network: [...world.network, { id: messageId as never, direction: "client_to_relay", clientId, envelope }],
      },
      { kind: "deliver", messageId: messageId as never },
    ).state;
  }

  /** The relay's answer to the most recent `client_to_relay` message, by kind/disposition. */
  function pushOutcomeAfter(
    world: WorldState,
    clientId: ClientId,
  ): { readonly kind: string; readonly disposition: string | null } | null {
    for (let i = world.network.length - 1; i >= 0; i -= 1) {
      const message = world.network[i];
      if (message.direction !== "relay_to_client") continue;
      if (String(message.clientId) !== String(clientId)) continue;
      if (message.envelope.kind !== "session_envelope") continue;
      const body = message.envelope.body;
      if (body.kind === "push_protocol_error") return { kind: body.kind, disposition: body.disposition };
      if (body.kind === "push_receipt") {
        const outcome = body.receipt.outcome;
        return { kind: outcome.kind, disposition: outcome.kind === "rejected" ? outcome.disposition : null };
      }
    }
    return null;
  }

  /**
   * Commits one legitimate field write, hand-built and delivered the same
   * way `world.mutation.ts`'s fixtures do, so an attack below has a genuine
   * relay-held HLC to reuse. Not a real `local_mutation`: this fixture's
   * client never received its own handshake response (only the relay side
   * was delivered, to learn `sessionId`), so its ephemeral state has no
   * session and would re-handshake instead of authoring.
   */
  function commitRealField(f: AdversaryFixture): { readonly world: WorldState; readonly record: FieldRecord } {
    const rowUid = encodeRowUid(f.writerId, 1 as CreatorRowSeq);
    const request = craftPush({
      writerId: f.writerId,
      writerFence: f.writerFence,
      receiptAckSeq: 0 as DeviceTxnSeq,
      deviceTxnSeq: 1 as DeviceTxnSeq,
      txnId: "seed-txn" as TxnId,
      attemptNo: 0 as AttemptNo,
      authoredEpoch: f.epoch,
      authoredSchemaGeneration: f.schemaGeneration,
      ops: [
        {
          kind: "create",
          table: TABLE,
          rowUid,
          creatorRowSeq: 1 as CreatorRowSeq,
          hlc: { wallMs: 1, logicalCounter: 0, writerId: f.writerId },
        },
        {
          kind: "set",
          mode: "lww",
          table: TABLE,
          rowUid,
          field: "title" as FieldName,
          value: canonical("seed"),
          hlc: { wallMs: 1, logicalCounter: 1, writerId: f.writerId },
        },
      ],
    });
    const envelope = craftPushEnvelope(f.sessionId, "seed-req" as RequestId, request);
    const w = inject(f.world, f.clientId, envelope, "seed:push");
    const fields = scopeOf(w.relay)?.fields ?? {};
    const key = Object.keys(fields).sort()[0];
    const record = fields[key];
    assert.ok(record !== undefined, "the seeding create/set never committed a field");
    return { world: w, record };
  }

  test("row_uid_collision: a create op names a foreign writer's namespace", () => {
    const f = adversaryFixture();
    const request = craftPush({
      writerId: f.writerId,
      writerFence: f.writerFence,
      receiptAckSeq: 0 as DeviceTxnSeq,
      deviceTxnSeq: 1 as DeviceTxnSeq,
      txnId: "adv-txn:row-uid" as TxnId,
      attemptNo: 0 as AttemptNo,
      authoredEpoch: f.epoch,
      authoredSchemaGeneration: f.schemaGeneration,
      ops: [
        {
          kind: "create",
          table: TABLE,
          rowUid: "foreign-writer#1" as RowUid,
          creatorRowSeq: 1 as CreatorRowSeq,
          hlc: { wallMs: 1, logicalCounter: 0, writerId: f.writerId },
        },
      ],
    });
    const envelope = craftPushEnvelope(f.sessionId, "adv-req:row-uid" as RequestId, request);
    const after = inject(f.world, f.clientId, envelope, "adv:row-uid");
    assert.deepEqual(pushOutcomeAfter(after, f.clientId), { kind: "rejected", disposition: "row_uid_collision" });
  });

  test("hlc_reuse: an LWW set reasserts a stored HLC with a different value", () => {
    const f = adversaryFixture();
    const seeded = commitRealField(f);
    const request = craftPush({
      writerId: f.writerId,
      writerFence: f.writerFence,
      receiptAckSeq: 0 as DeviceTxnSeq,
      deviceTxnSeq: 2 as DeviceTxnSeq,
      txnId: "adv-txn:hlc-reuse" as TxnId,
      attemptNo: 0 as AttemptNo,
      authoredEpoch: f.epoch,
      authoredSchemaGeneration: f.schemaGeneration,
      ops: [
        {
          kind: "set",
          mode: "lww",
          table: seeded.record.table,
          rowUid: seeded.record.rowUid,
          field: seeded.record.field,
          value: canonical("adversary-value"),
          hlc: seeded.record.hlc,
        },
      ],
    });
    const envelope = craftPushEnvelope(f.sessionId, "adv-req:hlc-reuse" as RequestId, request);
    const after = inject(seeded.world, f.clientId, envelope, "adv:hlc-reuse");
    assert.deepEqual(pushOutcomeAfter(after, f.clientId), { kind: "rejected", disposition: "hlc_reuse" });
  });

  /**
   * `stamp_too_low`, then the three slot-identity codes that need an open
   * retryable slot: `slot_identity_conflict`, `invalid_attempt_progression`,
   * and (after driving `retryableCount` to the relay's ceiling with two more
   * `stamp_too_low` attempts on the same slot) `protocol_retry_cap_exceeded`.
   */
  test("stamp_too_low opens a slot, then slot_identity_conflict, invalid_attempt_progression, and protocol_retry_cap_exceeded", () => {
    const f = adversaryFixture();
    const seeded = commitRealField(f);
    const base = { kind: "present" as const, hlc: seeded.record.hlc, hash: valueDigest(seeded.record.value) };

    const stampTooLowOps = [
      {
        kind: "set" as const,
        mode: "exact_base" as const,
        table: seeded.record.table,
        rowUid: seeded.record.rowUid,
        field: seeded.record.field,
        value: canonical("adversary-stamp"),
        hlc: seeded.record.hlc,
        base,
      },
    ];
    const txnId = "adv-txn:slot" as TxnId;

    const pushAt = (world: WorldState, attemptNo: number, requestId: string): WorldState => {
      const request = craftPush({
        writerId: f.writerId,
        writerFence: f.writerFence,
        receiptAckSeq: 0 as DeviceTxnSeq,
        deviceTxnSeq: 2 as DeviceTxnSeq,
        txnId,
        attemptNo: attemptNo as AttemptNo,
        authoredEpoch: f.epoch,
        authoredSchemaGeneration: f.schemaGeneration,
        ops: stampTooLowOps,
      });
      const envelope = craftPushEnvelope(f.sessionId, requestId as RequestId, request);
      return inject(world, f.clientId, envelope, `adv:${requestId}`);
    };

    // Attempt 0 opens the slot: retryableCount 1.
    let world = pushAt(seeded.world, 0, "adv-req:slot-open");
    assert.deepEqual(pushOutcomeAfter(world, f.clientId), { kind: "stamp_too_low", disposition: null });
    const openedWriter = findWriter(world.relay, SCOPE_ID, f.writerId);
    assert.ok(openedWriter?.openSlot !== null && openedWriter !== null, "stamp_too_low did not open a retryable slot");

    // slot_identity_conflict: the slot's own next attempt number, a
    // different txn_id than the one bound to it. Does not consume the slot.
    const conflictRequest = craftPush({
      writerId: f.writerId,
      writerFence: f.writerFence,
      receiptAckSeq: 0 as DeviceTxnSeq,
      deviceTxnSeq: 2 as DeviceTxnSeq,
      txnId: "adv-txn:slot-foreign" as TxnId,
      attemptNo: 1 as AttemptNo,
      authoredEpoch: f.epoch,
      authoredSchemaGeneration: f.schemaGeneration,
      ops: stampTooLowOps,
    });
    const afterConflict = inject(
      world,
      f.clientId,
      craftPushEnvelope(f.sessionId, "adv-req:slot-conflict" as RequestId, conflictRequest),
      "adv:slot-conflict",
    );
    assert.deepEqual(pushOutcomeAfter(afterConflict, f.clientId), {
      kind: "push_protocol_error",
      disposition: "slot_identity_conflict",
    });

    // invalid_attempt_progression: the slot's own txn_id, an attempt number
    // that is not its successor. Does not consume the slot.
    const progressionRequest = craftPush({
      writerId: f.writerId,
      writerFence: f.writerFence,
      receiptAckSeq: 0 as DeviceTxnSeq,
      deviceTxnSeq: 2 as DeviceTxnSeq,
      txnId,
      attemptNo: 99 as AttemptNo,
      authoredEpoch: f.epoch,
      authoredSchemaGeneration: f.schemaGeneration,
      ops: stampTooLowOps,
    });
    const afterProgression = inject(
      world,
      f.clientId,
      craftPushEnvelope(f.sessionId, "adv-req:slot-progression" as RequestId, progressionRequest),
      "adv:slot-progression",
    );
    assert.deepEqual(pushOutcomeAfter(afterProgression, f.clientId), {
      kind: "push_protocol_error",
      disposition: "invalid_attempt_progression",
    });

    // Two more legitimate-progression retryable attempts drive
    // retryableCount to the relay's ceiling (R = 3).
    world = pushAt(world, 1, "adv-req:slot-retry-1");
    assert.deepEqual(pushOutcomeAfter(world, f.clientId), { kind: "stamp_too_low", disposition: null });
    world = pushAt(world, 2, "adv-req:slot-retry-2");
    assert.deepEqual(pushOutcomeAfter(world, f.clientId), { kind: "stamp_too_low", disposition: null });
    const atCeiling = findWriter(world.relay, SCOPE_ID, f.writerId);
    assert.equal(atCeiling?.openSlot?.retryableCount, DEFAULT_WORLD_CONFIG.maxRetryableReceiptsPerSlot);

    // protocol_retry_cap_exceeded: the slot's own identity and correct
    // successor attempt, which would ordinarily stamp_too_low again; at the
    // ceiling the relay terminalizes it instead.
    world = pushAt(world, 3, "adv-req:slot-ceiling");
    assert.deepEqual(pushOutcomeAfter(world, f.clientId), {
      kind: "rejected",
      disposition: "protocol_retry_cap_exceeded",
    });
  });
});

// ===========================================================================
// Witnesses: do generated traces reach the states the invariants describe?
// ===========================================================================

interface Witness {
  readonly name: string;
  readonly detail: string;
  readonly hit: (world: WorldState) => boolean;
  /**
   * Evidence that the state sits beyond this sweep's budget rather than
   * being unreachable. The witness is still counted and printed; only the
   * reachability assertion is skipped. A state the sweep should reach and
   * does not is a miss and stays red.
   *
   * Point the goal-directed search at the same `hit`. Predicates live in
   * `BEYOND_SWEEP_TARGETS`.
   */
  readonly beyondSweep?: string;
}

const WITNESSES: readonly Witness[] = [
  {
    name: "w_message_in_flight",
    detail: "the client core emitted a `send` effect (needs a real client core)",
    hit: (w) => w.network.length > 0,
  },
  {
    name: "w_relay_writer_registered",
    detail: "a handshake/fence acquisition created a WriterState",
    hit: (w) => Object.keys(w.relay.writers).length > 0,
  },
  {
    name: "w_receipt_stored",
    detail: "a push was evaluated and stored an attempt receipt",
    hit: (w) => Object.keys(w.relay.receipts).length > 0,
  },
  {
    name: "w_retryable_receipt",
    detail: "a merge_required / clock_skew / stamp_too_low outcome was stored",
    hit: (w) => Object.values(w.relay.receipts).some((r) => !r.terminal),
  },
  /**
   * The two ends of the retry ladder. Exactly one is reachable under a
   * given configuration, decided by `clientRetryLimit` vs §3.11's
   * `maxRetryableReceiptsPerSlot`:
   *
   *   limit < R   §3.20 declines first; `abortSlot` aborts
   *               `client_retry_limit_exhausted`. `w_quarantine_retry_exhausted`
   *               is the reachable end; `protocol_retry_cap_exceeded` is
   *               unreachable through a conforming client (§3.10).
   *   limit >= R  the client spends its last retry into the ceiling and the
   *               relay terminalizes first. The client's abort is then
   *               unreachable: `abortSlot` needs the slot still retryable.
   *
   * Both are recorded so the sweep states which regime the fixture is in.
   * Under the committed config (limit 2, R 3) the first is the live one.
   *
   * Both sit beyond this sweep's budget (writer, fence, and epoch must
   * survive the whole retry chain). Predicates are imported from
   * `BEYOND_SWEEP_TARGETS` so the unreached report and the search target
   * cannot drift apart.
   */
  {
    name: "w_quarantine_retry_exhausted",
    detail: "§3.20's budget ran out and the intent was quarantined retry_exhausted: the client-side end of the ladder",
    beyondSweep:
      "reached by world.search.ts's goal-directed search, which spends orders of magnitude more steps on it than this whole sweep's budget. The first such trace is committed as RETRY_EXHAUSTED_TRACE and replayed below.",
    hit: BEYOND_SWEEP_TARGETS.w_quarantine_retry_exhausted.hit,
  },
  {
    name: "w_relay_retry_cap",
    detail: "§3.11's structural ceiling terminalized an attempt (protocol_retry_cap_exceeded): the relay-side end",
    beyondSweep:
      "unreachable through a conforming client whenever clientRetryLimit < maxRetryableReceiptsPerSlot, which is the committed configuration: §3.10 says so, and world.search.ts pointed at this name agrees: it drives slots all the way to the relay's ceiling and still stores no cap receipt. Reaching the count is not the same as spending an attempt into it.",
    hit: BEYOND_SWEEP_TARGETS.w_relay_retry_cap.hit,
  },
  {
    name: "w_relay_row_exists",
    detail: "a create committed and the relay holds authoritative row state",
    hit: (w) => Object.keys(scopeOf(w.relay)?.rows ?? {}).length > 0,
  },
  {
    name: "w_row_tombstoned",
    detail: "a delete committed and produced a tombstone generation",
    hit: (w) => Object.values(scopeOf(w.relay)?.rows ?? {}).some((r) => r.liveness.state === "deleted"),
  },
  {
    name: "w_client_shadow_nonempty",
    detail: "a pull or snapshot installed authoritative state on a client",
    hit: (w) => Object.values(w.clients).some((c) => Object.keys(c.durable.shadow.fields).length > 0),
  },
  {
    name: "w_timer_scheduled",
    detail: "the client core scheduled a retry/backoff timer",
    hit: (w) => w.timers.length > 0,
  },
  {
    name: "w_local_intent",
    detail:
      "§7.13 the CLIENT CORE authored unresolved user intent from a `local_mutation` event: no longer a fixture, so §8.22/§8.25 are non-vacuous for the real path",
    hit: (w) => Object.values(w.clients).some((c) => Object.keys(c.durable.pendingTransactions).length > 0),
  },
  {
    // §4.9 / §4.7 / §6.4. A slot that has been repaired: a retryable
    // outcome produced another attempt for the same slot. Until this is
    // reached, `retryMerge`, `retryRestamp`, `repairClockSkew`, and
    // §8.25's clauses rest only on the scripted scenarios.
    name: "w_repaired_attempt",
    detail: "a retryable receipt was reconciled by authoring another attempt for the same slot (§4.9, §4.7, §6.4)",
    hit: (w) =>
      Object.values(w.clients).some((c) =>
        Object.values(c.durable.pendingTransactions).some((t) => t.attempts.length > 1),
      ),
  },
  {
    // §3.17 / §2.7: retiring the old writer inboxes its recoverable set.
    // Clone/rollback inbox of never-authored holds has `originalWriterId`
    // null; this witness is the closed-out incarnation of a prior writer.
    name: "w_writer_rotated",
    detail: "§3.17 retired a writer and inboxed its old incarnation",
    hit: (w) =>
      Object.values(w.clients).some((c) =>
        Object.values(c.durable.quarantine).some(
          (q) =>
            q.reason === "inbox" &&
            q.originalWriterId !== null &&
            String(q.originalWriterId) !== String(c.durable.writerId),
        ),
      ),
  },
  {
    // §2.12 accepted-but-unauthored intent: a local mutation arrived while
    // authoring was paused (§3.17 migration window, or §6.3 blocked clock)
    // and was accepted with no semantic attempt rather than refused.
    name: "w_held_intent",
    detail: "a local mutation was accepted and held unauthored while authoring was paused (§2.12, §6.2, §3.17, §6.3)",
    hit: (w) => Object.values(w.clients).some((c) => Object.keys(c.durable.heldIntents).length > 0),
  },
  {
    // §2.12's bound actually reached. Until this is hit, `inv_held_intent_bounded`
    // holds because nothing ever accumulates, not because the bound works.
    name: "w_held_intent_at_limit",
    detail: "a paused client's held queue reached the declared bound and began refusing writes (§2.12)",
    hit: (w) => Object.values(w.clients).some((c) => heldIntentPressure(c.durable, demoAuthoringConfig).atLimit),
  },
  {
    // §3.13's fenced scan actually running, which is the precondition for
    // classification and therefore for the migration above.
    name: "w_status_scan",
    detail: "§3.13's fenced status scan was in progress (transmission paused, authoring not)",
    hit: (w) => Object.values(w.clients).some((c) => c.ephemeral.statusScan !== null),
  },
  {
    // §2.12 row overlay showing a liveness the shadow does not (a locally
    // authored create, delete, or restore that has not settled). Until this
    // is reached the row side of `inv_overlay_matches_shadow_per_key` is vacuous.
    name: "w_overlay_row_local",
    detail:
      "the application saw a row liveness the relay shadow did not hold (§2.12 domain columns, §7.11 visible liveness)",
    hit: (w) =>
      Object.values(w.clients).some((c) =>
        Object.entries(c.durable.overlay.rows).some(([key, entry]) => {
          const held = c.durable.shadow.rows[key];
          return held === undefined || held.liveness.state !== entry.liveness;
        }),
      ),
  },
  // -----------------------------------------------------------------------
  // Genesis (§2.1, §7.5). The world seeds `c3` from `client/bootstrap.ts`:
  // no confirmed epoch, no negotiated schema generation. These six
  // witnesses show the state is reached; the last three show it is left
  // again by the ordinary machinery.
  // -----------------------------------------------------------------------
  {
    name: "w_genesis_epoch_unconfirmed",
    detail:
      "a client exists that has never had an epoch confirmed by a fenced handshake (§2.1, §3.5): unreachable before the world seeded a genesis client",
    hit: (w) => Object.values(w.clients).some((c) => c.durable.writerEpoch === null),
  },
  {
    name: "w_genesis_schema_generation_unnegotiated",
    detail: "a client exists that has never been granted a schema generation (§7.5)",
    hit: (w) => Object.values(w.clients).some((c) => c.durable.schemaGeneration === null),
  },
  {
    /**
     * §7.5's defect state, and why the fix is a separate disjunct rather
     * than folded into the epoch's: the epoch is grounded and the
     * generation is not, so a client that checked only the epoch would
     * author. Reached because `upgrade_client_schema` advances the scope
     * and leaves the other devices refused.
     */
    name: "w_schema_refused_while_epoch_grounded",
    detail:
      "a client holds a confirmed epoch but has never been granted a schema generation (§7.5's two outcomes resolving apart)",
    hit: (w) =>
      Object.values(w.clients).some((c) => c.durable.writerEpoch !== null && c.durable.schemaGeneration === null),
  },
  {
    name: "w_schema_refusal_reported",
    detail:
      "a client retained WHICH §7.5 refusal it is held behind, so the application can prompt an upgrade rather than queue writes silently (§2.12)",
    hit: (w) => Object.values(w.clients).some((c) => c.durable.schemaRefusal !== null),
  },
  {
    /**
     * §2.12's fifth pause, and the one the genesis witnesses above cannot
     * reach: the client was granted a generation and the relay then refused
     * its build. §7.7 forbids unlearning the generation, so `schemaGeneration`
     * stays set and only the refusal holds authoring.
     */
    name: "w_schema_refused_after_generation_granted",
    detail:
      "a client holds a generation an earlier handshake granted AND a §7.5 refusal of its current build, which is the rollout/rollback state, not genesis",
    hit: (w) =>
      Object.values(w.clients).some((c) => c.durable.schemaGeneration !== null && c.durable.schemaRefusal !== null),
  },
  {
    name: "w_schema_hold_released",
    detail:
      "a client held on the schema half was later granted a generation and drained its held intent: the hold is escapable, not a dead end",
    hit: (w) =>
      Object.values(w.clients).some(
        (c) =>
          c.durable.schemaGeneration !== null &&
          c.durable.schemaRefusal === null &&
          Object.keys(c.durable.heldIntents).length === 0 &&
          Object.keys(c.durable.pendingTransactions).length > 0,
      ),
  },
  {
    name: "w_genesis_intent_held",
    detail:
      "§2.12 held a local mutation on a client that had never had an epoch confirmed: the fourth held-intent condition, actually exercised",
    hit: (w) =>
      Object.values(w.clients).some(
        (c) => c.durable.writerEpoch === null && Object.keys(c.durable.heldIntents).length > 0,
      ),
  },
  {
    /**
     * §2.12 visibility as a reached state: a client that has never had
     * an epoch confirmed is showing a row that exists only because held
     * intent created it. If this state is unreachable,
     * `inv_held_intent_is_visible` is vacuous and this test fails by design.
     */
    name: "w_genesis_created_row_visible",
    detail:
      "a client that has never had an epoch confirmed showed the application a LIVE row its held intent created (§2.12 row identity at hold time, §1.4)",
    hit: (w) =>
      Object.values(w.clients).some(
        (c) =>
          c.durable.writerEpoch === null &&
          Object.values(c.durable.heldIntents).some((held) =>
            held.reservedRows.some((reserved) =>
              Object.values(c.durable.overlay.rows).some(
                (entry) => String(entry.rowUid) === String(reserved.rowUid) && entry.liveness === "live",
              ),
            ),
          ),
      ),
  },
  {
    name: "w_genesis_epoch_grounded",
    detail:
      "a client seeded at genesis was grounded by a real handshake the model delivered (§7.5): the generator reaches the transition, not just the state",
    hit: (w) =>
      GENESIS_CLIENT_IDS.some((id) => {
        const c = w.clients[String(id)];
        return c !== undefined && c.durable.writerEpoch !== null;
      }),
  },
  {
    name: "w_genesis_schema_generation_negotiated",
    detail: "a client seeded at genesis adopted the relay's schema generation (§7.5 `schemaOk`)",
    hit: (w) =>
      GENESIS_CLIENT_IDS.some((id) => {
        const c = w.clients[String(id)];
        return c !== undefined && c.durable.schemaGeneration !== null;
      }),
  },
  {
    name: "w_genesis_held_intent_drained",
    detail:
      "a genesis client's held queue was authored once the handshake grounded it (§2.12): the intent is not merely accepted, it becomes a real transaction",
    hit: (w) =>
      GENESIS_CLIENT_IDS.some((id) => {
        const c = w.clients[String(id)];
        return (
          c !== undefined && c.durable.writerEpoch !== null && Object.keys(c.durable.pendingTransactions).length > 0
        );
      }),
  },
  {
    /**
     * §3.11's rotation state on the relay, which is what §8.36's retention
     * bound needs to drain for a writer the client has moved off.
     *
     * This witnesses the state, and not which carrier produced it. A writer
     * acknowledged while still active and retired afterwards reaches it too,
     * so stubbing `retiredWriterAck` leaves this green. The `retiredWriter`
     * carrier is discriminated by `slot-receipt-bounding.test.ts` and
     * `slot-receipt-ack.test.ts`, not here.
     */
    name: "w_retired_writer_acknowledged",
    detail: "the relay holds a retired writer whose acknowledgement watermark has moved off zero (§3.11 rotation)",
    hit: (w) =>
      Object.values(w.relay.writers).some(
        (writer) => writer.status === "retired" && Number(writer.acknowledgedReceiptSeq) > 0,
      ),
  },
  {
    /**
     * §2.13's unresolved-`set` arm, which is the one §2.13 labels §4.10: a
     * second queued edit whose declared ancestor is another record's op.
     * Everything §4.10 says about a rebased predecessor rests on this being
     * reachable, and so does the `baseValue` clause of
     * `inv_pending_refs_consistent`.
     */
    name: "w_inter_record_pending_base",
    detail:
      "a client held an exact-base op whose §2.13 ancestor is an op of a DIFFERENT unresolved record (§4.10's queued-edit chain)",
    hit: (w) =>
      Object.values(w.clients).some((c) =>
        Object.entries(c.durable.pendingTransactions).some(([key, txn]) =>
          txn.opMetadata.some(
            (meta) =>
              meta.baseSource !== null &&
              meta.baseSource.kind === "pending" &&
              String(meta.baseSource.localTxnRecordId) !== key,
          ),
        ),
      ),
  },
  {
    name: "w_batch_multi_create",
    detail:
      'a local mutation authored two or more `create` ops in one transaction: the only way {kind:"created", opIndex:n} for n>0 becomes reachable at all (§2.13)',
    hit: (w) =>
      Object.values(w.clients).some((c) =>
        Object.values(c.durable.pendingTransactions).some((txn) => {
          const body = txn.attempts.at(-1)?.semanticBody;
          return (
            body !== undefined && body.kind === "mutation" && body.ops.filter((op) => op.kind === "create").length >= 2
          );
        }),
      ),
  },
  {
    name: "w_batch_set_targets_late_create",
    detail:
      "a `set`/`delete`/`restore` op named a row this SAME transaction created at a non-zero op index (§2.13's CREATED target resolved away from opIndex 0)",
    hit: (w) =>
      Object.values(w.clients).some((c) =>
        Object.values(c.durable.pendingTransactions).some((txn) => {
          const body = txn.attempts.at(-1)?.semanticBody;
          if (body === undefined || body.kind !== "mutation") return false;
          const createIndexByRow = new Map<string, number>();
          body.ops.forEach((op, i) => {
            if (op.kind === "create") createIndexByRow.set(`${String(op.table)}\0${String(op.rowUid)}`, i);
          });
          return body.ops.some((op) => {
            if (op.kind === "create") return false;
            const idx = createIndexByRow.get(`${String(op.table)}\0${String(op.rowUid)}`);
            return idx !== undefined && idx > 0;
          });
        }),
      ),
  },
  {
    /**
     * `retargetInterRecordPending`'s precondition made observable: a still
     * unresolved transaction PENDING-names a DIFFERENT record's op, and that
     * origin record has already been rebased at least once (another attempt
     * exists). Whether the referenced op's HLC actually moved is not visible
     * from state alone; this is the closest a witness gets without re-running
     * `retryMerge`/`retryRestamp` by hand.
     */
    name: "w_pending_ref_survives_rebase",
    detail:
      "an unresolved transaction still PENDING-names a different record's op after that record was rebased at least once (§4.10's queued-edit-meets-rebase case)",
    hit: (w) =>
      Object.values(w.clients).some((c) => {
        const pending = c.durable.pendingTransactions;
        return Object.entries(pending).some(([key, txn]) =>
          txn.opMetadata.some((meta) => {
            if (meta.baseSource === null || meta.baseSource.kind !== "pending") return false;
            if (String(meta.baseSource.localTxnRecordId) === key) return false;
            const origin = pending[String(meta.baseSource.localTxnRecordId)];
            return origin !== undefined && origin.attempts.length > 1;
          }),
        );
      }),
  },
  {
    name: "w_snapshot_requested",
    detail:
      "a snapshot carrier was outstanding: §5.13's carrier is exercised at all (admission, which is what §8.17 needs, is recorded in the history fold rather than in any single state)",
    hit: (w) => Object.values(w.clients).some((c) => carrierOf(c.ephemeral, "snapshot") !== null),
  },
];

/**
 * Raised from 250 when the world gained its third (genesis) client, and
 * again from 400 when `world.arbitraries.ts` gained `skew_client_clock` and
 * `regress_relay_clock`: two more choices `enabledCommands` offers on every
 * step dilute every other choice's share, and the thinnest witness
 * (`w_retired_writer_acknowledged`, a two-part writer-rotation-then-ack
 * sequence) dropped to 0/400. At 600 it measures at its previous confidence.
 * This raises the search budget; it does not change what is checked.
 */
const WITNESS_SEEDS = 600;

/**
 * Witness traces are longer than property traces. A property test asks
 * whether a short trace can break an invariant (short traces shrink). A
 * witness asks whether a state is reachable at all; the deepest sit
 * behind a whole protocol round (handshake, commit, pull, then a second
 * transaction). At `maxLength: 40` the sweep reported `w_retryable_receipt`
 * and `w_row_tombstoned` as unreachable; that is the same false negative
 * `size: "max"` fixed for shallower ones.
 */
const WITNESS_TRACE_LENGTH = 150;

/**
 * Computed on first use. Collecting the counts at import time would
 * evaluate every invariant and theorem at every step while vitest is
 * still collecting tests, which makes the file look hung.
 */
interface WitnessCount {
  /** Reached states. Repetition inside one trace is one situation, seen often. */
  readonly states: number;
  /** Distinct traces that reached it. This is the confidence number. */
  readonly traces: number;
}

let witnessHits: ReadonlyMap<string, WitnessCount> | null = null;

function countWitnessHits(): ReadonlyMap<string, WitnessCount> {
  if (witnessHits !== null) return witnessHits;
  const hits = new Map<string, WitnessCount>();
  for (let seed = 0; seed < WITNESS_SEEDS; seed += 1) {
    const draws = fc.sample(drawsArbitrary(WITNESS_TRACE_LENGTH), {
      numRuns: 1,
      seed,
    })[0];
    const result = runDraws(model, invariants, freshWorld(), draws, {
      stopOnFailure: false,
    });
    // Witnesses are evaluated over every reached state. A situation that
    // is entered and left again still counts as reached. Checking only
    // the last state would miss it.
    const seenThisTrace = new Set<string>();
    for (const step of result.steps) {
      for (const witness of WITNESSES) {
        if (!witness.hit(step.world)) continue;
        const prior = hits.get(witness.name) ?? { states: 0, traces: 0 };
        hits.set(witness.name, {
          states: prior.states + 1,
          traces: prior.traces + (seenThisTrace.has(witness.name) ? 0 : 1),
        });
        seenThisTrace.add(witness.name);
      }
    }
  }
  witnessHits = hits;
  return hits;
}

const witnessCount = (name: string): WitnessCount => countWitnessHits().get(name) ?? { states: 0, traces: 0 };

/**
 * Coverage is reported. A bare pass/fail hides "reached in 3 states of 1
 * trace" vs "reached in 600 states across 80"; both are green, and only
 * one has exercised the invariants. The trace count is what confidence
 * comes from. The count is printed. A threshold is another number to
 * tune down to pass.
 */
describe("coverage witnesses", () => {
  test("witness coverage report", () => {
    const width = WITNESSES.reduce((n, w) => Math.max(n, w.name.length), 0);
    const lines = WITNESSES.map((w) => {
      const c = witnessCount(w.name);
      const flag = c.traces > 0 ? (c.traces < 5 ? "thin" : "ok  ") : w.beyondSweep === undefined ? "MISS" : "over";
      const note = c.traces === 0 && w.beyondSweep !== undefined ? `\n       ${w.beyondSweep}` : "";
      return `  ${flag} ${w.name.padEnd(width)}  traces=${String(c.traces).padStart(4)}/${WITNESS_SEEDS}  states=${String(c.states).padStart(6)}${note}`;
    });
    console.log(
      `\nwitness coverage over ${WITNESS_SEEDS} traces (maxLength ${WITNESS_TRACE_LENGTH}):\n${lines.join("\n")}\n`,
    );
  });

  for (const witness of WITNESSES.filter((w) => w.beyondSweep === undefined)) {
    test(`${witness.name} is reachable: ${witness.detail}`, () => {
      const c = witnessCount(witness.name);
      assert.ok(
        c.states > 0,
        `never reached in ${WITNESS_SEEDS} generated traces. Every invariant that talks about this state is currently VACUOUS.`,
      );
    });
  }
});

// ===========================================================================
// §3.20 retry-budget regression trace
// ===========================================================================

/**
 * Same target as `w_quarantine_retry_exhausted`: a §3.19 abort because
 * `CLIENT_RETRY_LIMIT` ran out, then §5.5 quarantine. Not the relay ceiling.
 *
 * `clientRetryLimit` (2) is strictly below R (3); raising it to the ceiling
 * would swap which end of the ladder this test sees.
 */
describe("§3.20 retry budget", () => {
  test("RETRY_EXHAUSTED_TRACE reaches retry_exhausted via a client abort, not the relay ceiling", () => {
    const result = runDraws(model, invariants, freshWorld(), RETRY_EXHAUSTED_TRACE, { stopOnFailure: false });
    assert.equal(result.firstFailureAt, -1, `the committed trace must stay legal at every step:\n${formatRun(result)}`);
    assert.ok(
      BEYOND_SWEEP_TARGETS.w_quarantine_retry_exhausted.hit(result.world),
      "the committed trace no longer reaches retry_exhausted quarantine; re-derive it with `pnpm run search`",
    );
    assert.ok(
      Object.values(result.world.relay.receipts).some(
        (r) => r.outcome.kind === "aborted" && r.outcome.reason === ABORT_REASON_RETRY_EXHAUSTED,
      ),
      "no §3.19 abort receipt: the quarantine did not come from the client declining its own retry",
    );
    assert.ok(
      !BEYOND_SWEEP_TARGETS.w_relay_retry_cap.hit(result.world),
      "protocol_retry_cap_exceeded appeared under a client whose retry limit is strictly below the relay ceiling",
    );
  });
});

// ===========================================================================
// §2.8 / §2.11 emission floor across a §3.17 same-epoch writer retirement
// ===========================================================================

describe("§3.17 writer retirement emission floor", () => {
  test("EMISSION_FLOOR_AFTER_RETIREMENT_TRACE stays legal through the retirement", () => {
    const result = runDraws(model, invariants, freshWorld(), EMISSION_FLOOR_AFTER_RETIREMENT_TRACE, {
      stopOnFailure: false,
    });
    assert.equal(result.firstFailureAt, -1, `the committed trace must stay legal at every step:\n${formatRun(result)}`);
  });
});

// ===========================================================================
// §1.4 duplication after a §3.17 migration
// ===========================================================================

/**
 * `hist_only_current_writer_transmits` scopes to client emissions.
 * `duplicate` is the one world command that adds a `client_to_relay`
 * message no client core emitted: push, restart, §3.13 scan, retire,
 * migrate, then the network replays the old packet.
 *
 * The trace proves the theorem does not fire on a legal §1.4
 * duplication; the negatives prove it still fires on every client
 * transmission under a stale writer.
 */
describe("§1.4 duplicate after §3.17 migration", () => {
  /** The world before, the world after, and the command of the duplicating step. */
  function duplicationStep() {
    const result = runDraws(model, invariants, freshWorld(), DUPLICATE_AFTER_MIGRATION_TRACE, { stopOnFailure: false });
    assert.equal(result.firstFailureAt, -1, `the committed trace must stay legal at every step:\n${formatRun(result)}`);

    // The shape, asserted rather than assumed. A trace that still ran
    // clean but no longer duplicated a retired writer's push would be a
    // green test guarding nothing.
    const index = result.steps.findIndex((step) => {
      const cmd = step.command;
      if (cmd.kind !== "duplicate") return false;
      const copy = step.world.network.find((m) => String(m.id) === String(cmd.duplicateId));
      if (copy === undefined || copy.direction !== "client_to_relay") return false;
      const envelope = copy.envelope;
      if (envelope.kind !== "session_envelope") return false;
      if (envelope.body.kind !== "push") return false;
      const clientKey = String(copy.clientId);
      const client = step.world.clients[clientKey];
      if (client === undefined) return false;
      const stale = String(envelope.body.writerId);
      if (stale === String(client.durable.writerId)) return false;
      // The writer is retired at the relay: §3.17's migration, not a
      // client that has never registered.
      return Object.values(step.world.relay.writers).some(
        (w) => String(w.writerId) === stale && w.status === "retired",
      );
    });
    assert.ok(
      index !== -1,
      "the committed trace no longer duplicates a push whose writer the emitting client has retired; re-derive it with `pnpm run search`",
    );

    const prev = index === 0 ? freshWorld() : result.steps[index - 1].world;
    return { prev, next: result.steps[index].world, command: result.steps[index].command };
  }

  /** Only this theorem's verdict, so an unrelated fold failure cannot pass for it. */
  function transmitFailures(
    prev: WorldState,
    command: WorldCommand<DemoMutation>,
    next: WorldState,
  ): readonly string[] {
    return stepHistory(initialHistory(prev), prev, command, next)
      .failures.filter((f) => f.name.startsWith("hist_only_current_writer_transmits"))
      .map((f) => f.detail);
  }

  /** The one `client_to_relay` push in flight before the duplicating step. */
  function stalePushInFlight(world: WorldState, command: WorldCommand<DemoMutation>) {
    if (command.kind !== "duplicate") throw new Error("fixture: not a duplication");
    const original = world.network.find((m) => String(m.id) === String(command.messageId));
    if (original === undefined) throw new Error("fixture: the original is not in flight");
    if (original.direction !== "client_to_relay") {
      throw new Error("fixture: the duplicated message is not a client request");
    }
    const envelope = original.envelope;
    if (envelope.kind !== "session_envelope" || envelope.body.kind !== "push") {
      throw new Error("fixture: the duplicated message is not a push");
    }
    return { clientId: original.clientId, envelope, body: envelope.body };
  }

  test("the network duplicating a retired writer's push is not a client transmission", () => {
    const { prev, next, command } = duplicationStep();
    assert.deepEqual(
      transmitFailures(prev, command, next),
      [],
      "a §1.4 duplication of a request the client legitimately sent earlier was attributed to the client",
    );
  });

  test("the relay refuses the replayed push writer_retired and commits nothing", () => {
    const { next, command } = duplicationStep();
    if (command.kind !== "duplicate") throw new Error("fixture: not a duplication");

    // What §3.17 actually promises about the old copy: not that it stops
    // existing, but that it can no longer do anything.
    const delivery = model.step(next, {
      kind: "deliver",
      messageId: command.duplicateId,
    });
    const after = delivery.state;

    assert.deepEqual(after.relay.writers, next.relay.writers, "the replayed push moved relay writer state");
    assert.deepEqual(
      Object.keys(after.relay.receipts).sort(),
      Object.keys(next.relay.receipts).sort(),
      "the replayed push created a receipt: §3.10 says a non-outcome refusal creates none",
    );

    const refusal = after.network.find(
      (m) => m.direction === "relay_to_client" && !next.network.some((n) => String(n.id) === String(m.id)),
    );
    assert.ok(refusal !== undefined, "the relay answered nothing at all");
    const envelope = refusal.envelope;
    assert.equal(envelope.kind, "session_envelope");
    if (envelope.kind !== "session_envelope") return;
    assert.equal(envelope.body.kind, "push_protocol_error");
    if (envelope.body.kind !== "push_protocol_error") return;
    assert.equal(envelope.body.disposition, "writer_retired");

    // And the §3.7/§3.4 theorems agree, through the ordinary fold.
    const observed = stepHistory(
      initialHistory(next),
      next,
      {
        kind: "deliver",
        messageId: command.duplicateId,
      },
      after,
    );
    assert.deepEqual(observed.failures, []);
    assert.deepEqual(model.checkInvariants(after, invariants), []);
  });

  // -----------------------------------------------------------------------
  // What the scoping still forbids. Each presents the same arriving
  // message as the exempt case above and must still be caught.
  // -----------------------------------------------------------------------

  test("still fires when the client emits a stale writer's push", () => {
    const { prev, next, command } = duplicationStep();
    if (command.kind !== "duplicate") throw new Error("fixture: not a duplication");
    const { clientId } = stalePushInFlight(prev, command);

    // Arrival and `next` have the same bytes; only the command differs,
    // and only `duplicate` means "the network did this". A scoping written
    // as "exempt anything identical to something already in flight" would
    // miss a client re-sending after retiring `w`.
    const emitted: WorldCommand<DemoMutation> = {
      kind: "fire_timer",
      clientId,
      timerId: `sync:${String(clientId)}` as never,
    };
    const details = transmitFailures(prev, emitted, next);
    assert.equal(details.length, 1, "the client's own stale transmission was not caught");
    assert.match(details[0], /transmitted a push for writer/);
  });

  test("still fires when duplicate is used but the message is not its copy", () => {
    const { prev, next, command } = duplicationStep();
    if (command.kind !== "duplicate") throw new Error("fixture: not a duplication");
    // A `duplicate` of some other in-flight message does not license a
    // stale push appearing beside it, so the exemption cannot be by command kind.
    const other = prev.network.find((m) => String(m.id) !== String(command.messageId));
    assert.ok(other !== undefined, "fixture: need a second in-flight message");
    const details = transmitFailures(
      prev,
      { kind: "duplicate", messageId: other.id, duplicateId: command.duplicateId },
      next,
    );
    assert.equal(details.length, 1, "an unrelated duplication exempted a stale push");
  });

  test("still fires when the copy has a writer the original did not", () => {
    const { prev, command } = duplicationStep();
    if (command.kind !== "duplicate") throw new Error("fixture: not a duplication");
    const { clientId, envelope, body } = stalePushInFlight(prev, command);

    // The exempt writer id is read off the original. A `duplicate` that
    // fabricated a different envelope would be modelling something the
    // network cannot do, and must not inherit the exemption.
    const forged = {
      id: command.duplicateId,
      direction: "client_to_relay" as const,
      clientId,
      envelope: {
        ...envelope,
        body: { ...body, writerId: "w-forged" as WriterId },
      },
    };
    const details = transmitFailures(prev, command, { ...prev, network: [...prev.network, forged] });
    assert.equal(details.length, 1, "a fabricated duplicate inherited the exemption");
    assert.match(details[0], /w-forged/);
  });
});

/**
 * Replay contract the search rests on. `world.search.ts` runs its own loop
 * rather than `runDraws`; a draw list it returns must fold to the same
 * commands here because `worldCommandGenerator.next` is a pure function
 * of `(world, draw)`. If guidance leaked into the generator, the search
 * would still report hits that were no longer reproducible.
 *
 * The search is not otherwise part of this suite: the committed artefact
 * is the trace above. This runs a shallow target that lands quickly.
 */
describe("world.search replay contract", () => {
  const shallow = {
    name: "probe_receipt_stored",
    detail: "the relay evaluated a push and stored an attempt receipt",
    hit: (w: WorldState) => Object.keys(w.relay.receipts).length > 0,
  };

  test("a draw list the search returns replays identically through runDraws", () => {
    const options = { seed: 12345, maxMs: 30_000, maxSteps: 100_000 };
    const found = searchToward(shallow, options);
    assert.equal(
      found.kind,
      "reached",
      `the shallow probe should be reached almost immediately: ${JSON.stringify(found)}`,
    );
    if (found.kind !== "reached") return;

    const replayed = runDraws(model, invariants, freshWorld(), found.draws, {
      stopOnFailure: false,
    });
    assert.equal(
      replayed.firstFailureAt,
      -1,
      `the search reported a clean path that runDraws then failed:\n${formatRun(replayed)}`,
    );
    assert.ok(
      replayed.steps.some((step) => shallow.hit(step.world)),
      "runDraws did not reach the state the search said this draw list reaches: the fold is no longer a pure function of (world, draw)",
    );
    assert.ok(traceReaches(shallow, found.draws));

    // Same seed, same options, same path. Only the path and the step
    // count are compared: `stats.elapsedMs` is wall clock and must differ.
    const again = searchToward(shallow, options);
    assert.equal(again.kind, "reached");
    if (again.kind !== "reached") return;
    assert.deepEqual(again.draws, found.draws);
    assert.equal(again.stats.steps, found.stats.steps);
  });
});

/**
 * Replay contract for the untargeted fuzzer. Same purity constraint as
 * the witness search: a draw list `fuzz` returns must fold through
 * `runDraws`. The interesting outcome is a violation; these tests plant
 * one so the suite does not depend on the committed model being wrong.
 */
describe("world.fuzz replay contract", () => {
  test("the CLI parses retry and broad campaigns", () => {
    assert.deepEqual(parseFuzzArgs(["1800", "7", "--campaign", "broad"]), {
      seconds: 1800,
      seed: 7,
      campaign: "broad",
    });
    assert.deepEqual(parseFuzzArgs(["--campaign=retry", "30"]), {
      seconds: 30,
      seed: 1,
      campaign: "retry",
    });
    assert.equal(parseFuzzArgs(["--campaign", "unknown"]), null);
  });

  test("retry and broad campaigns are labelled and reproducible", () => {
    const defaultCampaign = fuzz({ seed: 17, maxSteps: 800 });
    const retry = fuzz({ seed: 17, maxSteps: 800, campaign: "retry" });
    const broad = fuzz({ seed: 17, maxSteps: 800, campaign: "broad" });
    const broadAgain = fuzz({ seed: 17, maxSteps: 800, campaign: "broad" });
    assert.equal(defaultCampaign.stats.campaign, "retry");
    assert.equal(retry.stats.campaign, "retry");
    assert.equal(broad.stats.campaign, "broad");
    assert.equal(broad.stats.steps, broadAgain.stats.steps);
  });

  test("fuzzCell extends searchCell with session/carrier cardinalities", () => {
    const world = freshWorld();
    assert.ok(
      fuzzCell(world).startsWith(`${searchCell(world)},`),
      "fuzzCell must be searchCell plus extra features, not a parallel encoding",
    );
    assert.notEqual(fuzzCell(world), searchCell(world));
  });

  test("same seed and options produce the same kind, draws, and step count", () => {
    const options = { seed: 99, maxMs: 30_000, maxSteps: 800 };
    const a = fuzz(options);
    const b = fuzz(options);
    assert.equal(a.kind, b.kind);
    assert.equal(a.stats.steps, b.stats.steps);
    if (a.kind === "violation" && b.kind === "violation") {
      assert.deepEqual(a.draws, b.draws);
    }
  });

  test("a planted invariant's counterexample replays through runDraws", () => {
    const planted: WorldInvariant = {
      name: "plant_message_in_flight",
      check(world) {
        return world.network.length > 0 ? { name: "plant_message_in_flight", detail: "planted" } : null;
      },
    };
    const found = fuzz({
      seed: 1,
      maxMs: 30_000,
      maxSteps: 10_000,
      invariants: [...invariants, planted],
    });
    assert.equal(found.kind, "violation", `explore should hit an in-flight message quickly: ${JSON.stringify(found)}`);
    if (found.kind !== "violation") return;

    const replayed = runDraws(model, [...invariants, planted], freshWorld(), found.draws);
    assert.notEqual(replayed.firstFailureAt, -1);
    assert.ok(
      replayed.steps[replayed.firstFailureAt]?.invariantFailures.some((f) => f.name === "plant_message_in_flight"),
      `runDraws did not reproduce the planted failure:\n${formatRun(replayed)}`,
    );

    const shrunk = shrinkViolation(found.draws, [...invariants, planted]);
    assert.ok(shrunk.length > 0);
    assert.ok(shrunk.length <= found.draws.length);
    const shrunkRun = runDraws(model, [...invariants, planted], freshWorld(), shrunk);
    assert.notEqual(shrunkRun.firstFailureAt, -1);
  });

  test("cell cap bounds the archive; extras evict overcrowded cells", () => {
    const found = fuzz({ seed: 3, maxMs: 30_000, maxSteps: 4_000, cellCap: 32 });
    assert.ok(found.stats.cells <= 32);
    assert.equal(found.stats.corpus, found.stats.cells);
    if (found.stats.steps > 500) {
      assert.equal(found.stats.cells, 32);
      assert.ok(found.stats.evictions > 0, `expected evictions after 32 cells, got ${found.stats.evictions}`);
      assert.ok(
        found.diagnostics.expands.max > 0,
        "walked cells must remain in the archive; expands max 0 means eviction ate the seeds",
      );
    }
  });
});

// ===========================================================================
// §5.9 notification form
// ===========================================================================

/**
 * §5.9: materialize, commit, then emit one notification. Ordering is the
 * runtime's; the shape of what the core emits is testable, so the core is
 * wrapped and every transition's effects are counted.
 */
interface NotifyObservation {
  readonly notifications: number;
  readonly durableChanged: boolean;
}

function observedCore(sink: NotifyObservation[]): ClientProtocol {
  return {
    config: clientCore.config,
    hydrate: (durable) => clientCore.hydrate(durable),
    step(state: ClientState, event: ClientEvent) {
      const transition = clientCore.step(state, event);
      sink.push({
        notifications: transition.effects.filter((e) => e.kind === "notify_local_observers").length,
        durableChanged: transition.durableChanged,
      });
      return transition;
    },
  };
}

/** Runs one draw list against an instrumented core and returns what it emitted. */
function observeNotifications(draws: readonly Draw[]): {
  readonly sink: readonly NotifyObservation[];
  readonly text: string;
} {
  const sink: NotifyObservation[] = [];
  const core = observedCore(sink);
  const observedModel = createWorldModel<DemoMutation>({
    clientCore: core,
    relayCore,
    localMutationModel: demoLocalMutationModel,
  });
  const start = createInitialWorld((durable) => core.hydrate(durable));
  const result = runDraws(observedModel, invariants, start, draws, {
    stopOnFailure: false,
  });
  return { sink, text: formatRun(result) };
}

describe("§5.9 notification form", () => {
  /**
   * Notifications fire only on a commit. `durableChanged` is false when
   * there is nothing to notify about, so commit-then-notify has nothing
   * to order and an observer would re-query for no reason.
   */
  test("notify_local_observers is never emitted without a commit", () => {
    fc.assert(
      fc.property(drawsArbitrary(depth(60)), (draws) => {
        const { sink } = observeNotifications(draws);
        assert.ok(
          sink.every((o) => o.notifications === 0 || o.durableChanged),
          "a transition that committed nothing emitted a notification",
        );
        return true;
      }),
      { numRuns: runs(200) },
    );
  });

  /**
   * §5.9: at most one notification per commit. Concatenating an admitting
   * transition's effects with a post-authoring notification would emit two
   * for one commit and invalidate the query layer twice. The converse is
   * not asserted: a commit may emit none (handshake admission moving no
   * materialized column).
   */
  test("emits at most one notify_local_observers per transition", () => {
    const details = fc.check(
      fc.property(drawsArbitrary(depth(60)), (draws) => {
        const { sink } = observeNotifications(draws);
        return sink.every((o) => o.notifications <= 1);
      }),
      { numRuns: runs(200) },
    );
    if (!details.failed) return;
    const shrunk = details.counterexample?.[0] ?? [];
    const { sink, text } = observeNotifications(shrunk);
    const worst = Math.max(...sink.map((o) => o.notifications));
    throw new Error(
      `\n§5.9 requires one notification per commit; a transition emitted ${worst}.` +
        `\n${shrunk.length} command(s) after ${details.numShrinks} shrinks:\n\n${text}\n`,
    );
  });
});

/**
 * §2.12 held intent versus §6.10's tombstone floor.
 *
 * Ownership is a property of the intent, not of whether the target still
 * resolves in the shadow. A uid the relay purged was authoritative and the
 * client can still name it; that is different from a §3.17 reservation that
 * can never be committed, which owns nothing.
 */
describe("§2.12 an accepted local write survives its target being purged", () => {
  const PURGED_ROW = encodeRowUid("w-other" as WriterId, 1 as CreatorRowSeq);
  const address = { table: TABLE, rowUid: PURGED_ROW };
  const field = LWW_FIELDS[0];

  /** A client holding one unauthored `set` on a row the relay had told it about. */
  function heldAgainstShadow(): ClientDurableState {
    const base = initialDurableState(GROUNDED_CLIENT_IDS[0]);
    const withRow: ClientDurableState = {
      ...base,
      shadow: {
        ...base.shadow,
        rows: {
          ...base.shadow.rows,
          [rowKey(address)]: {
            scopeId: SCOPE_ID,
            ...address,
            liveness: {
              state: "live",
              hlc: { wallMs: 10, logicalCounter: 0, writerId: "w-other" as WriterId },
            },
            relaySeq: 1 as RelaySeq,
          },
        },
      },
    };
    const held = holdLocalMutation(
      withRow,
      {
        ops: [
          {
            kind: "set",
            target: { kind: "row", row: address },
            field,
            value: canonical("mine"),
            mode: "lww",
          },
        ],
      } as never,
      demoAuthoringConfig,
      true,
    );
    assert.ok(held !== null, "fixture failed to hold the write; the test would prove nothing");
    return held.durable;
  }

  /** The same state after §6.10 hard-purged the row out of the shadow. */
  function purged(durable: ClientDurableState): ClientDurableState {
    const rows = { ...durable.shadow.rows };
    delete rows[rowKey(address)];
    return { ...durable, shadow: { ...durable.shadow, rows } };
  }

  test("keeps owning its overlay key after the row is purged below the floor", () => {
    const before = heldAgainstShadow();
    const key = fieldKey({ ...address, field });
    assert.ok(
      openLocalKeys(before).fields.has(key),
      "fixture: the held write did not own its key even before the purge",
    );
    assert.ok(before.overlay.fields[key] !== undefined, "fixture: the write is not visible");

    // The purge changes the shadow. It must not change who owns the overlay.
    assert.ok(
      openLocalKeys(purged(before)).fields.has(key),
      "§2.12 a floor purge revoked ownership of an accepted local write, stranding the value the application is showing",
    );
  });

  test("the overlay invariant holds across the purge", () => {
    // Check the overlay invariant on this constructed state, not via a long trace.
    const world = createInitialWorld((durable) => clientCore.hydrate(durable));
    const clientKey = String(GROUNDED_CLIENT_IDS[0]);
    const after = purged(heldAgainstShadow());
    const withHeld: WorldState = {
      ...world,
      clients: {
        ...world.clients,
        [clientKey]: { ...world.clients[clientKey], durable: after },
      },
    };
    assert.strictEqual(INVARIANTS_FOR_TESTING.inv_overlay_matches_shadow_per_key.check(withHeld), null);
  });

  test("quarantines rather than deleting when it can never be authored", () => {
    // Authoring resumes and the target is gone, so no attempt can be built.
    // The write was accepted; it must not disappear with nothing recorded
    // and its keys left owned by nobody.
    const after = purged(heldAgainstShadow());
    const authored = authorHeldIntent(after, demoAuthoringConfig, 1_000);
    assert.ok(authored !== null, "the held intent was left queued forever");
    assert.strictEqual(
      Object.keys(authored.durable.heldIntents).length,
      0,
      "an intent that can never be authored stayed in the queue",
    );
    const entries = Object.values(authored.durable.quarantine);
    assert.strictEqual(entries.length, 1, "§2.12 the accepted write vanished without a quarantine record");
    assert.strictEqual(entries[0].reason, "missing_row");
    // §2.12's three identities: the retained intent survives, the protocol
    // incarnation is null because there never was one.
    assert.ok(entries[0].logicalIntentId !== null);
    assert.strictEqual(entries[0].txnId, null);
    assert.strictEqual(entries[0].originalWriterId, null);
    assert.strictEqual(entries[0].originalDeviceTxnSeq, null);
  });

  test("a §3.17 reservation that can never be committed still owns nothing", () => {
    // A create held while the writer was unstable reserved no uid, so
    // there is no row identity and nothing to own. Widening ownership to
    // cover the purge case must not resurrect this one.
    const base = initialDurableState(GROUNDED_CLIENT_IDS[0]);
    const held = holdLocalMutation(
      base,
      { ops: [{ kind: "create", table: TABLE, openingFields: [] }] } as never,
      demoAuthoringConfig,
      false, // §3.17: the replacement writer has not been minted
    );
    assert.ok(held !== null);
    const keys = openLocalKeys(held.durable);
    assert.strictEqual(keys.rows.size, 0, "a create with no usable reservation claimed a row identity");
    assert.strictEqual(keys.fields.size, 0);
  });
});
