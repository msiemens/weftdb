/**
 * Translates one Quint ITF trace (notes/quint-design.md) into `WorldCommand`s
 * and replays it through the world simulator's own `WorldModel.step`,
 * `checkInvariants`, and `stepHistory`. Scope: `stepBenign` and `stepConflict`
 * traces only (notes/quint-design.md §2; `stepLinearize`/`stepStale` are
 * unreplayable by construction, and `ts*` scaffolding is out of scope).
 */

import { createClientProtocol } from "../../packages/weftdb/src/core/client/index.ts";
import type {
  ClientEvent,
  LocalMutationIntent,
  LocalMutationTarget,
} from "../../packages/weftdb/src/core/client/index.ts";
import { createRelayProtocol } from "../../packages/weftdb/src/core/relay/index.ts";
import type {
  ClientId,
  FieldName,
  RowAddress,
  SchemaHash,
  SchemaVersion,
} from "../../packages/weftdb/src/core/protocol/index.ts";
import { buildCreateRowOps, type OpeningField } from "../../packages/weftdb/src/client/create-ops.ts";
import {
  clientNowMs,
  createWorldModel,
  type WorldCommand,
  type WorldInvariant,
  type WorldModel,
  type WorldState,
} from "../world/world.ts";
import {
  canonical,
  createInitialWorld,
  DEFAULT_WORLD_CONFIG,
  demoAuthoringConfig,
  relayConfigFrom,
  SCOPE_ID,
  TABLE,
} from "../world/world.fixtures.ts";
import { createWorldInvariants } from "../world/world.invariants.ts";
import {
  asBool,
  field,
  hasField,
  isItfRecord,
  mapGet,
  primitiveString,
  type ItfValue,
  type QuintItfState,
} from "./quint-itf.ts";

// ===========================================================================
// The Quint-replay world model: `LocalMutation` is a fully-built
// `LocalMutationIntent`, so the translator constructs the intent itself
// (rows are addressed by identity via the registry below) instead of the
// index-into-candidates scheme `demoLocalMutationModel` uses for random
// generation.
// ===========================================================================

export type QuintReplayMutation = LocalMutationIntent;

export function createQuintReplayModel(): WorldModel<QuintReplayMutation> {
  const clientCore = createClientProtocol({ authoring: demoAuthoringConfig });
  const relayCore = createRelayProtocol(relayConfigFrom(DEFAULT_WORLD_CONFIG));
  return createWorldModel<QuintReplayMutation>({
    clientCore,
    relayCore,
    localMutationModel: { intent: (_client, mutation) => mutation },
  });
}

export function quintReplayInitialWorld(model: WorldModel<QuintReplayMutation>): WorldState {
  return createInitialWorld((durable) => model.clientCore.hydrate(durable));
}

export const quintReplayInvariants: readonly WorldInvariant[] = createWorldInvariants(DEFAULT_WORLD_CONFIG);

// ===========================================================================
// Field / table / schema mapping between the two encodings.
// notes/quint-design.md §1 "The table": `model/README.md`'s `weftSmall`
// instantiates LWW_FIELDS = {title, tag, label}, EXACT_FIELDS = {notes};
// world.fixtures.ts's demo schema has LWW_FIELDS = [title, tag],
// EXACT_FIELDS = [body]. "label" has no world-side counterpart.
// ===========================================================================

const FIELD_MAP: Readonly<Record<string, FieldName>> = {
  title: "title" as FieldName,
  tag: "tag" as FieldName,
  notes: "body" as FieldName,
};

function translateField(quintField: string): FieldName | null {
  return FIELD_MAP[quintField] ?? null;
}

function mergeModeOf(f: FieldName): "lww" | "exact_base" {
  return f === ("body" as FieldName) ? "exact_base" : "lww";
}

function translateSchemaHash(quintHash: number): SchemaHash {
  return `sha-v${String(quintHash)}` as SchemaHash;
}

function translateSchemaVersion(quintVersion: number): SchemaVersion {
  return quintVersion as SchemaVersion;
}

