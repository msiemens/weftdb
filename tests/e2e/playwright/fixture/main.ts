/**
 * Playwright fixture app. Imports only the published entry points; a missing
 * export is a gap in `client/index.ts`. Exercises both storage arrangements.
 *
 * `?storage=` has no default. `page.routeWebSocket` sees only page-owned
 * sockets, so transport-level specs use `page`; everything else uses
 * `shared-worker`. `page` is fixture infrastructure.
 */

import {
  browserSqlite,
  configureClient,
  hasConflictMarkers,
  MutationError,
  sharedWorker,
  websocket,
  type RowUid,
  type ScopeId,
  type SyncHealth,
  type WeftDatabase,
} from "../../../../packages/weftdb/src/client/index.ts";
import { buildSchemaDescriptor } from "../../../../packages/weftdb/src/schema.ts";
import { RELAY_URL, TOKEN, readConfig, workerUrl, type FixtureConfig } from "./config.ts";
import type { AppSchema } from "./generated/client.ts";
import { watchNotes } from "./generated/hooks.ts";
import { schema } from "./schema.ts";

type Db = WeftDatabase<AppSchema>;

const statusEl = document.querySelector<HTMLElement>("#status");
const arrangementEl = document.querySelector<HTMLElement>("#arrangement");
const pendingEl = document.querySelector<HTMLElement>("#pending");
const settledEl = document.querySelector<HTMLElement>("#settled");
const addEl = document.querySelector<HTMLButtonElement>("#add");
const notesEl = document.querySelector<HTMLElement>("#notes");
const quarantineEl = document.querySelector<HTMLElement>("#quarantine");
const quarantineCountEl = document.querySelector<HTMLElement>("#quarantine-count");

// ---------------------------------------------------------------------------
// Opening
// ---------------------------------------------------------------------------

async function open(config: FixtureConfig): Promise<Db> {
  const storage =
    config.storage === "shared-worker"
      ? // Worker owns transport and runtime; relay URL / retry limit go in its URL.
        sharedWorker({ url: workerUrl(config) })
      : // Page-owned socket so `routeWebSocket` can intercept. Unset `name`
        // gives each `(namespace, scopeId)` its own database.
        browserSqlite({ definition: schema, relay: websocket({ url: RELAY_URL }) });

  // Root `configureClient`, because the generated wrapper cannot pass
  // `clientRetryLimit` (`?retryLimit=`). Shared-worker never calls this
  // `schema` callback (the worker builds the descriptor); `ClientConfig`
  // still requires one.
  const client = configureClient<AppSchema>({
    storage,
    schema: (scopeId: ScopeId) =>
      buildSchemaDescriptor(schema, {
        scopeId,
        ...(config.retryLimit === undefined ? {} : { clientRetryLimit: config.retryLimit }),
      }),
  });

  const db = await client.open(config.scopeId, {
    credential: () => TOKEN,
    debug: true,
    onError: (error) => {
      console.error("weft", error);
    },
  });

  await db.start();
  return db;
}

// ---------------------------------------------------------------------------
// The settled-mutation counter
// ---------------------------------------------------------------------------

/**
 * `rename`/`archive` fire from `blur`/`click` and cannot be awaited. Specs
 * that reload immediately after would race the write; this DOM counter is
 * what they wait on (`toHaveText`). A console event armed before the
 * click can miss the write.
 */
