/**
 * Runtime glue: pump, commit-before-effect ordering, retry bound, and
 * serialization. Collaborators including the protocol core are fakes:
 * protocol behaviour is covered by `world.test.ts`.
 */

import { describe, expect, it } from "vitest";

import {
  ClientRuntime,
  CommitAbandonedError,
  DEFAULT_RECONNECT_POLICY,
  reconnectDelayMs,
  type ClientRuntimeDependencies,
  type TimerScheduler,
} from "./runtime.ts";
import { RevisionConflictError, type AtomicStore } from "./persistence/index.ts";
import type { MessageTransport } from "../shared/transport.ts";
import {
  DEFAULT_CLIENT_SYNC_CONFIG,
  emptyEphemeralState,
  type ActiveCarrier,
  type ClientDurableState,
  type ClientEffect,
  type ClientEvent,
  type ClientProtocol,
  type ClientState,
  type ClientSyncConfig,
  type ClientTransition,
  type LocalMutationCommit,
  type LocalMutationOp,
} from "../core/client/index.ts";
import type {
  ClientEnvelope,
  Epoch,
  RelayEnvelope,
  RelaySeq,
  RequestId,
  Revision,
  RowUid,
  ScopeId,
  SessionId,
  TableName,
  TimerId,
} from "../core/protocol/index.ts";
import { CLIENT_IDS, initialDurableState } from "../../../../tests/world/world.fixtures.ts";

const bump = (revision: Revision): Revision => ((revision as number) + 1) as Revision;

const baseDurable = (): ClientDurableState => initialDurableState(CLIENT_IDS[0]);

function envelope(requestId: string): ClientEnvelope {
  return {
    kind: "session_envelope",
    scopeId: "scope-1" as ScopeId,
    sessionId: "s1" as SessionId,
    requestId: requestId as RequestId,
    body: {
      kind: "pull",
      epoch: "E1" as Epoch,
      fromSeq: 0 as RelaySeq,
    },
  };
}

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

/** Ordered record of runtime calls on its collaborators. */
type Trace = string[];

class FakeStore implements AtomicStore {
  durable: ClientDurableState = baseDurable();
  /** Remaining commits that reject with a revision conflict. */
  conflicts = 0;
  /** Next `commit` rejects with a non-conflict error. */
  fatal: Error | null = null;
  /** When set, `commit` blocks on it so two steps can overlap. */
  gate: Promise<void> | null = null;

  constructor(readonly trace: Trace) {}

  load(): Promise<ClientDurableState> {
    this.trace.push("load");
    return Promise.resolve(this.durable);
  }

  async commit(expectedRevision: Revision, next: ClientDurableState): Promise<void> {
    if (this.gate !== null) await this.gate;
    if (this.fatal !== null) {
      const error = this.fatal;
      this.fatal = null;
      throw error;
    }
    if (this.conflicts > 0) {
      this.conflicts -= 1;
      this.durable = { ...this.durable, revision: bump(this.durable.revision) };
      this.trace.push("commit-conflict");
      throw new RevisionConflictError(expectedRevision);
    }
    if (expectedRevision !== this.durable.revision) {
      throw new RevisionConflictError(expectedRevision);
    }
    this.durable = next;
    this.trace.push("commit");
  }
}

class FakeTransport implements MessageTransport {
  listener: ((envelope: RelayEnvelope) => void) | null = null;
  /** Next `send` rejects, as a dead socket would. */
  fail = false;

  constructor(readonly trace: Trace) {}

  send(outbound: ClientEnvelope): Promise<void> {
    if (this.fail) {
      this.trace.push("send-failed");
      return Promise.reject(new Error("socket closed"));
    }
    this.trace.push(`send:${String(outbound.requestId)}`);
    return Promise.resolve();
  }

  subscribe(listener: (envelope: RelayEnvelope) => void): () => void {
    this.listener = listener;
    return () => {
      this.listener = null;
    };
  }
}

class FakeTimers implements TimerScheduler {
  readonly armed = new Map<TimerId, { delayMs: number; fire: () => void }>();

  constructor(readonly trace: Trace) {}

  schedule(timerId: TimerId, delayMs: number, fire: () => void): void {
    this.trace.push(`schedule:${String(timerId)}`);
    this.armed.set(timerId, { delayMs, fire });
  }