// ===========================================================================
// Row identity registry: Quint `RowRef` (`{table, creator, cseq}`) minted by
// an authoring_create step -> the `RowAddress` the world assigned it.
// notes/quint-design.md §2 "ghost state": the same interning strategy the
// design proposes for `attempt_hash`, applied to row identity instead.
// ===========================================================================

export class QuintRowRegistry {
  private readonly byQuintKey = new Map<string, RowAddress>();

  set(quintRow: ItfValue, address: RowAddress): void {
    this.byQuintKey.set(quintRowKey(quintRow), address);
  }

  get(quintRow: ItfValue): RowAddress | null {
    return this.byQuintKey.get(quintRowKey(quintRow)) ?? null;
  }
}

export function quintRowKey(row: ItfValue): string {
  if (!isItfRecord(row)) throw new Error(`expected a RowRef record, got ${JSON.stringify(row)}`);
  const table = field(row, "table");
  const creator = field(row, "creator");
  const cseq = field(row, "cseq");
  return `${primitiveString(table)}:${primitiveString(creator)}:${primitiveString(cseq)}`;
}

// ===========================================================================
// Translation family classification.
// ===========================================================================

export type TranslationFamily =
  | "authoring_create"
  | "authoring_set"
  | "authoring_set_pending"
  | "authoring_delete"
  | "authoring_restore"
  | "authoring_multi"
  | "handshake"
  | "schema_handshake"
  | "deliver_push"
  | "deliver_pull"
  | "deliver_snap"
  | "deliver_push_resp"
  | "deliver_pull_resp"
  | "deliver_snap_resp"
  | "gc"
  | "tick"
  | "sweep_no_command"
  | "app_layer_no_command"
  | "relay_notify_no_command"
  | "out_of_scope_ts"
  | "unrecognized";

export function familyNeedsCommand(family: TranslationFamily): boolean {
  switch (family) {
    case "authoring_create":
    case "authoring_set":
    case "authoring_set_pending":
    case "authoring_delete":
    case "authoring_restore":
    case "authoring_multi":
    case "handshake":
    case "schema_handshake":
    case "deliver_push":
    case "deliver_pull":
    case "deliver_snap":
    case "deliver_push_resp":
    case "deliver_pull_resp":
    case "deliver_snap_resp":
    case "gc":
    case "tick":
      return true;
    default:
      return false;
  }
}

/**
 * §1 "Counting the vocabulary" / "The sweep". Every `actionTaken` string
 * `quint run --mbt` emits under `stepBenign`/`stepConflict`, mapped to the
 * family it names. `noRelay` has no entry here. notes/quint-design.md's
 * Uncertainty section records that name attached to steps whose picks match
 * an authoring call, so `classifyStep` resolves the family from the picks'
 * shape when that shape is recognized, and falls back to "unrecognized"
 * otherwise.
 */
