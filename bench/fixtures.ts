import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  configureClient,
  sqlite,
  type RelayTransport,
  type WeftDatabase,
} from "../packages/weftdb/src/client/index.ts";
import type { ClientSyncConfig } from "../packages/weftdb/src/core/client/index.ts";
import type {
  ClientEnvelope,
  ClientId,
  Epoch,
  FieldName,
  HandshakeResponse,
  InstallationId,
  PullResponse,
  RelayEnvelope,
  RelaySeq,
  RequestId,
  RowUid,
  ScopeId,
  SessionId,
  SnapshotResponse,
} from "../packages/weftdb/src/core/protocol/index.ts";
import {
  createRelayProtocol,
  digestCanonicalBytes,
  emptyRelayState,
  parseRowUid,
  DEFAULT_RELAY_LIMITS,
  InMemoryLinearizableStore,
  RelayRuntime,
  type AuthContext,
  type AuthenticatedInboundEnvelope,
  type Authenticator,
  type LinearizableStore,
  type RelayResponseSink,
} from "../packages/weftdb/src/relay/index.ts";
import { authContext, staticTokenAuthenticator } from "../packages/weftdb/src/relay/http/handler.ts";
import { startRelay } from "../packages/weftdb/src/relay/http/serve.ts";
import { installRelaySchema, SqliteRelayStore } from "../packages/weftdb/src/relay/persistence/sqlite.ts";
import { openSqliteExecutor } from "../packages/weftdb/src/relay/storage/node-sqlite.ts";
import { buildSchemaDescriptor, defineSchema, S } from "../packages/weftdb/src/schema.ts";
import { asyncSqlExecutor, type AsyncSqlExecutor } from "../packages/weftdb/src/shared/sql/executor.ts";
import {
  compileOnlyKysely,
  reactiveSqlQuery,
  type ReactiveSqlQuery,
  type TableName,
} from "../packages/weftdb/src/client/query/index.ts";
import type { MessageTransport } from "../packages/weftdb/src/shared/transport.ts";
import { HttpTransport } from "../packages/weftdb/src/client/transport/http.ts";
import { SocketTransport, type WebSocketLike } from "../packages/weftdb/src/client/transport/socket.ts";

export const SCOPE = "bench-scope";
export const TODOS = "todos";
export const TITLE = "title";
export const NOTES = "notes";

export const schema = defineSchema({
  todos: S.collection({
    title: S.string(),
    notes: S.string({ merge: "diff3", default: "" }),
    done: S.boolean(),
    rank: S.string({ index: true }),
    due_at: S.number({ nullable: true }),
    auto_delete_days: S.number({ nullable: true }),
  }),
});

export type BenchSchema = {
  todos: {
    row: {
      title: string;
      notes: string;
      done: boolean;
      rank: string;
      due_at: number | null;
      auto_delete_days: number | null;
    };
  };
};

export type BenchDatabase = WeftDatabase<BenchSchema>;
export type TodoFields = BenchSchema["todos"]["row"];

export const DESCRIPTOR = buildSchemaDescriptor(schema, { scopeId: SCOPE as ScopeId });

export const OPS_PER_CREATE = 7;

export function rankFor(index: number): string {
  return `a${index.toString(36).padStart(6, "0")}`;
}

export function notesFor(index: number): string {
  return Array.from({ length: 8 }, (_unused, line) => `line ${line} of note ${index}`).join("\n");
}

export function todoFields(index: number): TodoFields {
  return {
    title: `todo ${index}`,
    notes: notesFor(index),
    done: false,
    rank: rankFor(index),
    due_at: null,
    auto_delete_days: null,
  };
}

export interface TempDirectory extends Disposable {
  readonly path: string;
  file(name: string): string;
  next(prefix: string): string;
}

