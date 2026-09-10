/**
 * Content-addressed attempt hash (§2.4), assembled by `buildSchemaDescriptor`.
 * §3.8 and §3.10 treat equal hashes as the same attempt (a re-present is a
 * duplicate of that attempt). The world model uses its own fixture hash,
 * so e2e never hits this function.
 *
 * Equality and inequality are separate properties: a biconditional would
 * need structural equality on `SemanticAttemptBody`, which is the encoding
 * under test. The name alphabet includes `|` and `;` (`renderOp` joins on
 * those).
 */
import { describe, expect, it } from "vitest";
import fc from "fast-check";

import { buildSchemaDescriptor } from "./runtime.ts";
import { defineSchema, identityOf, S } from "./dsl.ts";
import { hasConflictMarkers } from "../client/diff3.ts";
import { canonical, decodeCanonical } from "../../../../tests/world/world.fixtures.ts";
import { WEFT_PROTOCOL_VERSION } from "../core/protocol/index.ts";
import type {
  AttemptNo,
  CanonicalBytes,
  CreatorRowSeq,
  DeviceTxnSeq,
  Digest,
  Epoch,
  ExactFieldBase,
  FieldName,
  FieldRecord,
  Hlc,
  MutationOp,
  RowUid,
  ScopeId,
  SemanticAttemptBody,
  TableName,
  TxnId,
  WriterId,
} from "../core/protocol/index.ts";

const definition = defineSchema({
  notes: S.collection({
    title: S.string(),
    tag: S.string({ nullable: true }),
    body: S.string({ merge: "diff3" }),
  }),
});

const generated = buildSchemaDescriptor(definition, { scopeId: "scope-hash" as ScopeId });
/** Not exported from `runtime.ts`; reached the same way a client reaches it. */
const hash = generated.attemptHash;

const encoder = new TextEncoder();
const bytes = (text: string): CanonicalBytes => encoder.encode(text);

// ---------------------------------------------------------------------------
// Generators
// ---------------------------------------------------------------------------

/**
 * Includes both separators. Independent random names would keep every body
 * distinct for trivial reasons and never collide: a collision is two splits
 * of the same character sequence, which requires a name containing the join
 * character.
 */
const NAMES = ["a", "b", "a|b", "a;b"] as const;

const writerArb = fc.constantFrom(...NAMES).map((n) => `w${n}` as WriterId);
const tableArb = fc.constantFrom(...NAMES).map((n) => `t${n}` as TableName);
const rowArb = fc.constantFrom(...NAMES).map((n) => `r${n}` as RowUid);
const fieldArb = fc.constantFrom(...NAMES).map((n) => `f${n}` as FieldName);
const digestArb = fc.constantFrom(...NAMES).map((n) => `d${n}` as Digest);

const hlcArb: fc.Arbitrary<Hlc> = fc.record({
  wallMs: fc.constantFrom(1_000, 1_001),
  logicalCounter: fc.constantFrom(0, 1),
  writerId: writerArb,
});

const baseArb: fc.Arbitrary<ExactFieldBase> = fc.oneof(
  fc.constant<ExactFieldBase>({ kind: "absent" }),
  fc.record({ kind: fc.constant("present" as const), hlc: hlcArb, hash: digestArb }),
);

const opArb: fc.Arbitrary<MutationOp> = fc.oneof(
  fc.record({
    kind: fc.constantFrom("create" as const),
    table: tableArb,
    rowUid: rowArb,
    creatorRowSeq: fc.constantFrom(1, 2).map((n) => n as CreatorRowSeq),
    hlc: hlcArb,
  }),
  fc.record({
    kind: fc.constantFrom("delete" as const, "restore" as const),
    table: tableArb,
    rowUid: rowArb,
    hlc: hlcArb,
  }),
  fc.record({
    kind: fc.constant("set" as const),
    mode: fc.constant("lww" as const),
    table: tableArb,
    rowUid: rowArb,
    field: fieldArb,
    value: fc.constantFrom("", "x", "y").map(bytes),
    hlc: hlcArb,
  }),
  fc.record({
    kind: fc.constant("set" as const),
    mode: fc.constant("exact_base" as const),
    table: tableArb,
    rowUid: rowArb,
    field: fieldArb,
    value: fc.constantFrom("", "x", "y").map(bytes),
    hlc: hlcArb,
    base: baseArb,
  }),
);

