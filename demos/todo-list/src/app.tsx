/**
 * The page. A shared todo list, one device per tab, syncing through a relay
 * running beside them. Nothing here is scripted, so open a second tab, take
 * one offline, edit the same note line in both, and watch what the merge does
 * when it comes back.
 *
 * Reads are `useWeft` over a generated watch, writes are the generated
 * mutators, and the database comes from `WeftProvider`. There is no object in
 * between, because there is nothing for one to do.
 */

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Diff3EditorBuffer, MutationError, type RowUid, type SyncStatus } from "weftdb/client";
import { useWeft, useWeftStatus } from "weftdb-react";
import type { TabIdentity } from "weftdb-demo-shared/identity";
import { resetDemoData, watchDemoReset } from "weftdb-demo-shared/reset";
import {
  activityStore,
  addTodo,
  dirtyTodosStore,
  moveTodo,
  removeTodo,
  renameTodo,
  seedTodos,
  setTodoDone,
  setTodoNotes,
  todoView,
  todosStore,
  type TodoApp,
  type TodoDatabase,
  type TodosRow,
  type TodoView,
} from "./store.ts";
import { DEMO } from "./scope.ts";

export function App({ app }: { readonly app: TodoApp }): ReactNode {
  const { db, identity } = app;

  // `watchTodos` comes straight from `weft generate`, rows already decoded
  // into the types the schema describes. What the client knows and the schema
  // does not is added on top.
  const rows = useWeft(useMemo(() => todosStore(db), [db]));
  const unsent = useWeft(useMemo(() => dirtyTodosStore(db), [db]));
  const status = useWeftStatus();

  const dirty = useMemo(() => new Set(unsent.map((row) => String(row.rowUid))), [unsent]);
  const todos = useMemo(() => rows.map((row) => todoView(row, dirty)), [rows, dirty]);

  // The seed decides once per scope and waits on a sync to do it, so it reads
  // the count from a watch of its own instead of from this render. Depending
  // on `rows` would ask the question again after answering it, and a ref
  // written during render is a value React may not have finished with.
  useEffect(() => {
    const store = todosStore(db);
    const stop = store.subscribe(() => undefined);
    void seedTodos(app, window.localStorage, () => store.getSnapshot().length).finally(stop);
  }, [app, db]);

  return (
    <main>
      <Header identity={identity} db={db} status={status} />
      <Quarantine db={db} count={status.quarantinedCount} />
      {/* Composer, rows and empty state are one surface. It is a single list,
          and the styling reads it that way. */}
      <section className="list">
        <Composer db={db} identity={identity} rows={rows} />
        <ol className="todos">
          {todos.map((todo, index) => (
            <TodoItem
              key={String(todo.rowUid)}
              db={db}
              identity={identity}
              rows={rows}
              todo={todo}
              index={index}
              total={todos.length}
            />
          ))}
        </ol>
        {todos.length === 0 ? <p className="empty">Nothing on the list. Add something.</p> : null}
      </section>
      <Activity db={db} />
      <Guide />
    </main>
  );
}