  cancel(timerId: TimerId): void {
    if (this.armed.delete(timerId)) this.trace.push(`cancel:${String(timerId)}`);
  }

  /** Fire without real time. */
  fire(timerId: TimerId): void {
    const entry = this.armed.get(timerId);
    if (entry === undefined) throw new Error(`no timer ${String(timerId)}`);
    this.armed.delete(timerId);
    entry.fire();
  }
}

type Script = (state: ClientState, event: ClientEvent) => ClientTransition;

class FakeCore implements ClientProtocol {
  readonly seen: ClientEvent[] = [];
  /** Test-supplied step. */
  script: Script = (state) => ({ state, effects: [], durableChanged: false });
  /** Entry/exit counter for re-entrancy. */
  depth = 0;
  maxDepth = 0;
  /** Override for `requestTimeoutMs` and similar. */
  config: ClientSyncConfig = DEFAULT_CLIENT_SYNC_CONFIG;

  constructor(readonly trace: Trace) {}

  hydrate(durable: ClientDurableState): ClientState {
    return { durable, ephemeral: emptyEphemeralState() };
  }

  step(state: ClientState, event: ClientEvent): ClientTransition {
    this.depth += 1;
    this.maxDepth = Math.max(this.maxDepth, this.depth);
    this.seen.push(event);
    this.trace.push(`step:${event.kind}`);
    try {
      return this.script(state, event);
    } finally {
      this.depth -= 1;
    }
  }
}

interface Harness {
  readonly trace: Trace;
  readonly core: FakeCore;
  readonly store: FakeStore;
  readonly transport: FakeTransport;
  readonly timers: FakeTimers;
  readonly runtime: ClientRuntime;
  readonly errors: { error: unknown; context: string }[];
  clockMs: number;
}

function harness(
  extra: Partial<ClientRuntimeDependencies> = {},
): Harness & { readonly deps: ClientRuntimeDependencies } {
  const trace: Trace = [];
  const core = new FakeCore(trace);
  const store = new FakeStore(trace);
  const transport = new FakeTransport(trace);
  const timers = new FakeTimers(trace);
  const errors: { error: unknown; context: string }[] = [];
  const box = { clockMs: 1_000 };

  const deps: ClientRuntimeDependencies = {
    core,
    store,
    transport,
    timers,
    nowMs: () => box.clockMs,
    random: () => 0.5,
    onError: (error, context) => errors.push({ error, context }),
    ...extra,
  };
  const runtime = new ClientRuntime(deps);
  return {
    trace,
    core,
    store,
    transport,
    timers,
    runtime,
    errors,
    deps,
    get clockMs() {
      return box.clockMs;
    },
    set clockMs(value: number) {
      box.clockMs = value;
    },
  };
}