const NAME_FAMILY: Readonly<Record<string, TranslationFamily>> = {
  clientTxnCreate: "authoring_create",
  clientTxnCreateP: "authoring_create",
  clientTxnSet: "authoring_set",
  clientTxnSetP: "authoring_set",
  clientTxnSetPending: "authoring_set_pending",
  clientTxnSetPendingP: "authoring_set_pending",
  clientTxnDelete: "authoring_delete",
  clientTxnDeleteP: "authoring_delete",
  clientTxnRestore: "authoring_restore",
  clientTxnRestoreP: "authoring_restore",
  clientTxnMulti: "authoring_multi",
  clientTxnMultiP: "authoring_multi",
  clientHandshake: "handshake",
  clientHandshakeP: "handshake",
  clientSchemaHandshake: "schema_handshake",
  clientSchemaHandshakeP: "schema_handshake",
  relayHandlePush: "deliver_push",
  relayHandlePushMsg: "deliver_push",
  relayHandlePushReq: "deliver_push",
  relayHandlePull: "deliver_pull",
  relayHandlePullMsg: "deliver_pull",
  relayHandlePullReq: "deliver_pull",
  relayHandleSnap: "deliver_snap",
  relayHandleSnapMsg: "deliver_snap",
  relayHandleSnapReq: "deliver_snap",
  relayTick: "tick",
  clientAdmitPushResp: "deliver_push_resp",
  clientAdmitPushRespMsg: "deliver_push_resp",
  clientAdmitPushRespReq: "deliver_push_resp",
  clientApplyPull: "deliver_pull_resp",
  clientApplyPullMsg: "deliver_pull_resp",
  clientApplyPullReq: "deliver_pull_resp",
  clientAdmitPullError: "deliver_pull_resp",
  clientAdmitPullErrorMsg: "deliver_pull_resp",
  clientAdmitPullErrorReq: "deliver_pull_resp",
  clientApplySnap: "deliver_snap_resp",
  clientApplySnapMsg: "deliver_snap_resp",
  clientApplySnapReq: "deliver_snap_resp",
  relayGcStep: "gc",
  clientRetryMerge: "sweep_no_command",
  clientRetryMergeP: "sweep_no_command",
  clientRestamp: "sweep_no_command",
  clientRestampP: "sweep_no_command",
  clientAbortSlot: "sweep_no_command",
  clientAbortSlotP: "sweep_no_command",
  clientAbortDoomed: "sweep_no_command",
  clientAbortDoomedP: "sweep_no_command",
  clientAuthorHeld: "sweep_no_command",
  clientAuthorHeldP: "sweep_no_command",
  clientSendSlot: "sweep_no_command",
  clientSendSlotGated: "sweep_no_command",
  clientSend: "sweep_no_command",
  clientSendGated: "sweep_no_command",
  clientPull: "sweep_no_command",
  clientPullGated: "sweep_no_command",
  clientAckWriter: "sweep_no_command",
  clientAck: "sweep_no_command",
  clientAckAny: "sweep_no_command",
  clientGcTxn: "sweep_no_command",
  clientGcTxnP: "sweep_no_command",
  clientSnapshot: "sweep_no_command",
  clientSnapshotGated: "sweep_no_command",
  clientBeginCt: "sweep_no_command",
  clientRollbackCt: "sweep_no_command",
  clientCommitCt: "sweep_no_command",
  clientCommitCtP: "sweep_no_command",
  clientSetPaused: "app_layer_no_command",
  clientSetPausedP: "app_layer_no_command",
  clientSetFullyPaused: "app_layer_no_command",
  clientSetFullyPausedP: "app_layer_no_command",
  relayNotify: "relay_notify_no_command",
  tsForgeAny: "out_of_scope_ts",
  tsClientForgeAttempt: "out_of_scope_ts",
  tsClientForgeBranch: "out_of_scope_ts",
  tsRaceDeleteContendedRow: "out_of_scope_ts",
  tsRacePurgeContendedRow: "out_of_scope_ts",
  tsRelayForceDelete: "out_of_scope_ts",
  tsRelayForcePurge: "out_of_scope_ts",
  tsRelayCommitStale: "out_of_scope_ts",
};

function someKeys(state: QuintItfState): readonly string[] {
  return Object.keys(state.picks)
    .filter((k) => k !== "cid" && state.picks[k].some)
    .sort();
}

/**
 * §1 Uncertainty: `noRelay` (and, observed at scale, no other name) has been
 * seen naming an authoring step whose picks match `clientTxnCreateP` or
 * `clientTxnSetP`. This resolves the picks' SHAPE (excluding the
 * always-present outer `cid`) to a family whenever the shape is one of the
 * six authoring signatures, independent of `actionTaken`.
 */
function familyFromShape(shape: readonly string[]): TranslationFamily | "authoring_delete_or_restore" | null {
  const s = shape.join(",");
  if (s === "f,tbl,v,wall") return "authoring_create";
  if (s === "f,row,v,wall") return "authoring_set";
  if (s === "f,pr,v,wall") return "authoring_set_pending";
  if (s === "row,wall") return "authoring_delete_or_restore";
  if (s === "f,r1,r2,v,wall") return "authoring_multi";
  return null;
}

export interface StepClassification {
  readonly family: TranslationFamily;
  /** Set whenever `actionTaken` and the picks' shape named different families. */
  readonly nameDisagreement: { readonly actionTaken: string; readonly shapeFamily: TranslationFamily } | null;
}

function clientEntry(state: QuintItfState, cid: string): ItfValue {
  const entry = mapGet(state.vars.clients, cid);
  if (entry === undefined) throw new Error(`no Quint client state for ${cid}`);
  return entry;
}