let settled = 0;
function markSettled(el: HTMLElement): void {
  settled += 1;
  el.textContent = String(settled);
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function healthText(health: SyncHealth, db: Db): string {
  switch (health.kind) {
    case "attention":
      return `needs attention: ${health.reasons.join(", ")}`;
    case "offline":
      return `offline, ${String(db.status().pendingIntentCount)} unsent`;
    default:
      return health.kind;
  }
}

function renderQuarantine(db: Db, listEl: HTMLElement, countEl: HTMLElement) {
  return db.quarantine.subscribe((entries) => {
    countEl.textContent = String(entries.length);
    listEl.replaceChildren(
      ...entries.map((entry) => {
        const li = document.createElement("li");
        li.dataset["testid"] = "quarantine-entry";
        li.dataset["id"] = entry.id;

        const reason = document.createElement("span");
        reason.dataset["testid"] = "quarantine-reason";
        reason.textContent = entry.intent.reason;
        li.append(reason);

        // §3.15 cannot say whether it ran; show both costs (`quarantine.spec.ts`).
        if (entry.undecidable) {
          const risk = document.createElement("span");
          risk.dataset["testid"] = "quarantine-undecidable";
          risk.textContent = `recovering: ${entry.risk.recoverRisk}; discarding: ${entry.risk.discardRisk}`;
          li.append(risk);
        }

        // §3.16: recover only for material `isRecoverable` accepts.
        if (entry.recoverable) {
          const recover = document.createElement("button");
          recover.textContent = "recover";
          recover.dataset["testid"] = "quarantine-recover";
          recover.addEventListener("click", () => void db.quarantine.recover(entry.id));
          li.append(recover);
        }

        const discard = document.createElement("button");
        discard.textContent = "discard";
        discard.dataset["testid"] = "quarantine-discard";
        discard.addEventListener("click", () => void db.quarantine.discard(entry.id));
        li.append(discard);

        return li;
      }),
    );
  });
}

function renderNotes(db: Db, notesEl: HTMLElement, settledEl: HTMLElement) {
  // Generated store is `useSyncExternalStore`-shaped; drive it by hand here.
  const notes = watchNotes(db.query);

  const paint = () => {
    notesEl.replaceChildren(
      ...notes.getSnapshot().map((note) => {
        const li = document.createElement("li");
        li.dataset["testid"] = "note";
        li.dataset["rowuid"] = String(note.rowUid);

        const title = document.createElement("input");
        title.value = note.title;
        title.dataset["testid"] = "note-title";
        // Commit on blur. Each `set` is its own §7.13 transaction.
        title.addEventListener("blur", () => {
          if (title.value === note.title) return;
          void rename(db, note.rowUid, title.value).then(() => markSettled(settledEl));
        });

        const body = document.createElement("textarea");
        body.value = note.body;
        body.dataset["testid"] = "note-body";
        body.rows = 2;
        // §4.7: `body` is `diff3`, so a concurrent edit to it merges.
        body.addEventListener("blur", () => {
          if (body.value === note.body) return;
          void setBody(db, note.rowUid, body.value).then(() => markSettled(settledEl));
        });

        const remove = document.createElement("button");
        remove.textContent = "archive";
        remove.dataset["testid"] = "note-archive";
        remove.addEventListener("click", () => {
          void archive(db, note.rowUid).then(() => markSettled(settledEl));
        });

        li.append(title, body, remove);

        if (hasConflictMarkers(note.body)) {
          const conflict = document.createElement("span");
          conflict.dataset["testid"] = "note-conflict";
          conflict.textContent = "conflict";
          li.append(conflict);
        }

        return li;
      }),
    );
  };

  notes.subscribe(paint);
  paint();
}

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

async function addNote(db: Db): Promise<void> {
  // `pinned` set; omitted `body`/`archivedAt` are §2.10-absent. §4.6 treats
  // the first arrival as their first present version.
  try {
    await db.create("notes", { title: "New note", pinned: false });
  } catch (error) {
    if (error instanceof MutationError) console.warn("not authored:", error.refusal.kind);
    else throw error;
  }
}

/** §4.5/§4.7. One field of one live row; the merge mode follows the schema. */
async function rename(db: Db, rowUid: RowUid, title: string): Promise<void> {
  try {
    await db.set("notes", rowUid, "title", title);
  } catch (error) {
    if (error instanceof MutationError) console.warn("not authored:", error.refusal.kind);
    else throw error;
  }
}

/** §4.7. `body` is `diff3`, so a concurrent write to it merges. */
async function setBody(db: Db, rowUid: RowUid, body: string): Promise<void> {
  try {
    await db.set("notes", rowUid, "body", body);
  } catch (error) {
    if (error instanceof MutationError) console.warn("not authored:", error.refusal.kind);
    else throw error;
  }
}

/** §4.11/§4.12. A pure LWW liveness write with no precondition, by construction. */
async function archive(db: Db, rowUid: RowUid): Promise<void> {
  try {
    await db.delete("notes", rowUid);
  } catch (error) {
    if (error instanceof MutationError) console.warn("not authored:", error.refusal.kind);
    else throw error;
  }
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  if (
    statusEl === null ||
    arrangementEl === null ||
    pendingEl === null ||
    settledEl === null ||
    addEl === null ||
    notesEl === null ||
    quarantineEl === null ||
    quarantineCountEl === null
  ) {
    throw new Error("fixture: index.html is missing a hook element");
  }

  let config: FixtureConfig;
  try {
    config = readConfig(window.location.search);
  } catch (error) {
    // Surface the error: a missing `?storage=` should fail on readable text.
    statusEl.textContent = error instanceof Error ? error.message : String(error);
    throw error;
  }
  arrangementEl.textContent = config.storage;

  const db = await open(config);

  if (db.debug !== undefined) {
    (window as unknown as { weftDebug?: typeof db.debug }).weftDebug = db.debug;
  }

  const paintStatus = () => {
    statusEl.textContent = healthText(db.health(), db);
    pendingEl.textContent = String(db.status().pendingIntentCount);
  };
  paintStatus();
  db.observeStatus(paintStatus);

  renderQuarantine(db, quarantineEl, quarantineCountEl);
  renderNotes(db, notesEl, settledEl);

  addEl.addEventListener("click", () => {
    void addNote(db).then(() => markSettled(settledEl));
  });

  // `pagehide` must not block.
  addEventListener("pagehide", () => void db.close());

  // HMR replaces this module without unloading the page. Without dispose, the
  // next `open()` is a second client on the same writer; §3.13 classifies the
  // old client's intent `historically_ambiguous`. Playwright never HMR's; this
  // is for manual debugging.
  const hot = (import.meta as { hot?: { dispose(cb: () => void): void } }).hot;
  hot?.dispose(() => void db.close());
}

void main();
