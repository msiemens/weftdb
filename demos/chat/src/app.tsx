/**
 * A chat room, one device per tab. The message log is append-class, so a
 * message is written once and the relay refuses any later change to it. A
 * message posted in one tab lands in the other when that device next pulls.
 */

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { MutationError, type RowUid, type SyncStatus } from "weftdb/client";
import { useWeft, useWeftStatus } from "weftdb-react";
import type { TabIdentity } from "weftdb-demo-shared/identity";
import { resetDemoData, watchDemoReset } from "weftdb-demo-shared/reset";
import {
  claimDeviceRow,
  devicesStore,
  messageView,
  messagesStore,
  ownDeviceRow,
  presence,
  sendMessage,
  touchDevice,
  unsentMessagesStore,
  HEARTBEAT_MS,
  type ChatApp,
  type ChatDatabase,
  type DeviceView,
  type DevicesRow,
  type MessageView,
} from "./store.ts";
import { DEMO } from "./scope.ts";

export function App({ app }: { readonly app: ChatApp }): ReactNode {
  const { db, identity } = app;

  // A watch per collection, straight from `weft generate`, with rows already
  // decoded into the types the schema describes.
  const rows = useWeft(useMemo(() => messagesStore(db), [db]));
  const unsent = useWeft(useMemo(() => unsentMessagesStore(db), [db]));
  const deviceRows = useWeft(useMemo(() => devicesStore(db), [db]));
  const status = useWeftStatus();

  const dirty = useMemo(() => new Set(unsent.map((row) => String(row.rowUid))), [unsent]);
  const messages = useMemo(() => rows.map((row) => messageView(row, identity, dirty)), [rows, identity, dirty]);
  const devices = presence(deviceRows, identity, useNow(PRESENCE_TICK_MS));

  useHeartbeat(db, identity, deviceRows);

  return (
    <main>
      <Header identity={identity} db={db} status={status} />
      <Quarantine db={db} count={status.quarantinedCount} />
      <Presence devices={devices} />
      {/* Log and composer share one surface because they are one conversation. */}
      <section className="room">
        <Log messages={messages} />
        <Composer db={db} identity={identity} />
      </section>
      <Guide />
    </main>
  );
}

/** How often the strip re-reads the clock to decide who is still here. */
const PRESENCE_TICK_MS = 1_000;

/**
 * A clock that ticks.
 *
 * Whether a device is still here is a comparison against wall time, and a
 * device going quiet is the absence of a write, so nothing re-renders when it
 * happens. Reading the clock in a render body would leave a chip green until
 * something unrelated moved the page.
 */
function useNow(intervalMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}

/**
 * Puts this tab on the device strip and keeps it there.
 *
 * The row this tab owns is read from the strip the page is already rendering,
 * held in a ref so a beat every few seconds does not restart the timer. A
 * reload finds the row by the `device_id` it wrote and updates that one.
 *
 * The claim is memoised as a promise before it is awaited, so the beats that
 * run before the first row comes back share it. Without that, a `StrictMode`
 * remount and the beat behind it both create, and the strip shows one device
 * twice.
 */
function useHeartbeat(db: ChatDatabase, identity: TabIdentity, rows: readonly DevicesRow[]): void {
  const own = useRef<RowUid | null>(null);
  const claiming = useRef<Promise<RowUid> | null>(null);
  // The strip as this render has it, kept for the beat to read. Refs belong to
  // effects and handlers, so the copy is made in one rather than in the body.
  const strip = useRef<readonly DevicesRow[]>(rows);
  useEffect(() => {
    strip.current = rows;
  }, [rows]);

  useEffect(() => {
    const beat = async (): Promise<void> => {
      own.current ??= ownDeviceRow(strip.current, identity);
      if (own.current === null) {
        claiming.current ??= claimDeviceRow(db, identity, Date.now());
        own.current = await claiming.current;
        return;
      }
      await touchDevice(db, identity, own.current, Date.now());
    };
    const tick = (): void => void beat().catch(reportRefusal);
    tick();
    const timer = setInterval(tick, HEARTBEAT_MS);
    return () => clearInterval(timer);
  }, [db, identity]);
}