function resolveDeleteOrRestore(prev: QuintItfState, cur: QuintItfState): TranslationFamily {
  const cidPick = cur.picks["cid"];
  const rowPick = cur.picks["row"];
  if (cidPick === undefined || !cidPick.some || rowPick === undefined || !rowPick.some) return "unrecognized";
  const client = clientEntry(prev, primitiveString(cidPick.value));
  const shadowRows = field(client, "shadowRows");
  const rec = mapGet(shadowRows, rowPick.value);
  if (rec === undefined || !isItfRecord(rec)) return "unrecognized";
  return asBool(field(rec, "live")) ? "authoring_delete" : "authoring_restore";
}

/**
 * `prev` is the Quint state the transition into `cur` started from; needed
 * only to break the `authoring_delete_or_restore` tie by reading the row's
 * current liveness in Quint's own `shadowRows` directly, rather than guessing.
 */
export function classifyStep(prev: QuintItfState, cur: QuintItfState): StepClassification {
  const shape = someKeys(cur);
  const shapeFamily = familyFromShape(shape);
  const nameFamily = NAME_FAMILY[cur.actionTaken] ?? "unrecognized";

  if (shapeFamily === null) {
    return { family: nameFamily, nameDisagreement: null };
  }

  const resolved: TranslationFamily =
    shapeFamily === "authoring_delete_or_restore" ? resolveDeleteOrRestore(prev, cur) : shapeFamily;

  return {
    family: resolved,
    nameDisagreement: nameFamily === resolved ? null : { actionTaken: cur.actionTaken, shapeFamily: resolved },
  };
}

// ===========================================================================
// Building `WorldCommand`s for one classified step.
// ===========================================================================

export type TranslateStatus =
  "translated" | "partial" | "untranslatable" | "no_command_expected" | "out_of_scope" | "unrecognized";

export interface TranslateOutcome {
  readonly status: TranslateStatus;
  readonly reason?: string;
  readonly commands: readonly WorldCommand<QuintReplayMutation>[];
  /**
   * Set only by a successful `authoring_create`: the Quint `RowRef` the
   * runner should register against whatever `RowAddress` the applied
   * `local_mutation` command actually produced.
   */
  readonly registerRowAfter?: ItfValue;
}

type NetMsg = WorldState["network"][number];

export function clientToRelayCandidates(
  world: WorldState,
  clientId: string,
  matches: (envelope: NetMsg["envelope"]) => boolean,
): readonly NetMsg[] {
  return world.network.filter(
    (m) => m.direction === "client_to_relay" && String(m.clientId) === clientId && matches(m.envelope),
  );
}

export function relayToClientCandidates(
  world: WorldState,
  clientId: string,
  matches: (envelope: NetMsg["envelope"]) => boolean,
): readonly NetMsg[] {
  return world.network.filter(
    (m) => m.direction === "relay_to_client" && String(m.clientId) === clientId && matches(m.envelope),
  );
}

export function isPushRequest(e: NetMsg["envelope"]): boolean {
  return e.kind === "session_envelope" && e.body.kind === "push";
}
export function isPullRequest(e: NetMsg["envelope"]): boolean {
  return e.kind === "session_envelope" && e.body.kind === "pull";
}
export function isSnapshotRequest(e: NetMsg["envelope"]): boolean {
  return e.kind === "session_envelope" && e.body.kind === "snapshot";
}
export function isPushResponse(e: NetMsg["envelope"]): boolean {
  return (
    e.kind === "session_envelope" &&
    (e.body.kind === "push_receipt" ||
      e.body.kind === "attempt_identity_conflict" ||
      e.body.kind === "push_protocol_error")
  );
}
export function isPullResponse(e: NetMsg["envelope"]): boolean {
  return e.kind === "session_envelope" && e.body.kind === "pull";
}
export function isSnapshotResponse(e: NetMsg["envelope"]): boolean {
  return e.kind === "session_envelope" && e.body.kind === "snapshot";
}
export function isHandshakeEnvelope(e: NetMsg["envelope"]): boolean {
  return e.kind === "handshake_envelope";
}

