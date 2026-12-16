// @vitest-environment jsdom
/**
 * The React binding against a real React DOM renderer.
 *
 * Codegen emits `ExternalStore` values and `weftdb-react` binds them through
 * `useSyncExternalStore`, so what breaks here is snapshot identity. A snapshot
 * that allocates on every read re-renders for ever, and one that never
 * allocates renders stale rows. Each test pins one side of that.
 *
 * `jsdom` because `react-dom/client` needs a document, and `vitest.config.ts`
 * runs this suite under Node.
 */

import { afterEach, expect, test } from "vitest";
import { Component, createElement, act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";

import {
  useTextField,
  useWeft,
  useWeftDatabase,
  useWeftQueryContext,
  useWeftStatus,
  WeftProvider,
  type TextFieldProps,
} from "weftdb-react";
import { configureClient, sqlite, type SchemaShape, type SyncStatus, type WeftDatabase } from "weftdb/client";
import {
  compileOnlyKysely,
  mapExternalStore,
  observedStore,
  reactiveSqlQuery,
  useWeftQuerySnapshot,
  type ExternalStore,
  type FieldName,
  type MaterializedRow,
  type QueryContext,
  type TableName,
} from "weftdb/client/query";
import { buildSchemaDescriptor } from "weftdb/schema";
import { defineSchema, S } from "weftdb/codegen/dsl";
import type { Epoch, RelaySeq, ScopeId, WriterId } from "weftdb/core/protocol";
import { openSqliteExecutor } from "weftdb/relay/storage/node-sqlite";
import { asyncSqlExecutor } from "weftdb/shared/sql/executor";

// React's `act` refuses to flush work unless the environment claims to be one.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface View {
  readonly text: () => string;
  readonly rerender: (element: ReactNode) => Promise<void>;
  readonly unmount: () => Promise<void>;
}

const mounted: { root: Root; container: HTMLElement }[] = [];
const opened: WeftDatabase<SchemaShape>[] = [];

afterEach(async () => {
  for (const entry of mounted.splice(0)) {
    await act(async () => {
      entry.root.unmount();
    });
    entry.container.remove();
  }
  for (const database of opened.splice(0)) await database.close();
});

async function render(element: ReactNode): Promise<View> {
  const container = document.createElement("div");
  document.body.append(container);
  // A component under test is allowed to throw; the boundary below reports it
  // as rendered text, and these two keep React from also logging it.
  const root = createRoot(container, {
    onUncaughtError: () => undefined,
    onCaughtError: () => undefined,
  });
  const entry = { root, container };
  mounted.push(entry);
  await act(async () => {
    root.render(element);
  });
  return {
    text: () => container.textContent ?? "",
    rerender: async (next) => {
      await act(async () => {
        root.render(next);
      });
    },
    unmount: async () => {
      const index = mounted.indexOf(entry);
      if (index >= 0) mounted.splice(index, 1);
      await act(async () => {
        root.unmount();
      });
      container.remove();
    },
  };
}

/**
 * `WeftProvider` declares `children` a required prop, so `createElement`
 * takes it in the props object.
 */
function provided(database: WeftDatabase<SchemaShape>, children: ReactNode): ReactNode {
  return createElement(WeftProvider, { database, children });
}

/** Renders the message of whatever the subtree threw. */
class Boundary extends Component<{ readonly children: ReactNode }, { readonly message: string | null }> {
  override state = { message: null as string | null };

  static getDerivedStateFromError(error: unknown): { readonly message: string } {
    return { message: error instanceof Error ? error.message : String(error) };
  }

  override render(): ReactNode {
    return this.state.message === null ? this.props.children : createElement("span", null, this.state.message);
  }
}

/**
 * Drives React until `check` holds. A write travels through the change
 * observer, a re-run of the watched statement and a coalesced notify, so the
 * store fills some turns after the mutation resolves.
 */
async function settle(check: () => boolean, message: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (check()) return;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
  }
  throw new Error(message);
}

// ===========================================================================
// useWeft over a plain store
// ===========================================================================

interface Reading {
  readonly text: string;
}

interface Signal {
  readonly store: ExternalStore<Reading>;
  readonly set: (text: string) => void;
  /** Notifies with the same text, in a fresh object. */
  readonly touch: () => void;
  readonly listeners: () => number;
}

/**
 * A store whose read allocates, as `status()` and every projection in the
 * client do. The comparator is what keeps two reads of one value at one
 * identity, which is the whole reason `useWeft` can bail out of a render.
 */
