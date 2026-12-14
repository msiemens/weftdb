/**
 * The page. Everything protocol-shaped lives in `app.ts`; this is DOM.
 */

import type { ScopeId } from "../../client/index.ts";
import { addNote, archive, renderPending, renderQuarantine, rename, renderStatus, start } from "./app.ts";
import { watchNotes } from "./generated/hooks.ts";

const statusEl = document.querySelector<HTMLElement>("#status");
const pendingEl = document.querySelector<HTMLElement>("#pending");
const addEl = document.querySelector<HTMLButtonElement>("#add");
const notesEl = document.querySelector<HTMLElement>("#notes");
const quarantineEl = document.querySelector<HTMLElement>("#quarantine");
const quarantineCountEl = document.querySelector<HTMLElement>("#quarantine-count");

async function main() {
  if (
    statusEl === null ||
    pendingEl === null ||
    addEl === null ||
    notesEl === null ||
    quarantineEl === null ||
    quarantineCountEl === null
  ) {
    return;
  }

  // Matches `pnpm example:relay`'s `WEFT_TOKENS` for this token.
  const scopeId = "example-scope" as ScopeId;

  const db = await start(
    scopeId,
    // Demo token; a real app returns its sign-in result or `null`. §1.4
    // tolerates a client that never reaches a relay.
    () => "dev-token",
  );

  const paint = () => {
    const health = db.health();
    statusEl.textContent =
      health.kind === "attention"
        ? `needs attention: ${health.reasons.join(", ")}`
        : health.kind === "offline"
          ? `offline, ${db.status().pendingIntentCount} unsent`
          : health.kind;
  };

  paint();
  db.observeStatus(paint);
  renderStatus(db);
  renderPending(db, pendingEl);
  renderQuarantine(db, quarantineEl, quarantineCountEl);

  // Generated store is `useSyncExternalStore`-shaped; drive it by hand here.
  const notes = watchNotes(db.query);
  const paintNotes = () => {
    notesEl.replaceChildren(
      ...(notes.getSnapshot() ?? []).map((note) => {
        const li = document.createElement("li");
        li.dataset["testid"] = "note";
        li.dataset["rowuid"] = String(note.rowUid);

        const title = document.createElement("input");
        title.value = note.title;
        title.dataset["testid"] = "note-title";
        // Commit on blur. Each `set` is its own §7.13 transaction.
        title.addEventListener("blur", () => {
          if (title.value !== note.title) void rename(db, note.rowUid, title.value);
        });

        const remove = document.createElement("button");
        remove.textContent = "archive";
        remove.dataset["testid"] = "note-archive";
        remove.addEventListener("click", () => void archive(db, note.rowUid));

        li.append(title, remove);
        return li;
      }),
    );
  };
  notes.subscribe(paintNotes);
  paintNotes();

  // Status only: the list repaints from its subscription. Painting it here
  // would race the cache and show a stale row.
  addEl.addEventListener("click", () => {
    void addNote(db).then(paint);
  });

  // `pagehide` must not block.
  addEventListener("pagehide", () => void db.close());

  // HMR replaces this module without unloading the page. Without dispose, the
  // next `start()` is a second client on the same writer; its handshake takes
  // a fresh fence and §3.13 classifies the old client's intent
  // `historically_ambiguous` (§3.15 forbids auto-resolving that).
  const hot = (import.meta as { hot?: { dispose(cb: () => void): void } }).hot;
  hot?.dispose(() => void db.close());
}

void main();