/** One `deliver`-shaped step: find the oldest matching in-flight message, or say why there is none. */
function deliverFrom(candidates: readonly NetMsg[], clientId: string): TranslateOutcome {
  if (candidates.length === 0) {
    return { status: "untranslatable", reason: `no matching in-flight message for ${clientId}`, commands: [] };
  }
  const chosen = candidates[0];
  const commands: WorldCommand<QuintReplayMutation>[] = [{ kind: "deliver", messageId: chosen.id }];
  if (candidates.length > 1) {
    return {
      status: "translated",
      reason: `${String(candidates.length)} candidate messages in flight for ${clientId}; delivered the oldest`,
      commands,
    };
  }
  return { status: "translated", commands };
}

function buildIntent(ops: LocalMutationIntent["ops"]): LocalMutationIntent {
  return { ops };
}

function targetOf(row: RowAddress): LocalMutationTarget {
  return { kind: "row", row };
}

function quintRecordFromField(state: QuintItfState, pickName: string, fieldName: string): string | null {
  const pick = state.picks[pickName];
  if (pick === undefined || !pick.some) return null;
  if (!isItfRecord(pick.value) || !hasField(pick.value, fieldName)) return null;
  return primitiveString(field(pick.value, fieldName));
}

/**
 * The one entry point: given the running world, the row registry, and the
 * transition from `prev` to `cur`, produce the `WorldCommand`s to apply (if
 * any) and a coverage-report-shaped explanation. `handshake`/`schema_handshake`
 * return only their leading command(s) (`upgrade_client_schema` and/or
 * `wake_sync`); the runner (`quint-replay.ts`) threads the rest of that
 * composite through, since it depends on the world state the leading
 * command(s) actually produced.
 */