function Header({
  identity,
  db,
  status,
}: {
  readonly identity: TabIdentity;
  readonly db: TodoDatabase;
  readonly status: SyncStatus;
}): ReactNode {
  const syncing = status.outstandingPhases.length > 0;
  return (
    <header>
      <div className="title">
        {/* The span is the wordmark's one flourish, `db` in the accent colour.
            It leaves `textContent` as "weftdb", which is what a screen reader
            and the tests both read. */}
        <h1>
          weft<span>db</span>
        </h1>
        {/* The subtitle's job is to get a second tab open. Nothing on this page
            demonstrates anything until there are two of them. */}
        <p>Open this page in a second tab. Each tab is a separate device, and the list below syncs between them.</p>
      </div>
      <div className="badges">
        <span className="badge device">{identity.label}</span>
        <button
          type="button"
          className={status.online ? "badge toggle ok" : "badge toggle warn"}
          onClick={() => void db.setOnline(!status.online)}
        >
          {status.online ? "online" : "offline"}
        </button>
        {/* Syncing turns over most often, several times a second while the list
            is being edited. It shares a chip with the connection instead of
            mounting one of its own, so the commonest change on the page cannot
            alter how many chips there are; `.connection` reserves the width of
            the longest word, so it does not change the row's width either. */}
        <span
          className="badge connection"
          title={
            status.sessionEstablished
              ? "This tab has a session with the relay, which tells it when the scope moves."
              : "No session yet, so this tab has nothing to sync against."
          }
        >
          {syncing ? "syncing…" : status.sessionEstablished ? "live" : "connecting"}
        </span>
        <span className="badge">cursor {status.cursor}</span>
        {/* The rest are real state changes rather than per-sync churn, and come
            last so appearing appends to the row instead of pushing what is
            already there along. */}
        {status.pendingIntentCount > 0 ? <span className="badge warn">{status.pendingIntentCount} unsent</span> : null}
        {/* §5.5. The relay has decided, and this device has not yet pulled far
            enough to show the answer. Naming the window is what keeps "saved"
            from claiming more than the protocol supports. */}
        {status.awaitingVisibilityCount > 0 ? (
          <span className="badge" title="Settled by the relay, waiting for this device's cursor to reach it.">
            {status.awaitingVisibilityCount} confirming
          </span>
        ) : null}
        {status.schemaRefusal !== null ? (
          <span className="badge bad" title={`The relay refused this build's schema: ${status.schemaRefusal}`}>
            schema refused
          </span>
        ) : null}
      </div>
    </header>
  );
}

const WHY: Record<string, string> = {
  missing_row: "the row it edits is not on this device any more, so the edit has nothing to land on.",
  inbox: "this device changed writer while the edit was unresolved, and it was set aside instead of resent.",
  retry_exhausted: "the edit was rebased onto the relay's version repeatedly and still did not fit.",
  lineage_uncertain: "this device cannot prove which writer the edit belonged to.",
  writer_diverged: "two copies of this database wrote under one writer, so the edit cannot be replayed safely.",
};

/**
 * §3.15 asks a question the machine cannot answer, so the panel shows both
 * costs and offers both answers. There is no resolve-everything button,
 * because recovering may repeat work that already ran and discarding may lose
 * work that never did, and no policy is right for both.
 */