function signal(initial: string): Signal {
  const listeners = new Set<() => void>();
  let text = initial;
  const store = observedStore<Reading>(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => ({ text }),
    (previous, next) => previous.text !== next.text,
  );
  const announce = (): void => {
    for (const listener of [...listeners]) listener();
  };
  return {
    store,
    set: (next) => {
      text = next;
      announce();
    },
    touch: announce,
    listeners: () => listeners.size,
  };
}

test("a store change re-renders the component reading it", async () => {
  const source = signal("first");
  let renders = 0;

  function Greeting(): ReactNode {
    renders += 1;
    return createElement("span", null, useWeft(source.store).text);
  }

  const view = await render(createElement(Greeting));
  expect(view.text()).toBe("first");
  const afterMount = renders;

  await act(async () => {
    source.set("second");
  });
  expect(view.text()).toBe("second");
  expect(renders).toBeGreaterThan(afterMount);
});

test("a notification carrying no new snapshot re-renders nothing", async () => {
  const source = signal("steady");
  let renders = 0;

  function Greeting(): ReactNode {
    renders += 1;
    return createElement("span", null, useWeft(source.store).text);
  }

  await render(createElement(Greeting));
  const afterMount = renders;

  await act(async () => {
    source.touch();
  });
  expect(renders).toBe(afterMount);
});

test("unmounting releases the store subscription", async () => {
  const source = signal("value");

  function Watcher(): ReactNode {
    return createElement("span", null, useWeft(source.store).text);
  }

  const view = await render(createElement(Watcher));
  expect(source.listeners()).toBe(1);

  await view.unmount();
  expect(source.listeners()).toBe(0);
});

// ===========================================================================
// The provider
// ===========================================================================

test("useWeftDatabase says which provider is missing when there is none above it", async () => {
  function Orphan(): ReactNode {
    return createElement("span", null, String(useWeftDatabase().schema.artifactHash));
  }

  const view = await render(createElement(Boundary, null, createElement(Orphan)));
  expect(view.text()).toMatch(/useWeftDatabase/u);
  expect(view.text()).toMatch(/WeftProvider/u);
});

test("a provider hands the same database and query context to every reader", async () => {
  const { database } = statusSource();
  let seen: unknown = null;

  function Reader(): ReactNode {
    const found = useWeftDatabase();
    seen = useWeftQueryContext();
    return createElement("span", null, found === database ? "same" : "other");
  }

  const view = await render(provided(database, createElement(Boundary, null, createElement(Reader))));
  expect(view.text()).toBe("same");
  expect(seen).toBe(database.query);
});

// ===========================================================================
// useWeftStatus
// ===========================================================================

const BASE_STATUS: SyncStatus = {
  started: true,
  online: true,
  sessionEstablished: true,
  scopeForbidden: false,
  outstandingPhases: [],
  pendingIntentCount: 0,
  heldIntentCount: 0,
  heldIntentBytes: 0,
  heldIntentLimitBytes: 1_000_000,
  heldIntentAtLimit: false,
  awaitingVisibilityCount: 0,
  resyncRequired: false,
  blockedClock: false,
  writerPaused: false,
  clientTransactionOpen: false,
  writesWaitingOnClientTransaction: false,
  quarantinedCount: 0,
  cursor: 0 as RelaySeq,
  epoch: "e-1" as Epoch,
  writerId: "w-1" as WriterId,
};

interface StatusSource {
  readonly database: WeftDatabase<SchemaShape>;
  /** Replaces the status and notifies, as `observeStatus` would. */
  readonly move: (patch: Partial<SyncStatus>) => void;
  /** Notifies with the same field values, in a fresh object. */
  readonly touch: () => void;
}

/**
 * A database that answers `status()` and `observeStatus()` and nothing else.
 * Each read allocates, which is what `useWeftStatus` exists to absorb; a real
 * database's `status()` does the same but is not steerable field by field.
 */
function statusSource(): StatusSource {
  let fields: SyncStatus = BASE_STATUS;
  const listeners = new Set<() => void>();
  const database = {
    query: {
      engine: null,
      rows: new Map(),
      select: () => undefined,
      watch: async () => undefined,
      unwatch: () => undefined,
    },
    schema: { artifactHash: "hash-1" },
    status: () => ({ ...fields }),
    observeStatus: (listener: () => void) => {
      listeners.add(listener);
      return { unsubscribe: () => void listeners.delete(listener) };
    },
  } as unknown as WeftDatabase<SchemaShape>;
  const announce = (): void => {
    for (const listener of [...listeners]) listener();
  };
  return {
    database,
    move: (patch) => {
      fields = { ...fields, ...patch };
      announce();
    },
    touch: announce,
  };
}