export function translateQuintStep(
  world: WorldState,
  registry: QuintRowRegistry,
  prev: QuintItfState,
  cur: QuintItfState,
  classification: StepClassification,
): TranslateOutcome {
  const family = classification.family;
  const cidPick = cur.picks["cid"];
  const cid = cidPick !== undefined && cidPick.some ? primitiveString(cidPick.value) : null;

  switch (family) {
    case "authoring_create": {
      if (cid === null) return { status: "unrecognized", reason: "no cid pick", commands: [] };
      const fieldPick = cur.picks["f"];
      const valuePick = cur.picks["v"];
      if (fieldPick === undefined || !fieldPick.some || valuePick === undefined || !valuePick.some) {
        return { status: "unrecognized", reason: "authoring_create missing f/v picks", commands: [] };
      }
      const translated = translateField(primitiveString(fieldPick.value));
      if (translated === null) {
        return {
          status: "untranslatable",
          reason: `field "${primitiveString(fieldPick.value)}" has no world-model equivalent`,
          commands: [],
        };
      }
      const opening: OpeningField = {
        field: translated,
        value: canonical(primitiveString(valuePick.value)),
        mode: mergeModeOf(translated),
      };
      const ops = buildCreateRowOps(TABLE, [opening]);
      const clientState = clientEntry(prev, cid);
      const writerId = field(clientState, "writerId");
      const nextRowSeq = field(clientState, "nextRowSeq");
      const tblPick = cur.picks["tbl"];
      const tbl = tblPick !== undefined && tblPick.some ? tblPick.value : "t";
      const quintRow: ItfValue = { kind: "record", fields: { table: tbl, creator: writerId, cseq: nextRowSeq } };
      return {
        status: "translated",
        commands: [{ kind: "local_mutation", clientId: cid as ClientId, mutation: buildIntent(ops) }],
        registerRowAfter: quintRow,
      };
    }

    case "authoring_set":
    case "authoring_set_pending": {
      if (cid === null) return { status: "unrecognized", reason: "no cid pick", commands: [] };
      const fieldPick = cur.picks["f"];
      const valuePick = cur.picks["v"];
      const rowPick = family === "authoring_set" ? cur.picks["row"] : undefined;
      const prPick = family === "authoring_set_pending" ? cur.picks["pr"] : undefined;
      if (fieldPick === undefined || !fieldPick.some || valuePick === undefined || !valuePick.some) {
        return { status: "unrecognized", reason: `${family} missing f/v picks`, commands: [] };
      }
      const rowRef =
        family === "authoring_set"
          ? rowPick !== undefined && rowPick.some
            ? rowPick.value
            : null
          : prPick !== undefined && prPick.some
            ? field(prPick.value, "row")
            : null;
      if (rowRef === null) return { status: "unrecognized", reason: `${family} missing row pick`, commands: [] };
      const rowAddress = registry.get(rowRef);
      if (rowAddress === null) {
        return {
          status: "untranslatable",
          reason: "target row was never created in the world (its authoring_create step did not translate)",
          commands: [],
        };
      }
      const translated = translateField(primitiveString(fieldPick.value));
      if (translated === null) {
        return {
          status: "untranslatable",
          reason: `field "${primitiveString(fieldPick.value)}" has no world-model equivalent`,
          commands: [],
        };
      }
      const op: LocalMutationIntent["ops"][number] = {
        kind: "set",
        target: targetOf(rowAddress),
        field: translated,
        value: canonical(primitiveString(valuePick.value)),
        mode: mergeModeOf(translated),
      };
      return {
        status: "translated",
        commands: [{ kind: "local_mutation", clientId: cid as ClientId, mutation: buildIntent([op]) }],
      };
    }

    case "authoring_delete":
    case "authoring_restore": {
      if (cid === null) return { status: "unrecognized", reason: "no cid pick", commands: [] };
      const rowPick = cur.picks["row"];
      if (rowPick === undefined || !rowPick.some) {
        return { status: "unrecognized", reason: `${family} missing row pick`, commands: [] };
      }
      const rowAddress = registry.get(rowPick.value);
      if (rowAddress === null) {
        return {
          status: "untranslatable",
          reason: "target row was never created in the world (its authoring_create step did not translate)",
          commands: [],
        };
      }
      const op: LocalMutationIntent["ops"][number] =
        family === "authoring_delete"
          ? { kind: "delete", target: targetOf(rowAddress) }
          : { kind: "restore", target: targetOf(rowAddress) };
      return {
        status: "translated",
        commands: [{ kind: "local_mutation", clientId: cid as ClientId, mutation: buildIntent([op]) }],
      };
    }

    case "authoring_multi": {
      if (cid === null) return { status: "unrecognized", reason: "no cid pick", commands: [] };
      const fieldPick = cur.picks["f"];
      const valuePick = cur.picks["v"];
      const r1Pick = cur.picks["r1"];
      const r2Pick = cur.picks["r2"];
      if (
        fieldPick === undefined ||
        !fieldPick.some ||
        valuePick === undefined ||
        !valuePick.some ||
        r1Pick === undefined ||
        !r1Pick.some ||
        r2Pick === undefined ||
        !r2Pick.some
      ) {
        return { status: "unrecognized", reason: "authoring_multi missing picks", commands: [] };
      }
      const translated = translateField(primitiveString(fieldPick.value));
      if (translated === null) {
        return {
          status: "untranslatable",
          reason: `field "${primitiveString(fieldPick.value)}" has no world-model equivalent`,
          commands: [],
        };
      }
      const r1 = registry.get(r1Pick.value);
      const r2 = registry.get(r2Pick.value);
      if (r1 === null || r2 === null) {
        return {
          status: "untranslatable",
          reason: "a target row of the multi-op was never created in the world",
          commands: [],
        };
      }
      const value = canonical(primitiveString(valuePick.value));
      const ops: LocalMutationIntent["ops"] = [
        { kind: "set", target: targetOf(r1), field: translated, value, mode: "lww" },
        { kind: "set", target: targetOf(r2), field: translated, value, mode: "lww" },
      ];
      return {
        status: "translated",
        commands: [{ kind: "local_mutation", clientId: cid as ClientId, mutation: buildIntent(ops) }],
      };
    }

    case "handshake":
    case "schema_handshake": {
      if (cid === null) return { status: "unrecognized", reason: "no cid pick", commands: [] };
      const clientState = world.clients[cid];
      if (clientState === undefined) {
        return { status: "untranslatable", reason: `no world client ${cid}`, commands: [] };
      }
      if (clientState.ephemeral.sessionId !== null) {
        return {
          status: "untranslatable",
          reason:
            "the client already has an active session; the real ClientProtocol issues a fresh handshake only " +
            "when ephemeral.sessionId is null (core/client/sync.ts:471), so Quint's unconditional re-handshake " +
            "has no corresponding trigger",
          commands: [],
        };
      }
      const commands: WorldCommand<QuintReplayMutation>[] = [];
      if (family === "schema_handshake") {
        const verPick = cur.picks["ver"];
        const hashPick = cur.picks["hash"];
        if (verPick === undefined || !verPick.some || hashPick === undefined || !hashPick.some) {
          return { status: "unrecognized", reason: "schema_handshake missing ver/hash picks", commands: [] };
        }
        commands.push({
          kind: "upgrade_client_schema",
          clientId: cid as ClientId,
          schemaVersion: translateSchemaVersion(Number(verPick.value)),
          schemaHash: translateSchemaHash(Number(hashPick.value)),
        });
      }
      const event: ClientEvent = { kind: "wake_sync", nowMs: clientNowMs(world, cid as ClientId) };
      commands.push({ kind: "client_event", clientId: cid as ClientId, event });
      return { status: "translated", commands };
    }

    case "deliver_push": {
      const fromCid = quintRecordFromField(cur, "p", "from");
      if (fromCid === null) return { status: "unrecognized", reason: "deliver_push missing p.from", commands: [] };
      return deliverFrom(clientToRelayCandidates(world, fromCid, isPushRequest), fromCid);
    }
    case "deliver_pull": {
      const fromCid = quintRecordFromField(cur, "q", "from");
      if (fromCid === null) return { status: "unrecognized", reason: "deliver_pull missing q.from", commands: [] };
      return deliverFrom(clientToRelayCandidates(world, fromCid, isPullRequest), fromCid);
    }
    case "deliver_snap": {
      const fromCid = quintRecordFromField(cur, "q", "from");
      if (fromCid === null) return { status: "unrecognized", reason: "deliver_snap missing q.from", commands: [] };
      return deliverFrom(clientToRelayCandidates(world, fromCid, isSnapshotRequest), fromCid);
    }
    case "deliver_push_resp": {
      const toCid = quintRecordFromField(cur, "r", "to");
      if (toCid === null) return { status: "unrecognized", reason: "deliver_push_resp missing r.to", commands: [] };
      return deliverFrom(relayToClientCandidates(world, toCid, isPushResponse), toCid);
    }
    case "deliver_pull_resp": {
      const toCid = quintRecordFromField(cur, "r", "to");
      if (toCid === null) return { status: "unrecognized", reason: "deliver_pull_resp missing r.to", commands: [] };
      return deliverFrom(relayToClientCandidates(world, toCid, isPullResponse), toCid);
    }
    case "deliver_snap_resp": {
      const toCid = quintRecordFromField(cur, "r", "to");
      if (toCid === null) return { status: "unrecognized", reason: "deliver_snap_resp missing r.to", commands: [] };
      return deliverFrom(relayToClientCandidates(world, toCid, isSnapshotResponse), toCid);
    }

    case "gc":
      return { status: "translated", commands: [{ kind: "gc", scopeId: SCOPE_ID }] };

    case "tick":
      return { status: "translated", commands: [{ kind: "advance_time", byMs: 1000 }] };

    case "sweep_no_command":
      return {
        status: "no_command_expected",
        reason: "no independent WorldCommand; a consequence of the world's automatic post-event sweep",
        commands: [],
      };
    case "app_layer_no_command":
      return {
        status: "no_command_expected",
        reason: "pause/resume is not a ClientEvent kind; application-layer, outside the protocol core",
        commands: [],
      };
    case "relay_notify_no_command":
      return {
        status: "no_command_expected",
        reason: "no independent WorldCommand; folded into the send effect of whatever relay call produced it",
        commands: [],
      };
    case "out_of_scope_ts":
      return { status: "out_of_scope", reason: "ts* scaffolding, excluded from replay by task scope", commands: [] };
    case "unrecognized":
    default:
      return {
        status: "unrecognized",
        reason: `actionTaken "${cur.actionTaken}" with shape [${someKeys(cur).join(",")}] matched no known family`,
        commands: [],
      };
  }
}