function Quarantine({ db, count }: { readonly db: TodoDatabase; readonly count: number }): ReactNode {
  const [entries, setEntries] = useState<Awaited<ReturnType<TodoDatabase["quarantine"]["list"]>>>([]);

  useEffect(() => {
    const subscription = db.quarantine.subscribe(setEntries);
    void db.quarantine.list().then(setEntries);
    return () => subscription.unsubscribe();
  }, [db]);

  if (count === 0 || entries.length === 0) return null;

  return (
    <section className="quarantine">
      <p>
        <strong>
          {entries.length} change{entries.length === 1 ? "" : "s"} could not be applied.
        </strong>{" "}
        They were set aside rather than dropped or forced through, and nothing is retried behind your back.
      </p>
      <ul className="reasons">
        {entries.map((entry) => (
          <li key={entry.id}>
            <code>{entry.intent.reason}</code> {WHY[entry.intent.reason] ?? "the relay refused it."}
            {entry.undecidable ? (
              <p className="hint bad">
                The protocol no longer holds evidence of whether this ran. Recovering it {entry.risk.recoverRisk}.
                Discarding it {entry.risk.discardRisk}.
              </p>
            ) : null}
            <span className="row-actions">
              {entry.recoverable ? (
                <button type="button" onClick={() => void db.quarantine.recover(entry.id)}>
                  Try it again
                </button>
              ) : null}
              <button type="button" className="danger" onClick={() => void db.quarantine.discard(entry.id)}>
                Discard it
              </button>
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function Composer({
  db,
  identity,
  rows,
}: {
  readonly db: TodoDatabase;
  readonly identity: TabIdentity;
  readonly rows: readonly TodosRow[];
}): ReactNode {
  const [title, setTitle] = useState("");
  const add = async (): Promise<void> => {
    const trimmed = title.trim();
    if (trimmed === "") return;
    setTitle("");
    // The list this render is showing is the only place that knows where the
    // end of it is, and what a respacing would have to be written against.
    await accept(addTodo(db, identity, { title: trimmed }, rows));
  };

  return (
    <div className="composer">
      <input
        value={title}
        placeholder="Add something to the list"
        aria-label="New todo"
        onChange={(event) => setTitle(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") void add();
        }}
      />
      <button type="button" className="primary" onClick={() => void add()}>
        Add
      </button>
    </div>
  );
}

function TodoItem({
  db,
  identity,
  rows,
  todo,
  index,
  total,
}: {
  readonly db: TodoDatabase;
  readonly identity: TabIdentity;
  readonly rows: readonly TodosRow[];
  readonly todo: TodoView;
  readonly index: number;
  readonly total: number;
}): ReactNode {
  const [notesOpen, setNotesOpen] = useState(false);
  // A conflict arriving from another tab opens the notes whether or not they
  // were already open, because a merge you cannot see is one you cannot resolve.
  const showNotes = notesOpen || todo.conflicted;

  return (
    <li className={todo.done ? "todo done" : "todo"}>
      <div className="line">
        <button
          type="button"
          className={todo.done ? "check on" : "check"}
          aria-label={todo.done ? `Mark ${todo.title} not done` : `Mark ${todo.title} done`}
          onClick={() => void accept(setTodoDone(db, identity, todo.rowUid, !todo.done))}
        >
          {todo.done ? "✓" : ""}
        </button>
        <TitleField db={db} todo={todo} />
        <div className="row-actions">
          {todo.dirty ? <span className="badge warn small">unsent</span> : null}
          <button
            type="button"
            aria-label={`Move ${todo.title} up`}
            disabled={index === 0}
            onClick={() => void accept(moveTodo(db, identity, rows, index, "up"))}
          >
            ↑
          </button>
          <button
            type="button"
            aria-label={`Move ${todo.title} down`}
            disabled={index === total - 1}
            onClick={() => void accept(moveTodo(db, identity, rows, index, "down"))}
          >
            ↓
          </button>
          <button
            type="button"
            className={showNotes ? "notes-toggle open" : "notes-toggle"}
            aria-label={`Notes for ${todo.title}`}
            onClick={() => setNotesOpen(!notesOpen)}
          >
            notes
          </button>
          <button
            type="button"
            className="danger"
            aria-label={`Delete ${todo.title}`}
            onClick={() => void accept(removeTodo(db, todo.rowUid))}
          >
            ×
          </button>
        </div>
      </div>
      {showNotes ? <Notes db={db} todo={todo} /> : null}
    </li>
  );
}

/**
 * A write from an event handler that nobody awaits.
 *
 * A refusal is the one outcome worth reporting, and §7.13 already makes the
 * local write durable before the promise settles, so there is nothing here to
 * roll back. A row deleted between the render and the click is not a refusal:
 * the intent is authored, and §5.19 reconciles the whole transaction against
 * what the next pull says, which is what puts it in the panel above.
 */
async function accept(write: Promise<unknown>): Promise<void> {
  try {
    await write;
  } catch (error) {
    if (error instanceof MutationError) console.warn("not authored:", error.refusal.kind);
    else throw error;
  }
}

function TitleField({ db, todo }: { readonly db: TodoDatabase; readonly todo: TodoView }): ReactNode {
  const field = useBufferedField(todo.rowUid, todo.title, (title) => renameTodo(db, todo.rowUid, title));
  return (
    <input
      className="todo-title"
      value={field.value}
      aria-label={`Title of ${todo.title}`}
      onChange={(event) => field.onChange(event.target.value)}
      onFocus={field.onFocus}
      onBlur={field.onBlur}
    />
  );
}

function Notes({ db, todo }: { readonly db: TodoDatabase; readonly todo: TodoView }): ReactNode {
  const field = useBufferedField(todo.rowUid, todo.notes, (notes) => setTodoNotes(db, todo.rowUid, notes));
  return (
    <div className={todo.conflicted ? "notes conflicted" : "notes"}>
      <textarea
        value={field.value}
        rows={Math.max(3, field.value.split("\n").length)}
        placeholder="Notes merge line by line, so two tabs can write here at once."
        aria-label={`Notes for ${todo.title}`}
        onChange={(event) => field.onChange(event.target.value)}
        onFocus={field.onFocus}
        onBlur={field.onBlur}
      />
      {todo.conflicted ? (
        <p className="hint bad">
          Two tabs edited the same line, so §4.10 kept both versions verbatim behind markers. Editing the markers away
          resolves it, and there is no conflict record left behind afterwards.
        </p>
      ) : null}
    </div>
  );
}

function Activity({ db }: { readonly db: TodoDatabase }): ReactNode {
  const entries = useWeft(useMemo(() => activityStore(db), [db]));
  if (entries.length === 0) return null;

  return (
    <section className="activity">
      <h2>Activity</h2>
      <ul>
        {entries.map((entry) => (
          <li key={String(entry.rowUid)}>
            <span className="who">{entry.actor}</span>
            <span className="what">{entry.kind}</span>
          </li>
        ))}
      </ul>
      <p className="hint">
        Append-class rows, written once and never edited, so two tabs writing history at the same moment always agree on
        it with nothing to merge.
      </p>
    </section>
  );
}

/**
 * The guide is a modal because it is read once at the start and would
 * otherwise sit in the way of the thing it describes. `<dialog>` supplies
 * Escape, the focus trap and the inert backdrop natively, so none of it needs
 * reimplementing.
 */
function Guide(): ReactNode {
  const dialog = useRef<HTMLDialogElement>(null);

  /**
   * `close()` takes the dialog out of the top layer immediately, so it has to
   * be held open for as long as the stylesheet's closing animation. The marker
   * is set with `setAttribute` instead of through React state, because a class
   * React owns would be reconciled away by the next store update, which lands
   * often here, and the dialog would blink out mid-animation. The close itself
   * runs off a timer instead of `animationend`, because an animation that
   * never fires must not leave a modal stuck open over the page.
   */
  const close = (): void => {
    const element = dialog.current;
    if (element === null) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      element.close();
      return;
    }
    element.setAttribute("data-closing", "");
    setTimeout(() => {
      element.removeAttribute("data-closing");
      element.close();
    }, GUIDE_CLOSE_MS);
  };

  return (
    <>
      <footer className="guide-open">
        <button type="button" onClick={() => dialog.current?.showModal()}>
          Things worth trying
        </button>
        <ResetData />
      </footer>
      {/* The dialog is a sibling of the trigger instead of a child, because
          nesting it inside the trigger's wrapper let `.guide-open button` reach
          the dialog's own button and repaint it. */}
      <dialog
        className="guide"
        ref={dialog}
        // Escape closes a dialog at once, which would skip the animation, so
        // it is taken over.
        onCancel={(event) => {
          event.preventDefault();
          close();
        }}
        // A click on the backdrop is dispatched to the dialog itself, so
        // "outside" has to be measured against the dialog's own bounding box,
        // because its padding sits inside that box too.
        onClick={(event) => {
          if (event.target !== event.currentTarget) return;
          const box = event.currentTarget.getBoundingClientRect();
          const outside =
            event.clientX < box.left ||
            event.clientX > box.right ||
            event.clientY < box.top ||
            event.clientY > box.bottom;
          if (outside) close();
        }}
      >
        <GuideBody onClose={close} />
      </dialog>
    </>
  );
}

function GuideBody({ onClose }: { readonly onClose: () => void }): ReactNode {
  return (
    <>
      <h2>Things worth trying</h2>
      <ul>
        <li>
          <strong>Open a second tab.</strong> It is a second device with its own writer and its own outbox. Add
          something in one and it appears in the other.
        </li>
        <li>
          <strong>Go offline in one tab.</strong> Keep editing. The list stays live and the unsent count climbs. Come
          back online and it drains.
        </li>
        <li>
          <strong>Edit different fields.</strong> Offline in both: rename in one, tick done in the other. Both survive,
          because merging is per field.
        </li>
        <li>
          <strong>Edit different note lines.</strong> Same row, different lines, and diff3 merges the prose without
          asking anyone.
        </li>
        <li>
          <strong>Edit the same note line.</strong> Both versions come back behind markers. Resolving is another edit.
        </li>
        <li>
          <strong>Delete under an unsent edit.</strong> Edit a row offline while the other tab deletes it. Your edit is
          quarantined, and you decide what happens to it.
        </li>
        <li>
          <strong>Reload.</strong> This device's database is the application's state, not a cache of the relay's, so
          unsent work is still there afterwards.
        </li>
      </ul>
      <button type="button" className="primary" onClick={onClose}>
        Close
      </button>
    </>
  );
}

/**
 * Clearing the demo, behind a second click.
 *
 * There is no undo, and this sits beside a button people press to read
 * something, so the confirmation is the label, and a first click arms it while
 * a second performs it. Arming lapses, which keeps a click made and forgotten
 * from arming the click after it.
 *
 * A reset in another tab retires the scope this one is on, so this is also
 * where a tab hears that and reloads onto the new one.
 */
function ResetData(): ReactNode {
  const [armed, setArmed] = useState(false);

  useEffect(() => watchDemoReset(DEMO, () => window.location.reload()), []);

  useEffect(() => {
    if (!armed) return undefined;
    const timer = setTimeout(() => setArmed(false), RESET_ARM_MS);
    return () => clearTimeout(timer);
  }, [armed]);

  return (
    <button
      type="button"
      className="reset"
      data-armed={armed ? "" : undefined}
      aria-label={armed ? "Confirm resetting this demo's data" : "Reset this demo's data"}
      onClick={() => {
        if (!armed) {
          setArmed(true);
          return;
        }
        void resetDemoData({
          demo: DEMO,
          local: window.localStorage,
          session: window.sessionStorage,
          databases: window.indexedDB,
        });
      }}
    >
      {armed ? "Really reset?" : "Reset data"}
    </button>
  );
}

/** How long a click stays armed before the reset has to be asked for again. */
const RESET_ARM_MS = 4000;
/** How long the guide's closing animation runs, in step with the stylesheet. */
const GUIDE_CLOSE_MS = 130;
/** How long a field waits after the last keystroke before it becomes a transaction. */
const COMMIT_IDLE_MS = 600;

/**
 * A text field that behaves the way a text field has to in a syncing app.
 *
 * Typing is local until you pause, so a word is one transaction instead of
 * six. A value arriving from another tab while you are typing is held by
 * `Diff3EditorBuffer` until you leave the field, so nothing rewrites the text
 * under your caret mid-word.
 */
function useBufferedField(
  rowUid: RowUid,
  value: string,
  commit: (next: string) => Promise<void>,
): {
  readonly value: string;
  readonly onChange: (next: string) => void;
  readonly onFocus: () => void;
  readonly onBlur: () => void;
} {
  const [draft, setDraft] = useState(value);
  const committed = useRef(value);
  const buffer = useRef(new Diff3EditorBuffer());
  const idle = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    for (const edit of buffer.current.receiveRemote({ tableName: TODOS, rowUid, fieldName: NOTES, value })) {
      committed.current = edit.value;
      setDraft(edit.value);
    }
  }, [value, rowUid]);

  useEffect(
    () => () => {
      if (idle.current !== undefined) clearTimeout(idle.current);
    },
    [],
  );

  const send = (next: string): void => {
    if (idle.current !== undefined) clearTimeout(idle.current);
    if (next === committed.current) return;
    committed.current = next;
    void accept(commit(next));
  };

  return {
    value: draft,
    onChange: (next) => {
      setDraft(next);
      if (idle.current !== undefined) clearTimeout(idle.current);
      idle.current = setTimeout(() => send(next), COMMIT_IDLE_MS);
    },
    onFocus: () => buffer.current.focus(),
    onBlur: () => {
      const edited = draft !== committed.current;
      send(draft);
      const held = buffer.current.blur();
      // Nothing of your own to keep, so whatever arrived while you were here
      // applies now.
      const last = held.at(-1);
      if (!edited && last !== undefined) {
        committed.current = last.value;
        setDraft(last.value);
      }
    },
  };
}

// `Diff3EditorBuffer` keys held edits by address, and this hook is only ever
// asked about one row at a time, so the names are constants.
const TODOS = "todos" as Parameters<Diff3EditorBuffer["receiveRemote"]>[0]["tableName"];
const NOTES = "notes" as Parameters<Diff3EditorBuffer["receiveRemote"]>[0]["fieldName"];