const headerArb = fc.record({
  protocolVersion: fc.constant(WEFT_PROTOCOL_VERSION),
  writerId: writerArb,
  deviceTxnSeq: fc.constantFrom(1, 2).map((n) => n as DeviceTxnSeq),
  txnId: fc.constantFrom(...NAMES).map((n) => `txn${n}` as TxnId),
  attemptNo: fc.constantFrom(0, 1).map((n) => n as AttemptNo),
  authoredEpoch: fc.constantFrom(...NAMES).map((n) => `E${n}` as Epoch),
});

const bodyArb: fc.Arbitrary<SemanticAttemptBody> = headerArb.chain((header) =>
  fc.oneof(
    fc
      .record({
        ops: fc.array(opArb, { maxLength: 3 }),
      })
      .map((rest): SemanticAttemptBody => ({ ...header, kind: "mutation", ...rest })),
    fc
      .record({ reason: fc.constantFrom(...NAMES) })
      .map((rest): SemanticAttemptBody => ({ ...header, kind: "abort", ...rest })),
  ),
);

// ---------------------------------------------------------------------------
// Mutations that change the body by construction
// ---------------------------------------------------------------------------

/**
 * An op that differs from `existing` whatever it is, by the same discriminator argument.
 */
function unlikeOp(existing: MutationOp): MutationOp {
  const hlc: Hlc = { wallMs: 9, logicalCounter: 9, writerId: "w-other" as WriterId };
  const address = { table: "t-other" as TableName, rowUid: "r-other" as RowUid };
  return existing.kind === "delete" ? { kind: "restore", ...address, hlc } : { kind: "delete", ...address, hlc };
}

/**
 * Semantically distinct neighbours of `body`. `protocolVersion` is omitted:
 * `ProtocolVersion` is `typeof WEFT_PROTOCOL_VERSION`, so there is no second
 * value until version 2.
 */
function mutationsOf(body: SemanticAttemptBody): { readonly label: string; readonly body: SemanticAttemptBody }[] {
  const out: { label: string; body: SemanticAttemptBody }[] = [
    { label: "writerId", body: { ...body, writerId: `${String(body.writerId)}!` as WriterId } },
    { label: "deviceTxnSeq", body: { ...body, deviceTxnSeq: ((body.deviceTxnSeq as number) + 1) as DeviceTxnSeq } },
    { label: "txnId", body: { ...body, txnId: `${String(body.txnId)}!` as TxnId } },
    { label: "attemptNo", body: { ...body, attemptNo: ((body.attemptNo as number) + 1) as AttemptNo } },
    { label: "authoredEpoch", body: { ...body, authoredEpoch: `${String(body.authoredEpoch)}!` as Epoch } },
  ];

  if (body.kind === "abort") {
    out.push({ label: "reason", body: { ...body, reason: `${body.reason}!` } });
    return out;
  }

  const { ops } = body;
  out.push({
    label: "op appended",
    body: {
      ...body,
      ops: [
        ...ops,
        unlikeOp(
          ops[0] ?? {
            kind: "delete",
            table: "t" as TableName,
            rowUid: "r" as RowUid,
            hlc: { wallMs: 1, logicalCounter: 1, writerId: "w" as WriterId },
          },
        ),
      ],
    },
  });

  const firstOp = ops[0];
  if (firstOp !== undefined) {
    // Same-length op list, different content. A hash that summarises ops by
    // count cannot see this.
    out.push({ label: "op replaced", body: { ...body, ops: [unlikeOp(firstOp), ...ops.slice(1)] } });
    out.push({ label: "op dropped", body: { ...body, ops: ops.slice(1) } });
  }

  return out;
}

// ---------------------------------------------------------------------------
// Properties
// ---------------------------------------------------------------------------

