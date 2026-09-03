import type { SchemaHash, SchemaVersion } from "../protocol/index.ts";

import { asSchemaGeneration } from "./sequences.ts";
import type { ScopeState } from "./types.ts";

// §7.5 Opaque relay schema fencing.
//
// The relay stores only `schema_hash`, `schema_version`, and
// `schema_generation` as opaque fencing metadata (§7.1: no interpreted
// copy of the application schema). A handshake presents the client build's
// (version, hash); the relay resolves it by this table.
//
// `schemaVersion == 0` means no schema is established yet (brand-new scope).

interface SchemaVerdict {
  readonly ok: boolean;
  readonly error: "schema_hash_mismatch" | "schema_mismatch" | "schema_upgrade_blocked" | null;
  /** Make the presented version the current selection. */
  readonly adopt: boolean;
  /** Bind this version in the registry for the first time. */
  readonly register: boolean;
  /** Advance schema_generation. */
  readonly bumpGeneration: boolean;
}

const SCHEMA_OK: SchemaVerdict = {
  ok: true,
  error: null,
  adopt: false,
  register: false,
  bumpGeneration: false,
};

const schemaErr = (error: NonNullable<SchemaVerdict["error"]>): SchemaVerdict => ({
  ok: false,
  error,
  adopt: false,
  register: false,
  bumpGeneration: false,
});

/**
 * `schema_version` is a stable identity. Once a (version, hash) pair has
 * been accepted, that association is protocol history, so the hash check
 * consults the registry as well as the current selection.
 */
export function schemaHandshake(scope: ScopeState, version: SchemaVersion, hash: SchemaHash): SchemaVerdict {
  const bound = scope.schemaRegistry[String(version)];
  if (bound !== undefined && bound.hash !== hash) {
    // A version already means one wire contract. A different hash for it is
    // always a hard mismatch, whatever is currently selected, because otherwise a
    // rollback would reopen a released version number to a second contract.
    return schemaErr("schema_hash_mismatch");
  }
  if (scope.schemaVersion === 0) {
    return { ...SCHEMA_OK, adopt: true, register: bound === undefined };
  }
  if (version === scope.schemaVersion) return SCHEMA_OK;
  if (version < scope.schemaVersion) return schemaErr("schema_mismatch");
  if (scope.schemaPinned) {
    // §7.7: while pinned, no handshake may advance the selection. A rollback
    // a newer client could silently undo would not be a rollback.
    return schemaErr("schema_upgrade_blocked");
  }
  // Higher version: adopt, increment schema_generation. An already-registered
  // version keeps its original binding; only a first-time version is bound.
  return {
    ...SCHEMA_OK,
    adopt: true,
    register: bound === undefined,
    bumpGeneration: true,
  };
}

/** Applies a verdict to the scope, leaving existing registry bindings intact. */
export function applySchemaVerdict(
  scope: ScopeState,
  verdict: SchemaVerdict,
  version: SchemaVersion,
  hash: SchemaHash,
): ScopeState {
  if (!verdict.adopt) return scope;
  const generation = verdict.bumpGeneration ? asSchemaGeneration(scope.schemaGeneration + 1) : scope.schemaGeneration;
  const registry = verdict.register
    ? {
        ...scope.schemaRegistry,
        [String(version)]: { hash, firstGeneration: generation },
      }
    : scope.schemaRegistry;
  return {
    ...scope,
    schemaVersion: version,
    schemaHash: hash,
    schemaGeneration: generation,
    schemaRegistry: registry,
  };
}

/**
 * §7.7 schema rollback: explicit operator action. Changes only the current
 * selection and must reference an already registered pair, never creates or
 * rewrites a version binding (otherwise this would be a second route to
 * changing what a released version means). Increments schema_generation
 * (never moves backward) and pins the selection.
 */
export function schemaRollback(scope: ScopeState, version: SchemaVersion, hash: SchemaHash): ScopeState | null {
  const bound = scope.schemaRegistry[String(version)];
  if (bound === undefined || bound.hash !== hash) return null;
  if (version === scope.schemaVersion && scope.schemaPinned) return null;
  return {
    ...scope,
    schemaVersion: version,
    schemaHash: hash,
    schemaGeneration: asSchemaGeneration(scope.schemaGeneration + 1),
    schemaPinned: true,
    pinnedVersion: version,
  };
}