export function tempDirectory(): TempDirectory {
  const path = mkdtempSync(join(tmpdir(), "weftdb-bench-"));
  let counter = 0;
  return {
    path,
    file: (name) => join(path, name),
    next: (prefix) => {
      counter += 1;
      return join(path, `${prefix}-${counter}.sqlite`);
    },
    [Symbol.dispose]: () => rmSync(path, { recursive: true, force: true }),
  };
}

export interface BenchClientOptions {
  readonly file: string;
  readonly relay: RelayTransport;
  readonly token?: string;
  readonly scopeId?: string;
  readonly sync?: Partial<ClientSyncConfig>;
  readonly namespace?: string;
}

export interface BenchClient extends AsyncDisposable {
  readonly db: BenchDatabase;
  readonly executor: AsyncSqlExecutor;
  close(): Promise<void>;
}

let namespaceCounter = 0;

export async function openBenchClient(options: BenchClientOptions): Promise<BenchClient> {
  const raw = openSqliteExecutor(options.file);
  const executor = asyncSqlExecutor(raw);
  namespaceCounter += 1;
  const client = configureClient<BenchSchema>({
    schema: (scopeId) => buildSchemaDescriptor(schema, { scopeId }),
    storage: sqlite({
      executor,
      definition: schema,
      relay: options.relay,
      ...(options.sync === undefined ? {} : { sync: options.sync }),
    }),
    namespace: options.namespace ?? `${options.file}#${namespaceCounter}`,
  });
  const token = options.token ?? null;
  const db = await client.open(options.scopeId ?? SCOPE, { credential: () => token });
  await db.start();
  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await db.stop();
    await db.close();
    await drain(executor);
    raw.close();
  };
  return { db, executor, close, [Symbol.asyncDispose]: close };
}

async function drain(executor: AsyncSqlExecutor): Promise<void> {
  for (let pass = 0; pass < 3; pass += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await executor.all({ sql: "SELECT 1", parameters: [], decode: () => 0 }).catch(() => undefined);
  }
}

export async function readyClient(options: BenchClientOptions): Promise<BenchClient> {
  const client = await openBenchClient(options);
  await waitForSession(client.db);
  return client;
}

export async function offlineDevice(
  namespace: string,
  file = ":memory:",
  relay: InProcessRelay = startInProcessRelay(1),
): Promise<BenchClient> {
  const client = await readyClient({
    file,
    namespace,
    relay: relay.transport(benchToken(0)),
    token: benchToken(0),
  });
  await client.db.setOnline(false);
  return client;
}

const DEFAULT_TIMEOUT_MS = 60_000;