describe("attemptHash equal content", () => {
  it("is a function of content, not object identity", () => {
    fc.assert(
      fc.property(bodyArb, (body) => {
        // `structuredClone` copies `Uint8Array` values too. A hash that closed
        // over object identity would separate the clone from the original.
        expect(hash(structuredClone(body))).toBe(hash(body));
      }),
      { numRuns: 300 },
    );
  });

  it("does not hash transport fields beside the body", () => {
    // §2.4 excludes token, fence, receipt-ack watermark, session and request
    // ids. `SemanticAttemptBody` cannot name them (they sit on `PushRequest`).
    // This fails if the parameter is ever widened to the request.
    const body: SemanticAttemptBody = {
      protocolVersion: WEFT_PROTOCOL_VERSION,
      writerId: "w1" as WriterId,
      deviceTxnSeq: 1 as DeviceTxnSeq,
      txnId: "txn1" as TxnId,
      attemptNo: 0 as AttemptNo,
      authoredEpoch: "E1" as Epoch,
      kind: "mutation",
      ops: [],
    };
    const first = { writerFence: 1, receiptAckSeq: 0, attempt: body };
    const second = { writerFence: 99, receiptAckSeq: 42, attempt: body };
    expect(hash(second.attempt)).toBe(hash(first.attempt));
  });
});

describe("attemptHash different content", () => {
  it("changes when any semantic part of the body changes", () => {
    fc.assert(
      fc.property(bodyArb, fc.nat(), (body, pick) => {
        const neighbours = mutationsOf(body);
        const chosen = neighbours[pick % neighbours.length];
        // Two protocol-distinct attempts sharing one identity: §3.10 would
        // answer the second with the first's receipt.
        expect(hash(chosen.body), `mutation: ${chosen.label}`).not.toBe(hash(body));
      }),
      { numRuns: 500 },
    );
  });

  it("distinguishes equal-length ops that differ", () => {
    // A count-based summary of ops would pass this.
    const header = {
      protocolVersion: WEFT_PROTOCOL_VERSION,
      writerId: "w1" as WriterId,
      deviceTxnSeq: 1 as DeviceTxnSeq,
      txnId: "txn1" as TxnId,
      attemptNo: 0 as AttemptNo,
      authoredEpoch: "E1" as Epoch,
      kind: "mutation" as const,
    };
    const stamp: Hlc = { wallMs: 1, logicalCounter: 0, writerId: "w1" as WriterId };
    const deleting = (row: string): MutationOp => ({
      kind: "delete",
      table: "t" as TableName,
      rowUid: row as RowUid,
      hlc: stamp,
    });

    expect(hash({ ...header, ops: [deleting("aaa")] })).not.toBe(hash({ ...header, ops: [deleting("bbb")] }));
  });

  it("distinguishes op order", () => {
    const header = {
      protocolVersion: WEFT_PROTOCOL_VERSION,
      writerId: "w1" as WriterId,
      deviceTxnSeq: 1 as DeviceTxnSeq,
      txnId: "txn1" as TxnId,
      attemptNo: 0 as AttemptNo,
      authoredEpoch: "E1" as Epoch,
      kind: "mutation" as const,
    };
    const stamp: Hlc = { wallMs: 1, logicalCounter: 0, writerId: "w1" as WriterId };
    const a: MutationOp = { kind: "delete", table: "t" as TableName, rowUid: "r1" as RowUid, hlc: stamp };
    const b: MutationOp = { kind: "restore", table: "t" as TableName, rowUid: "r2" as RowUid, hlc: stamp };
    // `ops` is ordered on the wire. The hash is identity, not semantic
    // equality: treating both orderings as one attempt would return the
    // earlier receipt after a rebase that reorders ops.
    expect(hash({ ...header, ops: [a, b] })).not.toBe(hash({ ...header, ops: [b, a] }));
  });
});