test("an unmoved status is handed back as the object the last render already had", async () => {
  const source = statusSource();
  const seen: SyncStatus[] = [];

  function Badge(): ReactNode {
    const status = useWeftStatus();
    seen.push(status);
    return createElement("span", null, String(status.pendingIntentCount));
  }

  const view = await render(provided(source.database, createElement(Badge)));
  expect(view.text()).toBe("0");
  const afterMount = seen.length;

  await act(async () => {
    source.touch();
  });
  expect(seen.length).toBe(afterMount);
  expect(seen.at(-1)).toBe(seen[0]);
});

test("a moved status field reaches the component as a new object", async () => {
  const source = statusSource();
  const seen: SyncStatus[] = [];

  function Badge(): ReactNode {
    const status = useWeftStatus();
    seen.push(status);
    return createElement("span", null, `${String(status.pendingIntentCount)}/${String(status.quarantinedCount)}`);
  }

  const view = await render(provided(source.database, createElement(Badge)));

  await act(async () => {
    source.move({ pendingIntentCount: 3 });
  });
  expect(view.text()).toBe("3/0");
  expect(seen.at(-1)).not.toBe(seen[0]);

  await act(async () => {
    source.move({ quarantinedCount: 2 });
  });
  expect(view.text()).toBe("3/2");
});

test("a status whose only movement is an outstanding phase still re-renders", async () => {
  const source = statusSource();

  function Badge(): ReactNode {
    return createElement("span", null, useWeftStatus().outstandingPhases.join(",") || "idle");
  }

  const view = await render(provided(source.database, createElement(Badge)));
  expect(view.text()).toBe("idle");

  await act(async () => {
    source.move({ outstandingPhases: ["push"] as SyncStatus["outstandingPhases"] });
  });
  expect(view.text()).toBe("push");
});

// ===========================================================================
// A generated watch, bound through useWeft, against a real database
// ===========================================================================

const definition = defineSchema({
  notes: S.collection({ title: S.string() }),
});

type NotesSchema = { notes: { row: { title: string } } };

interface NotesTables {
  notes: { _weft_row_uid: string; title: string };
}

/** One statement per module, shared by every reader, as codegen emits it. */
const notesQuery = reactiveSqlQuery({
  tableName: "notes" as TableName,
  query: compileOnlyKysely<NotesTables>().selectFrom("notes").select("_weft_row_uid").orderBy("title"),
});

function decodeTitle(row: MaterializedRow): string {
  const title = row.fields.get("title" as FieldName);
  return typeof title === "string" ? title : "";
}

function watchNoteTitles(context: QueryContext): ExternalStore<readonly string[] | undefined> {
  return mapExternalStore(useWeftQuerySnapshot(context, notesQuery), decodeTitle);
}

async function openNotes(): Promise<WeftDatabase<NotesSchema>> {
  const client = configureClient<NotesSchema>({
    schema: (scopeId: ScopeId) => buildSchemaDescriptor(definition, { scopeId }),
    storage: sqlite({
      executor: asyncSqlExecutor(openSqliteExecutor(":memory:")),
      definition,
      // Never answers: §1.4 lets a client run offline, and these properties are
      // about what the page renders from its own writes.
      relay: () => ({ send: async () => undefined, subscribe: () => () => undefined }),
    }),
  });
  const database = await client.open(`react-${String(Math.random())}` as ScopeId);

  opened.push(database);
  return database;
}

test("a watch bound through useWeft renders the rows a write created", async () => {
  const database = await openNotes();

  function Notes(): ReactNode {
    const titles = useWeft(watchNoteTitles(useWeftQueryContext()));
    return createElement("span", null, titles?.join(",") || "empty");
  }

  const view = await render(provided(database, createElement(Boundary, null, createElement(Notes))));
  expect(view.text()).toBe("empty");

  await act(async () => {
    await database.create("notes", { title: "first" });
  });
  await settle(() => view.text() === "first", `the write never reached the component: ${view.text()}`);

  await act(async () => {
    await database.create("notes", { title: "second" });
  });
  await settle(() => view.text() === "first,second", `the second write never arrived: ${view.text()}`);
});

test("a deleted row leaves the rendered list without the statement naming liveness", async () => {
  const database = await openNotes();

  function Notes(): ReactNode {
    const titles = useWeft(watchNoteTitles(useWeftQueryContext()));
    return createElement("span", null, titles?.join(",") || "empty");
  }

  const view = await render(provided(database, createElement(Boundary, null, createElement(Notes))));

  const created = await database.create("notes", { title: "doomed" });
  await settle(() => view.text() === "doomed", `the write never reached the component: ${view.text()}`);

  await act(async () => {
    await database.delete("notes", created.rowUid!);
  });
  await settle(() => view.text() === "empty", `the delete never reached the component: ${view.text()}`);
});