export async function waitUntil(
  check: () => boolean | Promise<boolean>,
  message: string | (() => string),
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error(typeof message === "string" ? message : message());
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

export function waitForSession(db: BenchDatabase, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<void> {
  return waitUntil(
    () => {
      const status = db.status();
      return (
        status.sessionEstablished &&
        status.epoch !== null &&
        !status.resyncRequired &&
        status.outstandingPhases.length === 0
      );
    },
    "a bench device never established a session",
    timeoutMs,
  );
}

export function waitForSettled(db: BenchDatabase, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<void> {
  return waitUntil(
    () => {
      const status = db.status();
      return (
        status.pendingIntentCount === 0 && status.awaitingVisibilityCount === 0 && status.outstandingPhases.length === 0
      );
    },
    () => `a bench device never settled its pending intent: ${JSON.stringify(db.status())}`,
    timeoutMs,
  );
}

export function liveRows(db: BenchDatabase): number {
  let count = 0;
  for (const row of db.query.rows.values()) {
    if (String(row.tableName) === TODOS && row.liveness === "live") count += 1;
  }
  return count;
}

export function waitForRowCount(db: BenchDatabase, count: number, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<void> {
  return waitUntil(
    () => liveRows(db) === count,
    () => `a bench device's row cache never reached ${count} rows (holds ${liveRows(db)})`,
    timeoutMs,
  );
}

export function fieldOf(db: BenchDatabase, rowUid: string, field: string): unknown {
  return db.query.rows.get(`${TODOS}\0${rowUid}`)?.fields.get(field as FieldName) ?? null;
}

export function fingerprint(db: BenchDatabase): string {
  const lines: string[] = [];
  for (const row of db.query.rows.values()) {
    if (String(row.tableName) !== TODOS || row.liveness !== "live") continue;
    const fields = [...row.fields.entries()]
      .map(([field, value]) => `${String(field)}=${JSON.stringify(value)}`)
      .sort()
      .join(",");
    lines.push(`${String(row.rowUid)}|${fields}`);
  }
  return lines.sort().join("\n");
}

export function awaitVisible(db: BenchDatabase, uids: readonly RowUid[]): Promise<void> {
  return waitUntil(
    () => uids.every((uid) => db.query.rows.has(`${TODOS}\0${String(uid)}`)),
    "the row cache never caught up with the seeded rows",
  );
}

export async function seedRows(db: BenchDatabase, count: number, from = 0): Promise<readonly RowUid[]> {
  const created: RowUid[] = [];
  for (let index = from; index < from + count; index += 1) {
    const commit = await db.create(TODOS, todoFields(index));
    if (commit.rowUid === null) throw new Error(`a seeded create allocated no row uid`);
    created.push(commit.rowUid);
  }
  await awaitVisible(db, created);
  return created;
}

export async function seedInOneTransaction(db: BenchDatabase, count: number, from = 0): Promise<readonly RowUid[]> {
  const created: RowUid[] = [];
  const result = await db.transact(async (tx) => {
    for (let index = from; index < from + count; index += 1) {
      created.push(await tx.create(TODOS, todoFields(index)));
    }
  });
  if (result.kind !== "authored" && result.kind !== "held") {
    throw new Error(`a seeding transaction produced ${result.kind}`);
  }
  await awaitVisible(db, created);
  return created;
}

const SILENT_LOGGER = {
  error: () => undefined,
  warn: () => undefined,
  info: () => undefined,
  debug: () => undefined,
};

export function benchToken(device: number): string {
  return `bench-token-${device}`;
}

function benchTokens(devices: number): ReadonlyMap<string, AuthContext> {
  return new Map(
    Array.from({ length: devices }, (_unused, index) => [benchToken(index), authContext(`device-${index}`, [SCOPE])]),
  );
}

export function benchScope(index: number): string {
  return `${SCOPE}-${index}`;
}

function benchScopeTokens(scopes: number): ReadonlyMap<string, AuthContext> {
  return new Map(
    Array.from({ length: scopes }, (_unused, index) => [
      benchToken(index),
      authContext(`scope-device-${index}`, [benchScope(index)]),
    ]),
  );
}

export interface BenchRelay extends AsyncDisposable {
  readonly url: string;
  readonly socketUrl: string;
  close(): Promise<void>;
}

const PORT_ATTEMPTS = 8;

async function startRelayWith(authenticator: Authenticator<string>, store?: LinearizableStore): Promise<BenchRelay> {
  for (let attempt = 0; attempt < PORT_ATTEMPTS; attempt += 1) {
    const relay = await startRelay({
      host: "127.0.0.1",
      port: 0,
      authenticator,
      keepaliveMs: 0,
      gcIntervalMs: 0,
      logger: SILENT_LOGGER,
      ...(store === undefined ? {} : { store }),
    });
    if (await reachable(relay.url)) {
      const close = (): Promise<void> => relay.close();
      return {
        url: relay.url,
        socketUrl: relay.url.replace(/^http/u, "ws"),
        close,
        [Symbol.asyncDispose]: close,
      };
    }
    await relay.close();
  }
  throw new Error(`no usable loopback port after ${PORT_ATTEMPTS} attempts`);
}

export async function startBenchRelay(devices: number, store?: LinearizableStore): Promise<BenchRelay> {
  return startRelayWith(staticTokenAuthenticator(benchTokens(devices)), store);
}

/** One relay, `scopes` scopes, one token per scope, each authorized for only its own scope. */
export async function startBenchScopeRelay(scopes: number): Promise<BenchRelay> {
  return startRelayWith(staticTokenAuthenticator(benchScopeTokens(scopes)));
}

async function reachable(url: string): Promise<boolean> {
  try {
    const response = await fetch(`${url}/health`);
    await response.arrayBuffer();
    return response.ok;
  } catch {
    return false;
  }
}

export interface DurableRelayStore extends Disposable {
  readonly store: LinearizableStore;
}

export function durableRelayStore(path: string): DurableRelayStore {
  const executor = openSqliteExecutor(path);
  installRelaySchema(executor);
  return {
    store: new SqliteRelayStore(executor),
    [Symbol.dispose]: () => executor.close(),
  };
}

export interface InProcessRelay {
  readonly runtime: RelayRuntime<string>;
  readonly store: InMemoryLinearizableStore;
  transport(token: string): RelayTransport;
}

interface InProcessConnection {
  readonly clientId: ClientId;
  deliver(envelope: RelayEnvelope): void;
}

export function startInProcessRelay(devices: number): InProcessRelay {
  const store = new InMemoryLinearizableStore(emptyRelayState());
  const connections = new Set<InProcessConnection>();
  const runtime = new RelayRuntime<string>({
    core: createRelayProtocol({
      limits: DEFAULT_RELAY_LIMITS,
      digest: digestCanonicalBytes,
      parseRowUid,
      mintEpoch: () => `epoch:${randomUUID()}` as Epoch,
    }),
    store,
    authenticator: staticTokenAuthenticator(benchTokens(devices)),
    sessions: { mint: () => randomUUID() as SessionId },
    nowMs: Date.now,
    onAdvance: (scopeId, mover) => {
      for (const connection of connections) {
        if (connection.clientId === mover) continue;
        connection.deliver({ kind: "advance_envelope", scopeId });
      }
    },
  });
  return {
    runtime,
    store,
    transport: (token) => () => inProcessMessageTransport(runtime, token, connections),
  };
}

function inProcessMessageTransport(
  runtime: RelayRuntime<string>,
  token: string,
  connections: Set<InProcessConnection>,
): MessageTransport {
  const clientId = randomUUID() as ClientId;
  const listeners = new Set<(envelope: RelayEnvelope) => void>();
  const deliver = (envelope: RelayEnvelope): void => {
    for (const listener of listeners) listener(envelope);
  };
  connections.add({ clientId, deliver });
  const sink: RelayResponseSink = {
    send: async (id, envelope) => {
      if (id === clientId) deliver(envelope);
    },
  };
  return {
    async send(envelope) {
      const inbound: AuthenticatedInboundEnvelope<string> = { clientId, credential: token, envelope };
      queueMicrotask(() => {
        void runtime.handle(inbound, sink);
      });
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

export interface BenchDb {
  readonly todos: {
    readonly _weft_row_uid: string;
    readonly _weft_liveness_state: string;
    readonly title: string;
    readonly notes: string;
    readonly done: number;
    readonly rank: string;
    readonly due_at: number | null;
    readonly auto_delete_days: number | null;
  };
}

export function todosQuery(): ReactiveSqlQuery {
  return reactiveSqlQuery({
    tableName: TODOS as TableName,
    query: compileOnlyKysely<BenchDb>().selectFrom("todos").select("_weft_row_uid").orderBy("rank"),
  });
}

export type EnvelopeExchange = (envelope: ClientEnvelope) => Promise<RelayEnvelope>;

export function httpExchange(url: string, token: string): EnvelopeExchange {
  const transport = new HttpTransport({ url, token });
  return (envelope) => transport.request(envelope);
}

export interface SocketExchange {
  readonly exchange: EnvelopeExchange;
  close(): void;
}

export async function socketExchange(url: string, token: string): Promise<SocketExchange> {
  let raw: WebSocketLike | undefined;
  const socket = new SocketTransport({
    url,
    token: () => token,
    WebSocket: (target, protocols) => {
      raw = new WebSocket(target, [...protocols]);
      return raw;
    },
  });
  const pending = new Map<string, (envelope: RelayEnvelope) => void>();
  socket.subscribe((envelope) => {
    if (envelope.kind === "advance_envelope") return;
    const settle = pending.get(String(envelope.requestId));
    if (settle === undefined) return;
    pending.delete(String(envelope.requestId));
    settle(envelope);
  });
  await socket.connect();
  return {
    exchange: async (envelope) => {
      const answered = new Promise<RelayEnvelope>((resolve) => {
        pending.set(String(envelope.requestId), resolve);
      });
      await socket.send(envelope);
      return answered;
    },
    close: () => raw?.close(),
  };
}

export function inProcessExchange(runtime: RelayRuntime<string>, token: string): EnvelopeExchange {
  return async (envelope) => {
    const clientId = randomUUID() as ClientId;
    const received: RelayEnvelope[] = [];
    const sink: RelayResponseSink = {
      send: async (id, sent) => {
        if (id === clientId) received.push(sent);
      },
    };
    await runtime.handle({ clientId, credential: token, envelope }, sink);
    const reply = received[0];
    if (reply === undefined) throw new Error("the in-process relay answered nothing");
    return reply;
  };
}

export function handshakeEnvelope(scopeId: string = SCOPE): ClientEnvelope {
  return {
    kind: "handshake_envelope",
    requestId: randomUUID() as RequestId,
    body: {
      kind: "handshake",
      scopeId: scopeId as ScopeId,
      installationId: randomUUID() as InstallationId,
      cursorEpoch: null,
      lastRelaySeq: null,
      acquireWriterFence: false,
      writer: null,
      retiredWriter: null,
    },
  };
}

export async function handshake(exchange: EnvelopeExchange, scopeId: string = SCOPE): Promise<HandshakeResponse> {
  const reply = await exchange(handshakeEnvelope(scopeId));
  if (reply.kind !== "handshake_envelope") throw new Error("the relay answered a handshake with something else");
  if (reply.body.kind !== "handshake") throw new Error(`the relay refused the handshake: ${reply.body.disposition}`);
  return reply.body;
}

type SessionBody = Extract<ClientEnvelope, { readonly kind: "session_envelope" }>["body"];

export interface RawSession {
  readonly epoch: Epoch;
  readonly relaySeq: RelaySeq;
  pull(fromSeq: number): Promise<PullResponse>;
  snapshot(): Promise<SnapshotResponse>;
}

export async function openRawSession(exchange: EnvelopeExchange, scopeId: string = SCOPE): Promise<RawSession> {
  const response = await handshake(exchange, scopeId);
  if (response.disposition !== "normal") {
    throw new Error(`the relay refused a raw handshake: ${response.disposition}`);
  }
  const ask = (body: SessionBody): Promise<RelayEnvelope> =>
    exchange({
      kind: "session_envelope",
      scopeId: scopeId as ScopeId,
      sessionId: response.sessionId,
      requestId: randomUUID() as RequestId,
      body,
    });
  return {
    epoch: response.epoch,
    relaySeq: response.relaySeq,
    pull: async (fromSeq) => {
      const reply = await ask({
        kind: "pull",
        epoch: response.epoch,
        fromSeq: fromSeq as RelaySeq,
      });
      if (reply.kind !== "session_envelope" || reply.body.kind !== "pull") {
        throw new Error("the relay answered a pull with something else");
      }
      if (reply.body.disposition !== null) throw new Error(`the relay refused a pull: ${reply.body.disposition}`);
      return reply.body;
    },
    snapshot: async () => {
      const reply = await ask({
        kind: "snapshot",
        epoch: response.epoch,
      });
      if (reply.kind !== "session_envelope" || reply.body.kind !== "snapshot") {
        throw new Error("the relay answered a snapshot with something else");
      }
      return reply.body;
    },
  };
}