describe("attemptHash encoding separators", () => {
  const header = {
    protocolVersion: WEFT_PROTOCOL_VERSION,
    writerId: "w1" as WriterId,
    deviceTxnSeq: 1 as DeviceTxnSeq,
    txnId: "txn1" as TxnId,
    attemptNo: 0 as AttemptNo,
    authoredEpoch: "E1" as Epoch,
    kind: "mutation" as const,
  };
  const stamp: Hlc = { wallMs: 1_000, logicalCounter: 0, writerId: "w1" as WriterId };

  it("does not let a name absorb the field separator", () => {
    // Same characters, different split. Unescaped join renders both as one
    // string, so two row addresses become one attempt.
    const left: SemanticAttemptBody = {
      ...header,
      ops: [{ kind: "delete", table: "t|x" as TableName, rowUid: "r" as RowUid, hlc: stamp }],
    };
    const right: SemanticAttemptBody = {
      ...header,
      ops: [{ kind: "delete", table: "t" as TableName, rowUid: "x|r" as RowUid, hlc: stamp }],
    };
    expect(hash(left)).not.toBe(hash(right));
  });

  it("does not let a name absorb the operation separator", () => {
    // One op whose row uid spells a second op, versus those two ops. A
    // conforming client mints neither, but the hash is what the relay's
    // duplicate test consults and a push arrives from whoever holds a token,
    // so the encoding must decide this, not minting policy.
    const two: SemanticAttemptBody = {
      ...header,
      ops: [
        { kind: "delete", table: "t" as TableName, rowUid: "r1" as RowUid, hlc: stamp },
        { kind: "delete", table: "t" as TableName, rowUid: "r2" as RowUid, hlc: stamp },
      ],
    };
    const one: SemanticAttemptBody = {
      ...header,
      ops: [
        {
          kind: "delete",
          table: "t" as TableName,
          rowUid: "r1|1000.0.w1;delete|t|r2" as RowUid,
          hlc: stamp,
        },
      ],
    };
    expect(hash(one)).not.toBe(hash(two));
  });
});

describe("attemptHash §2.10 three states", () => {
  const header = {
    protocolVersion: WEFT_PROTOCOL_VERSION,
    writerId: "w1" as WriterId,
    deviceTxnSeq: 1 as DeviceTxnSeq,
    txnId: "txn1" as TxnId,
    attemptNo: 0 as AttemptNo,
    authoredEpoch: "E1" as Epoch,
    kind: "mutation" as const,
  };
  const stamp: Hlc = { wallMs: 1_000, logicalCounter: 0, writerId: "w1" as WriterId };
  const tagIdentity = identityOf("tag", definition.collections["notes"].fields["tag"]);
  const address = { table: "notes" as TableName, rowUid: "r" as RowUid, field: tagIdentity as FieldName };

  /** `tag` is a nullable non-diff3 field, so its declared codec is the JSON one. */
  const codec = generated.tables
    .find((t) => String(t.table) === "notes")!
    .fields.find((f) => String(f.field) === tagIdentity)!.codec;

  const setting = (value: unknown): SemanticAttemptBody => ({
    ...header,
    ops: [{ kind: "set", mode: "lww", ...address, value: codec.encode(value), hlc: stamp }],
  });

  it('separates ABSENT, PRESENT(NULL) and PRESENT("")', () => {
    // Absence is not a value: no `set` op at all. An op with an empty
    // encoding is PRESENT(""). All three must be distinct attempts.
    const absent: SemanticAttemptBody = { ...header, ops: [] };
    const hashes = new Set([hash(absent), hash(setting(null)), hash(setting(""))]);
    expect(hashes.size).toBe(3);
  });
});

describe("attemptHash stability", () => {
  it("matches the recorded digest", () => {
    // Golden vector against a silent re-encoding: a serializer change that
    // alters these bytes breaks retry identity for every in-flight slot on
    // every device, and nothing else in this suite would notice. If this
    // fails and the encoding change is intentional, the old hash must keep
    // working for in-flight attempts or they all become new attempts.
    const body: SemanticAttemptBody = {
      protocolVersion: WEFT_PROTOCOL_VERSION,
      writerId: "w-golden" as WriterId,
      deviceTxnSeq: 7 as DeviceTxnSeq,
      txnId: "txn-golden" as TxnId,
      attemptNo: 2 as AttemptNo,
      authoredEpoch: "E-golden" as Epoch,
      kind: "mutation",
      ops: [
        {
          kind: "set",
          mode: "lww",
          table: "notes" as TableName,
          rowUid: "row-golden" as RowUid,
          field: "title" as FieldName,
          value: bytes('"golden"'),
          hlc: { wallMs: 1_700_000_000_000, logicalCounter: 4, writerId: "w-golden" as WriterId },
        },
      ],
    };
    expect(hash(body)).toBe("sha256:fa3efa8b0240638aaaa7b670baf4587c9a73ef1a462be449155684aae509f92d");
  });
});