/** Transition that changes durable state and sends one envelope. */
function sendingTransition(state: ClientState, requestId: string): ClientTransition {
  const effects: ClientEffect[] = [{ kind: "send", envelope: envelope(requestId) }];
  return {
    state: {
      durable: { ...state.durable, revision: bump(state.durable.revision) },
      ephemeral: state.ephemeral,
    },
    effects,
    durableChanged: true,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("ClientRuntime lifecycle", () => {
  it("starts with a restart event, not a wake (§2.5, §3.13)", async () => {
    const h = harness();
    await h.runtime.start();
    expect(h.core.seen.map((e) => e.kind)).toEqual(["restart"]);
    expect(h.trace[0]).toBe("load");
    expect(h.runtime.started).toBe(true);
    expect(h.runtime.state).not.toBeNull();
  });

  it("refuses events before start and after stop", async () => {
    const h = harness();
    await expect(h.runtime.wake()).rejects.toThrow(/not running/);
    await h.runtime.start();
    await h.runtime.stop();
    await expect(h.runtime.wake()).rejects.toThrow(/not running/);
  });

  it("stop cancels every timer it armed and drives no event (§5.2)", async () => {
    const h = harness();
    await h.runtime.start();
    h.core.script = (state) => ({
      state,
      effects: [{ kind: "schedule_timer", timerId: "sync:c" as TimerId, delayMs: 10 }],
      durableChanged: false,
    });
    await h.runtime.wake();
    expect(h.timers.armed.size).toBe(1);

    const before = h.core.seen.length;
    await h.runtime.stop();
    expect(h.timers.armed.size).toBe(0);
    expect(h.core.seen.length).toBe(before);
  });
});

describe("commit before effects", () => {
  it("commits durable state before the send escapes", async () => {
    const h = harness();
    await h.runtime.start();
    h.core.script = (state, event) =>
      event.kind === "wake_sync" ? sendingTransition(state, "r1") : { state, effects: [], durableChanged: false };

    await h.runtime.wake();
    const commitAt = h.trace.indexOf("commit");
    const sendAt = h.trace.indexOf("send:r1");
    expect(commitAt).toBeGreaterThanOrEqual(0);
    expect(sendAt).toBeGreaterThan(commitAt);
  });

  it("skips the commit entirely when durable state did not change", async () => {
    const h = harness();
    await h.runtime.start();
    h.core.script = (state) => ({
      state,
      effects: [{ kind: "send", envelope: envelope("r2") }],
      durableChanged: false,
    });
    await h.runtime.wake();
    expect(h.trace).not.toContain("commit");
    expect(h.trace).toContain("send:r2");
  });

  it("maps notify_local_observers 1:1 onto observer calls", async () => {
    const h = harness();
    await h.runtime.start();
    const notices: number[] = [];
    h.runtime.observe((notice) => notices.push(notice.revision));

    h.core.script = (state) => ({
      state: {
        durable: { ...state.durable, revision: bump(state.durable.revision) },
        ephemeral: state.ephemeral,
      },
      effects: [{ kind: "notify_local_observers" }, { kind: "notify_local_observers" }],
      durableChanged: true,
    });
    await h.runtime.wake();
    expect(notices).toEqual([1, 1]);
  });

  it("a throwing observer does not break the pump", async () => {
    const h = harness();
    await h.runtime.start();
    h.runtime.observe(() => {
      throw new Error("render failed");
    });
    h.core.script = (state) => ({
      state,
      effects: [{ kind: "notify_local_observers" }],
      durableChanged: false,
    });
    await h.runtime.wake();
    await h.runtime.wake();
    expect(h.errors.map((e) => e.context)).toEqual(["observer", "observer"]);
    expect(h.runtime.started).toBe(true);
  });
});

describe("mutate() and the commit channel", () => {
  it("resolves with the transition's mutationCommit", async () => {
    const h = harness();
    await h.runtime.start();
    const commit = {
      localTxnRecordId: "ltr-1",
      logicalIntentId: "li-1",
      incarnation: null,
    } as unknown as LocalMutationCommit;
    h.core.script = (state, event) =>
      event.kind === "local_mutation"
        ? { state, effects: [], durableChanged: false, mutationCommit: commit }
        : { state, effects: [], durableChanged: false };

    const result = await h.runtime.mutate({ ops: [] });
    expect(result).toBe(commit);
  });

  it("resolves with null when the transition has no mutationCommit", async () => {
    const h = harness();
    await h.runtime.start();
    h.core.script = (state) => ({ state, effects: [], durableChanged: false });

    const result = await h.runtime.mutate({ ops: [] });
    expect(result).toBeNull();
  });
});

describe("optimistic-concurrency retry", () => {
  it("re-runs the step against reloaded state and sends exactly once", async () => {
    const h = harness();
    await h.runtime.start();
    h.store.conflicts = 1;
    h.core.script = (state, event) =>
      event.kind === "wake_sync" ? sendingTransition(state, "r3") : { state, effects: [], durableChanged: false };

    await h.runtime.wake();

    const steps = h.trace.filter((entry) => entry === "step:wake_sync");
    expect(steps.length).toBe(2);
    expect(h.trace.filter((entry) => entry === "send:r3").length).toBe(1);
    expect(h.trace.filter((entry) => entry === "commit").length).toBe(1);
  });

  it("faults after the bound and reports the cause", async () => {
    const h = harness();
    await h.runtime.start();
    h.store.conflicts = 99;
    h.core.script = (state, event) =>
      event.kind === "wake_sync" ? sendingTransition(state, "r4") : { state, effects: [], durableChanged: false };

    await expect(h.runtime.wake()).rejects.toBeInstanceOf(CommitAbandonedError);
    expect(h.trace.filter((entry) => entry === "step:wake_sync").length).toBe(4);
    expect(h.trace).not.toContain("send:r4");
    expect(h.runtime.started).toBe(false);
    expect(h.runtime.state).toBeNull();
  });

  it("names the fault on a call made after the runtime has faulted", async () => {
    const h = harness();
    await h.runtime.start();
    h.store.conflicts = 99;
    h.core.script = (state, event) =>
      event.kind === "wake_sync" ? sendingTransition(state, "r6") : { state, effects: [], durableChanged: false };

    const first = h.runtime.wake();
    await expect(first).rejects.toBeInstanceOf(CommitAbandonedError);
    const fault = await first.catch((error: unknown) => error);

    await expect(h.runtime.wake()).rejects.toMatchObject({ name: "RuntimeStoppedError", cause: fault });
  });

  it("does not retry a failure that is not a lost race", async () => {
    const h = harness();
    await h.runtime.start();
    h.store.fatal = new Error("disk full");
    h.core.script = (state, event) =>
      event.kind === "wake_sync" ? sendingTransition(state, "r5") : { state, effects: [], durableChanged: false };

    await expect(h.runtime.wake()).rejects.toBeInstanceOf(CommitAbandonedError);
    expect(h.trace.filter((entry) => entry === "step:wake_sync").length).toBe(1);
    expect(h.runtime.started).toBe(false);
  });
});

describe("step serialization", () => {
  it("never overlaps two steps and preserves submission order", async () => {
    const h = harness();
    await h.runtime.start();

    let release = (): void => {};
    h.store.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    h.core.script = (state) => ({
      state: {
        durable: { ...state.durable, revision: bump(state.durable.revision) },
        ephemeral: state.ephemeral,
      },
      effects: [],
      durableChanged: true,
    });

    const first = h.runtime.wake();
    const second = h.runtime.setOnline(false);
    // First step is parked in `commit`; the second must not have run.
    await Promise.resolve();
    expect(h.core.seen.map((e) => e.kind)).toEqual(["restart", "wake_sync"]);

    h.store.gate = null;
    release();
    await Promise.all([first, second]);

    expect(h.core.seen.map((e) => e.kind)).toEqual(["restart", "wake_sync", "transport_offline"]);
    expect(h.core.maxDepth).toBe(1);
  });
});

describe("client transaction commit vs. a concurrent ephemeral step", () => {
  it("keeps an ephemeral-only update made while a commit is in flight", async () => {
    const h = harness({
      domain: {
        transaction: { run: (fn) => Promise.resolve(fn({})) },
        materialize: () => undefined,
      },
    });
    await h.runtime.start();

    h.core.script = (state, event) => {
      if (event.kind === "local_mutation" && event.intent.identity !== undefined) {
        return {
          state: {
            durable: { ...state.durable, revision: bump(state.durable.revision) },
            ephemeral: state.ephemeral,
          },
          effects: [],
          durableChanged: true,
          mutationCommit: {
            localTxnRecordId: event.intent.identity.localTxnRecordId,
            logicalIntentId: event.intent.identity.logicalIntentId,
            createdRowUids: [],
            incarnation: null,
          },
        };
      }
      if (event.kind === "transport_offline") {
        return {
          state: { durable: state.durable, ephemeral: { ...state.ephemeral, online: false } },
          effects: [],
          durableChanged: false,
        };
      }
      return { state, effects: [], durableChanged: false };
    };

    await h.runtime.beginClientTransaction();
    const op: LocalMutationOp = {
      kind: "delete",
      target: { kind: "row", row: { table: "t" as TableName, rowUid: "row:existing" as RowUid } },
    };
    await h.runtime.applyClientTransaction(op);

    let release = (): void => {};
    h.store.gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const commitPromise = h.runtime.commitClientTransaction();
    const onlinePromise = h.runtime.setOnline(false);

    h.store.gate = null;
    release();
    await Promise.all([commitPromise, onlinePromise]);

    expect(h.runtime.state?.ephemeral.online).toBe(false);
    expect(h.runtime.state?.durable.revision).toBe(bump(baseDurable().revision));
  });
});

describe("beginClientTransaction vs. a concurrent durable commit", () => {
  it("waits for a reducer step's own durable commit before opening (§5.9)", async () => {
    const h = harness({
      domain: {
        transaction: { run: (fn) => Promise.resolve(fn({})) },
        materialize: () => undefined,
      },
    });
    await h.runtime.start();

    h.core.script = (state, event) =>
      event.kind === "wake_sync" ? sendingTransition(state, "r7") : { state, effects: [], durableChanged: false };

    let release = (): void => {};
    h.store.gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const wakePromise = h.runtime.wake();
    await Promise.resolve();
    await Promise.resolve();
    expect(h.trace).toContain("step:wake_sync");

    let began = false;
    const beginPromise = h.runtime.beginClientTransaction().then((result) => {
      began = true;
      return result;
    });

    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(began).toBe(false);

    h.store.gate = null;
    release();
    await wakePromise;
    await beginPromise;
    expect(began).toBe(true);
  });
});

describe("transport failure, deadlines and reconnection", () => {
  it("turns a refused send into request_timeout, then offline, then backoff", async () => {
    const h = harness();
    await h.runtime.start();
    h.transport.fail = true;
    h.core.script = (state, event) =>
      event.kind === "wake_sync" ? sendingTransition(state, "r6") : { state, effects: [], durableChanged: false };

    await h.runtime.wake();
    // Follow-ups are queued, never re-entrant; they land after the step.
    await h.runtime.wake();

    const kinds = h.core.seen.map((e) => e.kind);
    expect(kinds).toContain("request_timeout");
    expect(kinds.indexOf("request_timeout")).toBeLessThan(kinds.indexOf("transport_offline"));
    expect(h.timers.armed.has("weft-runtime/reconnect" as TimerId)).toBe(true);
    expect(h.core.maxDepth).toBe(1);
  });

  it("a later send failure increases backoff", async () => {
    const h = harness();
    await h.runtime.start();
    h.transport.fail = true;
    h.core.script = (state, event) =>
      event.kind === "wake_sync" ? sendingTransition(state, "r7") : { state, effects: [], durableChanged: false };

    await h.runtime.wake();
    const first = h.timers.armed.get("weft-runtime/reconnect" as TimerId)?.delayMs;
    await h.runtime.wake();
    const second = h.timers.armed.get("weft-runtime/reconnect" as TimerId)?.delayMs;
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    expect(second as number).toBeGreaterThan(first as number);
  });

  it("a reconnect probe that succeeds drives transport_online", async () => {
    let dials = 0;
    const h = harness({
      connection: {
        connect: () => {
          dials += 1;
          return Promise.resolve();
        },
        onDisconnect: () => () => undefined,
      },
    });
    await h.runtime.start();
    h.transport.fail = true;
    h.core.script = (state, event) =>
      event.kind === "wake_sync" ? sendingTransition(state, "r8") : { state, effects: [], durableChanged: false };
    await h.runtime.wake();

    h.transport.fail = false;
    h.timers.fire("weft-runtime/reconnect" as TimerId);
    await h.runtime.wake();

    expect(dials).toBe(1);
    expect(h.core.seen.map((e) => e.kind)).toContain("transport_online");
  });

  it("an explicit offline retires a dial a failed send had already armed", async () => {
    const h = harness({ connection: { connect: () => Promise.resolve(), onDisconnect: () => () => undefined } });
    await h.runtime.start();
    h.transport.fail = true;
    h.core.script = (state, event) =>
      event.kind === "wake_sync" ? sendingTransition(state, "r9") : { state, effects: [], durableChanged: false };
    await h.runtime.wake();
    expect(h.timers.armed.has("weft-runtime/reconnect" as TimerId)).toBe(true);

    // The caller who says offline is the one who says online. A dial armed by
    // the failure above would otherwise succeed and put this client back on.
    await h.runtime.setOnline(false);

    expect(h.timers.armed.has("weft-runtime/reconnect" as TimerId)).toBe(false);
    expect(h.core.seen.map((e) => e.kind).at(-1)).toBe("transport_offline");
  });

  it("a connection that closes while online goes offline and arms a reconnect, and only then", async () => {
    let disconnect = (): void => undefined;
    const h = harness({
      connection: {
        connect: () => Promise.resolve(),
        onDisconnect: (listener) => {
          disconnect = listener;
          return () => undefined;
        },
      },
    });
    h.core.script = (state, event) =>
      event.kind === "transport_online" || event.kind === "transport_offline"
        ? {
            state: { ...state, ephemeral: { ...state.ephemeral, online: event.kind === "transport_online" } },
            effects: [],
            durableChanged: false,
          }
        : { state, effects: [], durableChanged: false };
    await h.runtime.start();
    await h.runtime.setOnline(true);

    disconnect();
    await h.runtime.wake();
    expect(h.core.seen.map((e) => e.kind)).toContain("transport_offline");
    expect(h.timers.armed.has("weft-runtime/reconnect" as TimerId)).toBe(true);

    await h.runtime.setOnline(false);
    disconnect();
    await h.runtime.wake();
    expect(h.timers.armed.has("weft-runtime/reconnect" as TimerId)).toBe(false);
  });

  it("a core timer fires exactly one timer_fired", async () => {
    const h = harness();
    await h.runtime.start();
    h.core.script = (state, event) =>
      event.kind === "wake_sync"
        ? {
            state,
            effects: [{ kind: "schedule_timer", timerId: "sync:c" as TimerId, delayMs: 5 }],
            durableChanged: false,
          }
        : { state, effects: [], durableChanged: false };

    await h.runtime.wake();
    h.timers.fire("sync:c" as TimerId);
    await h.runtime.wake();

    const fired = h.core.seen.filter((e) => e.kind === "timer_fired");
    expect(fired.length).toBe(1);
  });

  it("arms a deadline per open carrier and retires it when the carrier closes", async () => {
    const h = harness({ enforceRequestDeadlines: true });
    h.core.config = { ...DEFAULT_CLIENT_SYNC_CONFIG, requestTimeoutMs: 1_000 };
    await h.runtime.start();

    const carrier: ActiveCarrier = {
      kind: "pull",
      requestId: "rq" as RequestId,
      openedAtMs: 900,
      fromSeq: 0 as RelaySeq,
    };
    h.core.script = (state) => ({
      state: {
        durable: state.durable,
        ephemeral: { ...state.ephemeral, carriers: { pull: carrier } },
      },
      effects: [],
      durableChanged: false,
    });
    await h.runtime.wake();

    const deadlineId = "weft-runtime/deadline:rq" as TimerId;
    // `openedAtMs + requestTimeoutMs`, relative to the fake clock (1000).
    expect(h.timers.armed.get(deadlineId)?.delayMs).toBe(900);

    h.timers.fire(deadlineId);
    await h.runtime.wake();
    const timeout = h.core.seen.find((e) => e.kind === "request_timeout");
    expect(timeout).toBeDefined();
    expect(timeout?.kind === "request_timeout" && timeout.requestId).toBe("rq");

    // Carrier gone: the deadline must be cancelled, not left armed.
    h.core.script = (state) => ({
      state: { durable: state.durable, ephemeral: { ...state.ephemeral, carriers: {} } },
      effects: [],
      durableChanged: false,
    });
    await h.runtime.wake();
    expect(h.timers.armed.has(deadlineId)).toBe(false);
  });

  it("an inbound envelope is a receive, preceded by online when offline", async () => {
    const h = harness();
    await h.runtime.start();
    // Drive the core's transport view offline.
    h.core.script = (state) => ({
      state: {
        durable: state.durable,
        ephemeral: { ...state.ephemeral, online: false },
      },
      effects: [],
      durableChanged: false,
    });
    await h.runtime.setOnline(false);
    h.core.script = (state) => ({ state, effects: [], durableChanged: false });

    const inbound: RelayEnvelope = {
      kind: "handshake_envelope",
      requestId: "r9" as RequestId,
      body: { kind: "handshake" },
    } as RelayEnvelope;
    h.transport.listener?.(inbound);
    await h.runtime.wake();

    const kinds = h.core.seen.map((e) => e.kind);
    expect(kinds.indexOf("transport_online")).toBeLessThan(kinds.indexOf("receive"));
  });
});

describe("reconnectDelayMs", () => {
  it("grows and then saturates at the cap", () => {
    const at = (attempt: number): number => reconnectDelayMs(DEFAULT_RECONNECT_POLICY, attempt, () => 1);
    expect(at(0)).toBe(500);
    expect(at(1)).toBe(1_000);
    expect(at(99)).toBe(DEFAULT_RECONNECT_POLICY.maxDelayMs);
  });

  it("never returns zero, so a refusing relay is not hammered", () => {
    const delay = reconnectDelayMs(DEFAULT_RECONNECT_POLICY, 0, () => 0);
    expect(delay).toBeGreaterThan(0);
  });
});
