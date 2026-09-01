/**
 * Minimal browser app that imports only the published entry points.
 * A deep import into `client/…` here is a gap in `client/index.ts`.
 * Playwright specs drive `e2e/playwright/fixture/`.
 */

import { sharedWorker, MutationError, type RowUid, type ScopeId, type SyncHealth } from "../../client/index.ts";
import { configureClient } from "./generated/client.ts";

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

// The worker owns the transport; this page talks only to the SharedWorker.
export async function start(scopeId: ScopeId, token: () => string | null) {
  // SharedWorker only: in-process SQLite is one runtime per tab over the same
  // IndexedDB, so a second tab would not see the first's writes.
  const storage = sharedWorker({ url: new URL("./worker.ts", import.meta.url) });

  const client = configureClient({ storage });

  const db = await client.open(scopeId, {
    credential: token,
    onError: (error) => console.error("weft", error),
  });

  await db.start();
  return db;
}

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

export async function addNote(db: Awaited<ReturnType<typeof start>>) {
  // `pinned` is set; omitted `body`/`archivedAt` are §2.10-absent, and §4.6
  // treats the first arrival as their first present version.
  try {
    const created = await db.create("notes", { title: "New note", pinned: false });
    if (created.held) {
      // §2.12: saved and visible; only the protocol attempt waits. `rowUid` is
      // null only under writer migration, where the UI must use the handle until authoring.
      console.info("saved, awaiting authoring:", created.handle.logicalIntentId);
    }
    return created.rowUid;
  } catch (error) {
    if (error instanceof MutationError) {
      console.warn("not authored:", error.refusal.kind);
      return null;
    }
    throw error;
  }
}

/** §4.5/§4.7. One field of one live row; the merge mode follows the schema. */
export async function rename(db: Awaited<ReturnType<typeof start>>, rowUid: RowUid, title: string) {
  try {
    await db.set("notes", rowUid, "title", title);
  } catch (error) {
    if (error instanceof MutationError) console.warn("not authored:", error.refusal.kind);
    else throw error;
  }
}

/** §4.11/§4.12. A pure LWW liveness write with no precondition, by construction. */
export async function archive(db: Awaited<ReturnType<typeof start>>, rowUid: RowUid) {
  try {
    await db.delete("notes", rowUid);
  } catch (error) {
    if (error instanceof MutationError) console.warn("not authored:", error.refusal.kind);
    else throw error;
  }
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

export function renderStatus(db: Awaited<ReturnType<typeof start>>) {
  const paint = (health: SyncHealth) => {
    switch (health.kind) {
      case "attention":
        return `needs attention: ${health.reasons.join(", ")}`;
      case "offline":
        return `offline, ${health.pendingIntentCount} unsent`;
      case "syncing":
        return "syncing…";
      case "idle":
        return "up to date";
      case "stopped":
        return "stopped";
    }
  };

  paint(db.health());
  return db.observeStatus(() => paint(db.health()));
}

/**
 * Always-visible unsent count. `renderStatus` only shows it while offline;
 * `db.create()` resolving is the local §7.13 commit. The promise does
 * not wait for push acceptance.
 */
export function renderPending(db: Awaited<ReturnType<typeof start>>, el: HTMLElement) {
  const paint = () => {
    el.textContent = String(db.status().pendingIntentCount);
  };
  paint();
  return db.observeStatus(paint);
}

/** §7.11 / §3.16 conflict inbox: render it; logging would hide stranded work. */
export function renderQuarantine(db: Awaited<ReturnType<typeof start>>, listEl: HTMLElement, countEl: HTMLElement) {
  return db.quarantine.subscribe((entries) => {
    countEl.textContent = String(entries.length);
    listEl.replaceChildren(
      ...entries.map((entry) => {
        const li = document.createElement("li");
        li.dataset["testid"] = "quarantine-entry";
        li.dataset["id"] = entry.id;

        const summary = document.createElement("span");
        summary.dataset["testid"] = "quarantine-reason";
        summary.textContent = entry.intent.reason;
        li.append(summary);

        // §3.15 cannot say whether it ran; show both costs. Disabling
        // one button would hide a risk the protocol cannot settle.
        if (entry.undecidable) {
          const risk = document.createElement("span");
          risk.dataset["testid"] = "quarantine-undecidable";
          risk.textContent = `recovering: ${entry.risk.recoverRisk}; discarding: ${entry.risk.discardRisk}`;
          li.append(risk);
        }

        if (entry.recoverable) {
          const recover = document.createElement("button");
          recover.textContent = "recover";
          recover.dataset["testid"] = "quarantine-recover";
          recover.addEventListener("click", () => void resolve(db, entry.id, true));
          li.append(recover);
        }

        const discard = document.createElement("button");
        discard.textContent = "discard";
        discard.dataset["testid"] = "quarantine-discard";
        discard.addEventListener("click", () => void resolve(db, entry.id, false));
        li.append(discard);

        return li;
      }),
    );
  });
}

export async function resolve(db: Awaited<ReturnType<typeof start>>, id: string, keep: boolean) {
  if (keep) await db.quarantine.recover(id);
  else await db.quarantine.discard(id);
}

// ---------------------------------------------------------------------------
// Teardown
// ---------------------------------------------------------------------------

export async function stop(db: Awaited<ReturnType<typeof start>>) {
  await db.close();
}