interface CountingContext extends QueryContext {
  readonly counts: { watches: number; unwatches: number };
}

function counting(inner: QueryContext): CountingContext {
  const counts = { watches: 0, unwatches: 0 };
  return {
    engine: inner.engine,
    rows: inner.rows,
    select: inner.select,
    watch: (query) => {
      counts.watches += 1;
      return inner.watch(query);
    },
    unwatch: (query) => {
      counts.unwatches += 1;
      inner.unwatch(query);
    },
    once: (query) => inner.once(query),
    counts,
  };
}

test("a statement compiled on every render is still one store and one watch", async () => {
  const database = await openNotes();
  const context = counting(database.query);

  function Notes({ tick }: { readonly tick: number }): ReactNode {
    // Compiled per render, the way a narrowed generated hook compiles it.
    const store = mapExternalStore(
      useWeftQuerySnapshot(
        context,
        reactiveSqlQuery({
          tableName: "notes" as TableName,
          query: compileOnlyKysely<NotesTables>().selectFrom("notes").select("_weft_row_uid").orderBy("title"),
        }),
      ),
      decodeTitle,
    );
    return createElement("span", { "data-tick": tick }, useWeft(store)?.join(",") || "empty");
  }

  const view = await render(createElement(Boundary, null, createElement(Notes, { tick: 0 })));
  await view.rerender(createElement(Boundary, null, createElement(Notes, { tick: 1 })));

  expect(view.text()).toBe("empty");
  expect(context.counts).toEqual({ watches: 1, unwatches: 0 });
});

test("unmounting the last reader hands the watch back", async () => {
  const database = await openNotes();
  const context = database.query;

  function Notes(): ReactNode {
    const titles = useWeft(watchNoteTitles(useWeftQueryContext()));
    return createElement("span", null, titles?.join(",") || "empty");
  }

  const view = await render(provided(database, createElement(Boundary, null, createElement(Notes))));
  await database.create("notes", { title: "held" });
  await settle(() => view.text() === "held", `the write never reached the component: ${view.text()}`);
  expect(context.select(notesQuery)).toBeDefined();

  await view.unmount();
  expect(context.select(notesQuery)).toBeUndefined();
});

// ===========================================================================
// useTextField
// ===========================================================================

let field: TextFieldProps | undefined;

function Field(props: { readonly value: string; readonly save: (value: string) => void }): ReactNode {
  field = useTextField(props.value, props.save, { saveAfterMs: 20 });
  return createElement("span", null, field.value);
}

function textField(value: string, saved: string[]): ReactNode {
  return createElement(Field, { value, save: (next: string) => saved.push(next) });
}

async function onField(action: (props: TextFieldProps) => void): Promise<void> {
  await act(async () => {
    if (field === undefined) throw new Error("the field never rendered");
    action(field);
  });
}

test("a value that arrives without focus is shown at once", async () => {
  const saved: string[] = [];
  const view = await render(textField("first", saved));
  await view.rerender(textField("second", saved));
  expect(view.text()).toBe("second");
  expect(saved).toEqual([]);
});

test("a value that arrives during focus is held until blur, when nothing was typed", async () => {
  const saved: string[] = [];
  const view = await render(textField("first", saved));
  await onField((props) => props.onFocus());
  await view.rerender(textField("theirs", saved));
  expect(view.text()).toBe("first");
  await onField((props) => props.onBlur());
  expect(view.text()).toBe("theirs");
  expect(saved).toEqual([]);
});

test("typed text survives blur over a value held during focus, and is saved once", async () => {
  const saved: string[] = [];
  const view = await render(textField("first", saved));
  await onField((props) => props.onFocus());
  await view.rerender(textField("theirs", saved));
  await onField((props) => props.onChange({ target: { value: "mine" } }));
  await onField((props) => props.onBlur());
  expect(view.text()).toBe("mine");
  expect(saved).toEqual(["mine"]);
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 40));
  });
  expect(saved).toEqual(["mine"]);
});

test("typing saves the latest text once the pause has passed", async () => {
  const saved: string[] = [];
  await render(textField("", saved));
  await onField((props) => props.onFocus());
  await onField((props) => props.onChange({ target: { value: "m" } }));
  await onField((props) => props.onChange({ target: { value: "mi" } }));
  await settle(() => saved.length > 0, "nothing was saved after the pause");
  expect(saved).toEqual(["mi"]);
});

test("unmounting saves text that was typed but not saved yet", async () => {
  const saved: string[] = [];
  const view = await render(textField("", saved));
  await onField((props) => props.onFocus());
  await onField((props) => props.onChange({ target: { value: "unsaved" } }));
  await view.unmount();
  expect(saved).toEqual(["unsaved"]);
});
