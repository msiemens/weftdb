# Minimal browser example

Two terminals:

```sh
pnpm example:relay    # relay on ws://127.0.0.1:8787, in-memory, nothing persisted
pnpm example          # generates, then serves on http://localhost:5173
```

The relay is started with `WEFT_TOKENS=dev-token:dev-user:example-scope`, which is
the token `main.ts`/`worker.ts` present and the scope `app.ts` opens. All three
must match. The relay refuses an unknown token by closing the socket with 1008,
which the worker's console reports as `[weft] connection: relay rejected the
credential: ...`.

Without the relay the page still works: writes commit locally and queue, and the
status line reads `offline, N unsent`. §1.4 tolerates a client that never reaches
a relay, and this is what that looks like.

## One arrangement: the SharedWorker

Every tab naming this page shares ONE `SharedWorker`, ONE `ClientRuntime`, ONE
outbox. Open two tabs and each sees the other's writes.

This example does not offer the single-tab `browserSqlite` arrangement. A page
that owns the database directly makes a second tab a second runtime over the
same IndexedDB: nothing propagates between them, and with OPFS only one
connection may hold the write lock at all, so several such tabs do not work.
There is no reason for a browser _application_ to want that.

The connector still exists, and `client/connectors/browser.ts`'s own header says
who it is for. Test infrastructure is the caller that needs it.
Playwright's `page.routeWebSocket` intercepts sockets opened in the page's
context and cannot reach a `SharedWorker`'s, so a test that severs, holds or
forges relay traffic must run an arrangement where the PAGE owns the socket. The
browser suite's own fixture application (`e2e/playwright/fixture/`) offers both
behind a required `?storage=` switch for exactly that reason. This example is not
that fixture and includes none of its hooks.

## What is where

| file                     |                                                                                         |
| ------------------------ | --------------------------------------------------------------------------------------- |
| `schema.ts`              | the application's tables                                                                |
| `generate.ts`            | runs codegen; a real project runs this from its own build                               |
| `generated/`             | codegen output (`configureClient` bound to this schema, and the Kysely `Database` type) |
| `app.ts`                 | everything protocol-facing: open, mutate, status, quarantine, render notes              |
| `worker.ts`              | SharedWorker entry that calls `startWeftWorker` over a per-scope wa-sqlite executor     |
| `main.ts` + `index.html` | DOM                                                                                     |

Everything hand-written here imports from `../../client` and `../../schema` only,
with no deep imports at all. Generated code under `generated/` names
`../../../client/query` because `queryModule` is a required codegen option; that
is generated code's dependency. Hand-written application code does not
import that path.

## Findings from wiring this up

Two gaps surfaced by actually running the SharedWorker arrangement for the first
time. Both are documented in full where they were found, including the
files that own the bug:

- **`worker.ts`**: `startWeftWorker`'s `openOptions` (credential, error sink) is
  fixed for a database's whole lifetime by whichever tab asks first, and
  `client/worker/port.ts`'s wire protocol has no field for a credential at all,
  so a tab has no channel to hand the worker one. This example hardcodes the same
  dev token `main.ts` already presents; a real deployment needs its own answer
  (a cookie sent automatically with the WebSocket upgrade, most likely).
- **watching a table** (`main.ts`'s `watchNotes`): FIXED AT ITS SOURCE, recorded
  here because the shape of the bug is worth keeping. No single generated hook
  used to be reactive against both arrangements. The per-table hook never called
  `watch()` at all and read `WorkerMirror`'s cache, which starts empty and is
  populated only by `watch()`, so it rendered nothing, forever, with no error. The
  obvious alternative (`useWeftQuerySnapshot`, which does call `watch()`) was
  reactive over `WorkerMirror` only because the WORKER re-runs the query on
  every commit; the single-tab `RowCache` ran a watched query exactly ONCE, at
  registration, so the same fix regressed the other arrangement. A generated
  hook now watches its statement (`codegen/hooks.ts`) and `RowCache.apply`
  (`client/connectors/sqlite.ts`) keeps a watched result current, so ONE hook is
  correct in both.