function Header({
  identity,
  db,
  status,
}: {
  readonly identity: TabIdentity;
  readonly db: ChatDatabase;
  readonly status: SyncStatus;
}): ReactNode {
  const syncing = status.outstandingPhases.length > 0;
  return (
    <header>
      <div className="title">
        {/* The span is the wordmark's one flourish, `db` in the accent. It
            leaves `textContent` as "weftdb", which is what a screen reader and
            the tests both read. */}
        <h1>
          weft<span>db</span>
        </h1>
        <p>
          Open this page in a second tab. Each tab is a separate device in the same room, and a message posted in one
          arrives in the other.
        </p>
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
        {/* Syncing turns over several times a second while messages land, so
            it shares a chip with the connection. `.connection` reserves the
            width of the longest of the three words, so the row's width does
            not move either. */}
        <span
          className="badge connection"
          title={
            status.sessionEstablished
              ? "This tab has a session with the relay, which tells it when the room moves."
              : "No session yet, so this tab has nothing to sync against."
          }
        >
          {syncing ? "syncing…" : status.sessionEstablished ? "live" : "connecting"}
        </span>
        <span className="badge">cursor {status.cursor}</span>
        {status.pendingIntentCount > 0 ? <span className="badge warn">{status.pendingIntentCount} unsent</span> : null}
        {/* §5.5. Settled by the relay, and this device has not pulled far
            enough to show it. Naming the window keeps "sent" from claiming
            more than the protocol supports. */}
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
  missing_row: "the row it writes to is not on this device any more.",
  inbox: "this device changed writer while the write was unresolved, and it was set aside instead of resent.",
  retry_exhausted: "the write was rebased onto the relay's version repeatedly and still did not fit.",
  lineage_uncertain: "this device cannot prove which writer the write belonged to.",
  writer_diverged: "two copies of this database wrote under one writer, so it cannot be replayed safely.",
};

/**
 * §3.15 asks a question the machine cannot answer, so the panel shows both
 * costs and offers both answers. There is no resolve-everything button,
 * because recovering may repeat work that already ran and discarding may lose
 * work that never did.
 */
function Quarantine({ db, count }: { readonly db: ChatDatabase; readonly count: number }): ReactNode {
  const [entries, setEntries] = useState<Awaited<ReturnType<ChatDatabase["quarantine"]["list"]>>>([]);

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

/**
 * Who else is in the room. Each tab rewrites one device row every few seconds,
 * and a row whose last heartbeat is older than the window reads as gone. A
 * device record is a current value, and only its newest writer is interesting.
 */
function Presence({ devices }: { readonly devices: readonly DeviceView[] }): ReactNode {
  if (devices.length === 0) return null;

  return (
    <section className="presence">
      <h2>Devices</h2>
      <ul>
        {devices.map((device) => (
          <li key={device.device_id} className={device.here ? "badge here" : "badge gone"}>
            {device.label}
            {device.self ? " (this tab)" : ""}
          </li>
        ))}
      </ul>
    </section>
  );
}

function Log({ messages }: { readonly messages: readonly MessageView[] }): ReactNode {
  const log = useRef<HTMLOListElement>(null);

  // A message arriving from another tab is only useful once it is on screen,
  // and the newest one sits at the bottom. Scrolling the log leaves the
  // composer where it is.
  useEffect(() => {
    const element = log.current;
    if (element === null) return;
    element.scrollTop = element.scrollHeight;
  }, [messages.length]);

  return (
    <ol className="log" ref={log}>
      {messages.map((message) => (
        <Message key={String(message.rowUid)} message={message} />
      ))}
      {messages.length === 0 ? (
        <li className="empty">No messages yet. Say something, then open a second tab.</li>
      ) : null}
    </ol>
  );
}

function Message({ message }: { readonly message: MessageView }): ReactNode {
  const at = new Date(message.created);
  return (
    <li className={message.mine ? "message mine" : "message"}>
      <div className="meta">
        <span className="who">{message.author}</span>
        <time dateTime={at.toISOString()}>{clockTime(message.created)}</time>
        {message.dirty ? <span className="badge warn small">unsent</span> : null}
      </div>
      <p className="body">{message.body}</p>
    </li>
  );
}

function Composer({ db, identity }: { readonly db: ChatDatabase; readonly identity: TabIdentity }): ReactNode {
  const [body, setBody] = useState("");
  const send = (): void => {
    if (body.trim() === "") return;
    const posted = sendMessage(db, identity, body, Date.now());
    setBody("");
    void posted.catch(reportRefusal);
  };

  return (
    <div className="composer">
      <input
        value={body}
        placeholder="Message this room"
        aria-label="Message"
        onChange={(event) => setBody(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") send();
        }}
      />
      <button type="button" className="primary" onClick={send}>
        Send
      </button>
    </div>
  );
}

/**
 * The guide is a modal because it is read once at the start and is then in the
 * way of what it describes. `<dialog>` supplies Escape, the focus trap and the
 * inert backdrop natively, so none of it needs reimplementing.
 */
function Guide(): ReactNode {
  const dialog = useRef<HTMLDialogElement>(null);

  /**
   * `close()` takes the dialog out of the top layer immediately, so it has to
   * be held open for as long as the stylesheet's closing animation. The marker
   * is set with `setAttribute`, because a class held in React state would be
   * reconciled away by the next store update, which lands often here, and the
   * dialog would blink out mid-animation. The close runs off a timer, because
   * an animation that never fires must not leave a modal stuck over the page.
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
      {/* The dialog is a sibling of the trigger. Nesting it inside the
          trigger's wrapper would let `.guide-open button` reach the dialog's
          own button and repaint it. */}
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
        // "outside" is measured against the bounding box, and the dialog's own
        // padding is inside that box too.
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
          <strong>Open a second tab.</strong> It is a second device with its own writer and its own outbox. Post in one
          and it appears in the other.
        </li>
        <li>
          <strong>Watch the devices strip.</strong> Close a tab and its chip goes quiet within 15 seconds, because its
          heartbeat stops arriving.
        </li>
        <li>
          <strong>Go offline in one tab.</strong> Keep posting. The messages queue and the unsent count climbs. Come
          back online and they drain in order.
        </li>
        <li>
          <strong>Post from both tabs while both are offline.</strong> Every message survives. Append-class rows are
          written once, so two devices writing at the same moment produce two rows instead of one overwriting the other.
        </li>
        <li>
          <strong>Reload.</strong> This device's database is the application's state, not a cache of the relay's, so
          unsent messages are still there afterwards.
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
 * something, so the confirmation is the label. A first click arms it and a
 * second performs it. Arming lapses, which keeps a click made and forgotten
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

/**
 * A write from an event handler that nobody awaits. §7.13 makes the local
 * write durable before the promise settles, so a refusal is the one outcome
 * left worth reporting.
 */
function reportRefusal(error: unknown): void {
  if (error instanceof MutationError) console.warn("not authored:", error.refusal.kind);
  else throw error;
}

/** `HH:MM` in the reader's own zone, from the epoch stamp the row was written with. */
function clockTime(created: number): string {
  const at = new Date(created);
  if (Number.isNaN(at.getTime())) return "";
  return at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}