describe("artifactHash §7.3 full definition", () => {
  const baseline = defineSchema({
    notes: S.collection({
      title: S.string(),
      tag: S.string({ nullable: true }),
    }),
  });

  it("changes when a field's wire override changes", () => {
    const wired = defineSchema({
      notes: S.collection({
        title: S.string({ wire: "heading" }),
        tag: S.string({ nullable: true }),
      }),
    });
    expect(buildSchemaDescriptor(wired, { scopeId: "scope-hash" as ScopeId }).artifactHash).not.toBe(
      buildSchemaDescriptor(baseline, { scopeId: "scope-hash" as ScopeId }).artifactHash,
    );
  });

  it("changes when a collection's retired list changes", () => {
    const retired = defineSchema({
      notes: S.collection(
        { title: S.string(), tag: S.string({ nullable: true }) },
        {},
        { retired: ["subtitle~string"] },
      ),
    });
    expect(buildSchemaDescriptor(retired, { scopeId: "scope-hash" as ScopeId }).artifactHash).not.toBe(
      buildSchemaDescriptor(baseline, { scopeId: "scope-hash" as ScopeId }).artifactHash,
    );
  });

  it("changes when the schema's own retired list (dropped collections) changes", () => {
    const retired = defineSchema(
      {
        notes: S.collection({ title: S.string(), tag: S.string({ nullable: true }) }),
      },
      { retired: ["archive"] },
    );
    expect(buildSchemaDescriptor(retired, { scopeId: "scope-hash" as ScopeId }).artifactHash).not.toBe(
      buildSchemaDescriptor(baseline, { scopeId: "scope-hash" as ScopeId }).artifactHash,
    );
  });
});

describe("diff3JsonMergeResolver §7.3 production wrapping", () => {
  const present = (text: string): { kind: "present"; record: FieldRecord } => ({
    kind: "present",
    record: { value: canonical(text) } as FieldRecord,
  });

  it("merges an absent base and an absent current as the local text", () => {
    const merged = generated.resolveMerge({
      local: canonical("mine"),
      base: null,
      current: { kind: "absent" } as never,
    });
    expect(decodeCanonical(merged)).toBe("mine");
  });

  it("takes the local edit when the current value never moved", () => {
    const merged = generated.resolveMerge({
      local: canonical("edited"),
      base: canonical("original"),
      current: present("original"),
    });
    expect(decodeCanonical(merged)).toBe("edited");
  });

  it("returns conflict-marker text for a diverged current", () => {
    const merged = generated.resolveMerge({
      local: canonical("mine"),
      base: canonical("original"),
      current: present("theirs"),
    });
    expect(hasConflictMarkers(decodeCanonical(merged))).toBe(true);
  });

  it("merges a current that does not decode as a JSON string against empty text", () => {
    const merged = generated.resolveMerge({
      local: canonical("mine"),
      base: canonical("original"),
      current: { kind: "present", record: { value: bytes("not json") } as FieldRecord },
    });
    const expected = generated.resolveMerge({
      local: canonical("mine"),
      base: canonical("original"),
      current: present(""),
    });
    expect(merged).toEqual(expected);
  });

  it("always returns bytes that decode as a JSON string", () => {
    fc.assert(
      fc.property(fc.string(), fc.string(), fc.string(), (local, base, current) => {
        const merged = generated.resolveMerge({
          local: canonical(local),
          base: canonical(base),
          current: present(current),
        });
        expect(() => decodeCanonical(merged)).not.toThrow();
      }),
      { numRuns: 200 },
    );
  });
});
