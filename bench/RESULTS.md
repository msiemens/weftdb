# weftdb benchmarks

Generated 2026-09-01T17:14:58.257Z by `pnpm bench`, in 291.2s.

| Machine  |                                  |
| -------- | -------------------------------- |
| CPU      | Apple M1 Max (10 logical cores)  |
| Memory   | 32.0 GiB                         |
| Platform | darwin arm64                     |
| Node     | v26.8.1 (V8 14.6.202.34-node.28) |

## Headline

| Measurement                                          |           Median |              p95 | Iterations | What is measured                                                                                                                                                                                                              |
| ---------------------------------------------------- | ---------------: | ---------------: | ---------: | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Local create (row with six fields)                   |        246 ops/s |        203 ops/s |         25 | 100 creates per sample into a fresh in-memory SQLite database with the transport offline; each create is one writer slot carrying 7 protocol ops, committed durably before it returns                                         |
| Local update, last-writer-wins field                 |         42 ops/s |         38 ops/s |         25 | 25 updates per sample across distinct rows of a 200-row offline device; each update is one writer slot and one durable commit                                                                                                 |
| Query 1,000 rows, unchanged (cached result)          |         0.395 ms |         0.833 ms |         25 | the subscription engine still filters and sorts every cached row before it can tell the result is unchanged                                                                                                                   |
| Run the list statement over 1,000 rows               |         0.433 ms |         0.461 ms |         25 | one compiled SELECT of every live row uid in rank order, executed against the client's own SQLite database                                                                                                                    |
| Edit visible on a second device, pushed by the relay |          3.68 ms |          7.52 ms |        200 | device B holds a socket, so §5.22 tells it the scope advanced and it pulls unasked at the library's default poll interval; timing ends when B's own domain columns hold the edit                                              |
| Edit visible on a second device over HTTP            |         29.41 ms |         38.57 ms |        200 | HTTP carries no relay-initiated notice and no public call forces a pull, so device B learns of the edit on its next poll; both devices poll every 25 ms here and the number therefore includes up to one poll of pure waiting |
| Push 700 ops over HTTP                               |      8,936 ops/s |      5,395 ops/s |         20 | one push of a 700-op transaction into a fresh in-memory scope over 127.0.0.1, timed until the client has settled the receipt                                                                                                  |
| Catch a device up on 700 records over HTTP           | 21,870 records/s | 18,450 records/s |         20 | a full session on an empty device: open, handshake, admit the relay's records, and materialize every one of them locally                                                                                                      |
| Apply a 1,000-row snapshot to an empty device        |           198 ms |           236 ms |         15 | a fresh in-memory database opens, handshakes, admits the relay's set replacement, and materializes every record into its own domain columns                                                                                   |
| Create one row with a 1,000-row database on disk     |           113 ms |           141 ms |         15 | the row op, its six field sets, the durable protocol state and the domain columns, committed together in one SQLite transaction (§7.13)                                                                                       |
| One edit with a 1,000-row database on disk           |           105 ms |           145 ms |         15 | a single field update on a database opened for this sample, so every statement it needs is prepared inside the measurement                                                                                                    |

## Methodology

Every case times its own critical section with `performance.now()`; whatever it takes to set the
case up — seeding a client, starting a relay, opening a database — happens outside that region and
is not counted. Each case runs a number of warmup samples that are measured and thrown away, then
the sampled iterations reported in the table.

`median` and `p95` are nearest-rank percentiles of the samples, with no interpolation, so both are
measurements that actually happened rather than an average of two that did. Where the unit is a
rate, the rate is derived from the duration distribution: `median` is the rate at the median
duration and **`p95` is the rate at the 95th-percentile — that is, the slowest — duration**. For a
rate, therefore, p95 is the pessimistic tail and is always the lower of the two numbers.

There is no benchmarking library here. The repository runs its client and relay storage on
`node:sqlite`, and a benchmark suite is not the place to add a dependency the library refuses; the
run must also work with no network access at all. What a library would have added over this
harness is adaptive sample counts and calibrated subtraction of its own overhead. Instead the
overhead is measured and published — see _Cost of one empty timed region_ under Harness. Every
duration reported elsewhere is orders of magnitude above it, so nothing here is the timer.

The suite is self-contained: no fixture the repository does not carry, and no network traffic that
leaves `127.0.0.1`. Relays are started on an ephemeral loopback port with keepalive and tombstone
GC turned off, so no timer of theirs can fire inside a timed region. Devices poll at the library
default of thirty seconds, so a reading device is driven by the relay's own advance notice or by an
explicit wake rather than by a poll landing mid-measurement. Cases that need a file on disk use one
under the OS temp directory, deleted when the group ends; the rest open SQLite in memory.

Sizes are sanity checks as much as data points: a case measured at 100, 400 and 1,000 rows is one
whose cost can be seen to scale with its input rather than with the harness.

Running the whole suite twice on this machine moves the typical median by about 5%. The cases whose
sample lasts only a millisecond or two — the smallest relay batches — move by more than that, and
their p95 says more about how the host scheduled the process than about the relay. Quote the median.

## What these numbers do not mean

- **Loopback is not the internet.** Every relay number here was taken over `127.0.0.1`, where a
  round trip costs tens of microseconds. Real devices are separated by tens of milliseconds of
  network that this suite cannot and does not measure. Read the sync numbers as _the cost weftdb
  adds to a round trip_, never as the round trip.
- **One relay process is not a cluster.** The relay measured here is a single Node process serving
  a single scope with no other traffic on it. Nothing here says what happens under concurrent load,
  across several scopes, or behind a load balancer — and the relay is documented as single-process:
  several sharing a database would need the scope advance to travel between them, which is not
  built.
- **In-memory is not durable.** Except in the Durable relay group, the relay keeps its state in
  memory. The durable numbers are the honest ones for a deployment that must survive a power cut,
  and they are much slower, because a push is committed with `synchronous = FULL` before it is
  acknowledged.
- **One machine, one process, one run.** These are medians from one process on the machine named
  above, with V8 warm and garbage collection left to itself. Another machine, another Node version
  or a laptop on battery will produce different numbers.
- **Byte sizes are uncompressed.** The snapshot size is the encoded response the relay sends, with
  every field value base64-tagged because it travels as canonical bytes. Nothing here measures
  transfer encoding, and a relay behind gzip or brotli would send considerably less.
- **Cost per mutation grows with the size of the database.** The client store keeps its durable
  protocol state as one JSON document and rewrites the whole document on every commit, so one
  create costs about 1 ms against an empty database, 22 ms against 200 rows and 360 ms against
  3,200. Every per-mutation number below is therefore a number _at that size_, and the sizes here
  stop at 1,000 rows because the suite would otherwise not finish. Read the size series, not one
  row of it.
- **A local write is a durable write.** §7.13 commits the domain change and its synchronization
  intent in one SQLite transaction, so there is no in-memory-only mutation path to measure. Every
  number under Local writes therefore includes a commit; what varies is whether that database is
  in memory or on disk.
- **A relay push is one transaction, not one op.** §3.8 gives a writer one open slot, so a device
  drains a backlog one transaction at a time. The relay-throughput cases put the whole batch in a
  single `transact`, which is the best case; a device that made the same edits as separate
  mutations pays a round trip for each.
- **The dataset is one shape.** Every row is a todo: six fields, an eight-line prose note, a string
  rank. A schema with wider rows, larger values or many collections will not match these numbers.
- **Convergence excludes startup.** The convergence clock starts at the first edit and stops when
  every device holds identical state; starting the relay and opening the devices is setup and is
  not in the number.
- **Convergence waits on notices.** Devices settle when the relay tells them the scope advanced and
  they pull, so a history needing one more exchange than the last costs a whole exchange more. That
  is why the convergence cases have a wider median-to-p95 spread than anything else here; it is the
  shape of the workload, not jitter.
- **A 100-op relay batch is too small to time well.** That sample is a millisecond or two, so a
  single scheduling hiccup on the host dominates its p95. It is published because the sizes
  together show how per-request overhead is amortised, not because its tail means anything.

## All results

### Harness

| Measurement                    |       Median |         p95 | Iterations | What is measured                                                                |
| ------------------------------ | -----------: | ----------: | ---------: | ------------------------------------------------------------------------------- |
| Cost of one empty timed region | 0.0000608 ms | 0.000111 ms |         25 | two performance.now() calls and a subtraction, averaged over 100,000 per sample |

### Local writes

| Measurement                                 |      Median |         p95 | Iterations | What is measured                                                                                                                                                                      |
| ------------------------------------------- | ----------: | ----------: | ---------: | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Local create (row with six fields)          |   246 ops/s |   203 ops/s |         25 | 100 creates per sample into a fresh in-memory SQLite database with the transport offline; each create is one writer slot carrying 7 protocol ops, committed durably before it returns |
| Local update, last-writer-wins field        |    42 ops/s |    38 ops/s |         25 | 25 updates per sample across distinct rows of a 200-row offline device; each update is one writer slot and one durable commit                                                         |
| Local update, diff3 prose field             |    34 ops/s |    29 ops/s |         25 | 25 updates per sample across distinct rows of a 200-row offline device; each update is one writer slot and one durable commit                                                         |
| Local update with 0 unsent intents queued   | 2,818 ops/s | 1,756 ops/s |         25 | 25 updates per sample to one field of one row, behind 0 unsettled local transactions on an offline device                                                                             |
| Local update with 25 unsent intents queued  | 2,281 ops/s | 1,470 ops/s |         25 | 25 updates per sample to one field of one row, behind 25 unsettled local transactions on an offline device                                                                            |
| Local update with 100 unsent intents queued |   943 ops/s |   512 ops/s |         25 | 25 updates per sample to one field of one row, behind 100 unsettled local transactions on an offline device                                                                           |

### Local reads

| Measurement                                 |    Median |       p95 | Iterations | What is measured                                                                                            |
| ------------------------------------------- | --------: | --------: | ---------: | ----------------------------------------------------------------------------------------------------------- |
| Query 100 rows, unchanged (cached result)   | 0.0473 ms | 0.0546 ms |         25 | the subscription engine still filters and sorts every cached row before it can tell the result is unchanged |
| Query 100 rows, cold engine                 | 0.0608 ms | 0.0834 ms |         25 | a fresh subscription engine per sample, so every row is filtered, sorted and materialized                   |
| Re-query 100 rows after one row changed     |  0.112 ms |  0.138 ms |         25 | the cached result no longer matches, so the engine rebuilds the result and computes the delta against it    |
| Run the list statement over 100 rows        | 0.0525 ms | 0.0695 ms |         25 | one compiled SELECT of every live row uid in rank order, executed against the client's own SQLite database  |
| Query 400 rows, unchanged (cached result)   |  0.122 ms |  0.327 ms |         25 | the subscription engine still filters and sorts every cached row before it can tell the result is unchanged |
| Query 400 rows, cold engine                 |  0.258 ms |   2.78 ms |         25 | a fresh subscription engine per sample, so every row is filtered, sorted and materialized                   |
| Re-query 400 rows after one row changed     |  0.512 ms |  0.564 ms |         25 | the cached result no longer matches, so the engine rebuilds the result and computes the delta against it    |
| Run the list statement over 400 rows        |  0.176 ms |  0.188 ms |         25 | one compiled SELECT of every live row uid in rank order, executed against the client's own SQLite database  |
| Query 1,000 rows, unchanged (cached result) |  0.395 ms |  0.833 ms |         25 | the subscription engine still filters and sorts every cached row before it can tell the result is unchanged |
| Query 1,000 rows, cold engine               |  0.526 ms |   6.57 ms |         25 | a fresh subscription engine per sample, so every row is filtered, sorted and materialized                   |
| Re-query 1,000 rows after one row changed   |   1.04 ms |   1.69 ms |         25 | the cached result no longer matches, so the engine rebuilds the result and computes the delta against it    |
| Run the list statement over 1,000 rows      |  0.433 ms |  0.461 ms |         25 | one compiled SELECT of every live row uid in rank order, executed against the client's own SQLite database  |

### Merge

| Measurement                                    |        Median |           p95 | Iterations | What is measured                                                                                                                                                    |
| ---------------------------------------------- | ------------: | ------------: | ---------: | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| diff3 prose merge, disjoint edits              | 303,800 ops/s |  81,030 ops/s |         25 | 20-line document, one line changed on each side, 2000 merges per sample                                                                                             |
| diff3 prose merge, conflicting edits           | 318,700 ops/s | 109,000 ops/s |         25 | 20-line document, one line changed on each side, 2000 merges per sample                                                                                             |
| Last-writer-wins field write through the relay |  75,290 ops/s |  34,370 ops/s |         20 | 500 ordered writes to one register in one attempt, pushed to an in-process relay and timed until the client has settled the receipt; no serialization and no socket |

### Snapshot

| Measurement                                   |      Median |         p95 | Iterations | What is measured                                                                                                                                                        |
| --------------------------------------------- | ----------: | ----------: | ---------: | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Build a snapshot of 100 rows                  |   0.0466 ms |   0.0818 ms |         15 | one §5.13 snapshot request answered from the in-memory relay store, with no transport under it; the relay holds one scope, so the scan and the answer are the same size |
| Encode a 100-row snapshot for the wire        |     1.01 ms |     3.11 ms |         15 | every field value is `CanonicalBytes`, so encoding base64s each one before the whole response is stringified                                                            |
| Digest a 100-row snapshot body                |     1.13 ms |     2.77 ms |         15 | SHA-256 in portable TypeScript, so that a browser client and a Node relay agree without either taking a dependency                                                      |
| Apply a 100-row snapshot to an empty device   |    20.33 ms |    40.91 ms |         15 | a fresh in-memory database opens, handshakes, admits the relay's set replacement, and materializes every record into its own domain columns                             |
| Snapshot response for 100 rows                |   197,700 B |   197,700 B |          1 | the encoded §5.13 response, uncompressed; 7 records per row, each field value base64-tagged                                                                             |
| Build a snapshot of 400 rows                  |    0.431 ms |     3.17 ms |         15 | one §5.13 snapshot request answered from the in-memory relay store, with no transport under it; the relay holds one scope, so the scan and the answer are the same size |
| Encode a 400-row snapshot for the wire        |     4.21 ms |    12.98 ms |         15 | every field value is `CanonicalBytes`, so encoding base64s each one before the whole response is stringified                                                            |
| Digest a 400-row snapshot body                |     4.64 ms |    10.42 ms |         15 | SHA-256 in portable TypeScript, so that a browser client and a Node relay agree without either taking a dependency                                                      |
| Apply a 400-row snapshot to an empty device   |    61.16 ms |    79.13 ms |         15 | a fresh in-memory database opens, handshakes, admits the relay's set replacement, and materializes every record into its own domain columns                             |
| Snapshot response for 400 rows                |   799,800 B |   799,800 B |          1 | the encoded §5.13 response, uncompressed; 7 records per row, each field value base64-tagged                                                                             |
| Build a snapshot of 1,000 rows                |     1.43 ms |    22.61 ms |         15 | one §5.13 snapshot request answered from the in-memory relay store, with no transport under it; the relay holds one scope, so the scan and the answer are the same size |
| Encode a 1,000-row snapshot for the wire      |    13.16 ms |    27.04 ms |         15 | every field value is `CanonicalBytes`, so encoding base64s each one before the whole response is stringified                                                            |
| Digest a 1,000-row snapshot body              |    11.64 ms |    19.16 ms |         15 | SHA-256 in portable TypeScript, so that a browser client and a Node relay agree without either taking a dependency                                                      |
| Apply a 1,000-row snapshot to an empty device |      198 ms |      236 ms |         15 | a fresh in-memory database opens, handshakes, admits the relay's set replacement, and materializes every record into its own domain columns                             |
| Snapshot response for 1,000 rows              | 2,005,000 B | 2,005,000 B |          1 | the encoded §5.13 response, uncompressed; 7 records per row, each field value base64-tagged                                                                             |

### Persistence

| Measurement                                      |   Median |      p95 | Iterations | What is measured                                                                                                                                              |
| ------------------------------------------------ | -------: | -------: | ---------: | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Create one row with a 100-row database on disk   |  8.43 ms | 21.96 ms |         15 | the row op, its six field sets, the durable protocol state and the domain columns, committed together in one SQLite transaction (§7.13)                       |
| One edit with a 100-row database on disk         |  9.79 ms | 25.92 ms |         15 | a single field update on a database opened for this sample, so every statement it needs is prepared inside the measurement                                    |
| Hydrate a 100-row client from SQLite             |  2.68 ms |  4.83 ms |         15 | every shadow record and overlay key is read back out of the four tables the client store keeps them in, and every pending transaction out of its document row |
| Create one row with a 400-row database on disk   | 40.47 ms | 70.41 ms |         15 | the row op, its six field sets, the durable protocol state and the domain columns, committed together in one SQLite transaction (§7.13)                       |
| One edit with a 400-row database on disk         | 42.34 ms | 57.71 ms |         15 | a single field update on a database opened for this sample, so every statement it needs is prepared inside the measurement                                    |
| Hydrate a 400-row client from SQLite             | 11.88 ms | 21.76 ms |         15 | every shadow record and overlay key is read back out of the four tables the client store keeps them in, and every pending transaction out of its document row |
| Create one row with a 1,000-row database on disk |   113 ms |   141 ms |         15 | the row op, its six field sets, the durable protocol state and the domain columns, committed together in one SQLite transaction (§7.13)                       |
| One edit with a 1,000-row database on disk       |   105 ms |   145 ms |         15 | a single field update on a database opened for this sample, so every statement it needs is prepared inside the measurement                                    |
| Hydrate a 1,000-row client from SQLite           | 42.26 ms |   106 ms |         15 | every shadow record and overlay key is read back out of the four tables the client store keeps them in, and every pending transaction out of its document row |

### Worker boundary

| Measurement                                                      |     Median |        p95 | Iterations | What is measured                                                                                                                                                                                                                                                                                                                                  |
| ---------------------------------------------------------------- | ---------: | ---------: | ---------: | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Request/response over a MessageChannel, empty answer             | 0.00413 ms | 0.00492 ms |        200 | one WorkerRequest out and one response back with a null value, both ports on this thread; Node's structured clone and worker scheduling are not a browser's, so this is a control for the browser harness rather than a prediction of what a tab pays                                                                                             |
| Request/response over a MessageChannel, 1-row answer             |  0.0211 ms |  0.0249 ms |        200 | the same hop, answered with the WorkerWatchResult a registered query returns, carrying 1 decoded six-field todo row; the difference from the empty case is the structured clone; Node's structured clone and worker scheduling are not a browser's, so this is a control for the browser harness rather than a prediction of what a tab pays      |
| Request/response over a MessageChannel, 100-row answer           |   0.114 ms |   0.126 ms |        200 | the same hop, answered with the WorkerWatchResult a registered query returns, carrying 100 decoded six-field todo rows; the difference from the empty case is the structured clone; Node's structured clone and worker scheduling are not a browser's, so this is a control for the browser harness rather than a prediction of what a tab pays   |
| Request/response to a real worker thread, empty answer           |  0.0317 ms |  0.0571 ms |        200 | a node:worker_threads Worker echoes an empty response, so the number is the thread hop and not the query; Node's structured clone and worker scheduling are not a browser's, so this is a control for the browser harness rather than a prediction of what a tab pays                                                                             |
| Request/response from a tab that was handed a port to the worker |  0.0314 ms |  0.0883 ms |        200 | a second tab's own MessagePort into the one worker thread, transferred to it through the broker; compare with boundary.worker.empty, which is what the tab that made the worker pays; Node's structured clone and worker scheduling are not a browser's, so this is a control for the browser harness rather than a prediction of what a tab pays |
| One mutation committed to SQLite, 100-row database               |    6.58 ms |   20.09 ms |         15 | the database is opened once and stays open across samples, so this is the steady-state per-mutation commit rather than the cold open persist.edit measures                                                                                                                                                                                        |
| One mutation committed to SQLite, 400-row database               |   36.31 ms |   58.27 ms |         15 | the database is opened once and stays open across samples, so this is the steady-state per-mutation commit rather than the cold open persist.edit measures                                                                                                                                                                                        |
| One mutation committed to SQLite, 1,000-row database             |   82.35 ms |     103 ms |         15 | the database is opened once and stays open across samples, so this is the steady-state per-mutation commit rather than the cold open persist.edit measures                                                                                                                                                                                        |

### Sync round trip

| Measurement                                          |   Median |      p95 | Iterations | What is measured                                                                                                                                                                                                              |
| ---------------------------------------------------- | -------: | -------: | ---------: | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Edit visible on a second device, in process          |  4.55 ms |  7.93 ms |        200 | both devices share a heap and call the relay runtime directly, with no serialization and no socket; device B is told the scope advanced and pulls, the same §5.22 path a subscribed browser tab takes                         |
| One HTTP request to the relay (handshake)            |  3.18 ms |  5.13 ms |        200 | a single POST of a handshake envelope over 127.0.0.1, answered by the in-memory relay on a connection the pool already holds open                                                                                             |
| Edit visible on a second device over HTTP            | 29.41 ms | 38.57 ms |        200 | HTTP carries no relay-initiated notice and no public call forces a pull, so device B learns of the edit on its next poll; both devices poll every 25 ms here and the number therefore includes up to one poll of pure waiting |
| One WebSocket request to the relay (handshake)       | 0.178 ms | 0.344 ms |        200 | the same handshake over an already-open socket, so no connection is set up per request                                                                                                                                        |
| Edit visible on a second device, pushed by the relay |  3.68 ms |  7.52 ms |        200 | device B holds a socket, so §5.22 tells it the scope advanced and it pulls unasked at the library's default poll interval; timing ends when B's own domain columns hold the edit                                              |

### Relay throughput

| Measurement                                |           Median |              p95 | Iterations | What is measured                                                                                                             |
| ------------------------------------------ | ---------------: | ---------------: | ---------: | ---------------------------------------------------------------------------------------------------------------------------- |
| Push 70 ops in process                     |     10,560 ops/s |      6,353 ops/s |         20 | no serialization and no socket; the floor the two transports below are measured against                                      |
| Push 70 ops over HTTP                      |      4,274 ops/s |      2,574 ops/s |         20 | one push of a 70-op transaction into a fresh in-memory scope over 127.0.0.1, timed until the client has settled the receipt  |
| Push 70 ops over a WebSocket               |      6,655 ops/s |      3,877 ops/s |         20 | one push of a 70-op transaction into a fresh in-memory scope over 127.0.0.1, timed until the client has settled the receipt  |
| Pull 70 records over HTTP                  | 20,570 records/s | 14,020 records/s |         20 | one POST of a pull envelope from a cursor of zero; the records are decoded but not applied                                   |
| Catch a device up on 70 records over HTTP  |  5,269 records/s |  3,630 records/s |         20 | a full session on an empty device: open, handshake, admit the relay's records, and materialize every one of them locally     |
| Push 350 ops in process                    |     24,420 ops/s |     15,800 ops/s |         20 | no serialization and no socket; the floor the two transports below are measured against                                      |
| Push 350 ops over HTTP                     |      8,177 ops/s |      5,185 ops/s |         20 | one push of a 350-op transaction into a fresh in-memory scope over 127.0.0.1, timed until the client has settled the receipt |
| Push 350 ops over a WebSocket              |     11,990 ops/s |      7,978 ops/s |         20 | one push of a 350-op transaction into a fresh in-memory scope over 127.0.0.1, timed until the client has settled the receipt |
| Pull 350 records over HTTP                 | 53,460 records/s | 24,670 records/s |         20 | one POST of a pull envelope from a cursor of zero; the records are decoded but not applied                                   |
| Catch a device up on 350 records over HTTP | 15,410 records/s | 11,090 records/s |         20 | a full session on an empty device: open, handshake, admit the relay's records, and materialize every one of them locally     |
| Push 700 ops in process                    |     13,770 ops/s |     10,100 ops/s |         20 | no serialization and no socket; the floor the two transports below are measured against                                      |
| Push 700 ops over HTTP                     |      8,936 ops/s |      5,395 ops/s |         20 | one push of a 700-op transaction into a fresh in-memory scope over 127.0.0.1, timed until the client has settled the receipt |
| Push 700 ops over a WebSocket              |     10,470 ops/s |      7,855 ops/s |         20 | one push of a 700-op transaction into a fresh in-memory scope over 127.0.0.1, timed until the client has settled the receipt |
| Pull 700 records over HTTP                 | 66,840 records/s | 43,970 records/s |         20 | one POST of a pull envelope from a cursor of zero; the records are decoded but not applied                                   |
| Catch a device up on 700 records over HTTP | 21,870 records/s | 18,450 records/s |         20 | a full session on an empty device: open, handshake, admit the relay's records, and materialize every one of them locally     |

### Durable relay

| Measurement                                                 |      Median |         p95 | Iterations | What is measured                                                                    |
| ----------------------------------------------------------- | ----------: | ----------: | ---------: | ----------------------------------------------------------------------------------- |
| Push 70 ops to a SQLite-backed relay                        | 3,516 ops/s | 2,553 ops/s |         15 | one push into an empty scope, committed to a SQLite file before the receipt is sent |
| Push 350 ops to a SQLite-backed relay                       | 6,656 ops/s | 4,460 ops/s |         15 | one push into an empty scope, committed to a SQLite file before the receipt is sent |
| Push 700 ops to a SQLite-backed relay                       | 7,509 ops/s | 5,946 ops/s |         15 | one push into an empty scope, committed to a SQLite file before the receipt is sent |
| Push one new row into a durable scope holding 700 records   |    41.71 ms |    56.85 ms |         15 | 7 ops on the wire either way; only the size of the scope around them differs        |
| Push one new row into a durable scope holding 3,500 records |      146 ms |      224 ms |         15 | 7 ops on the wire either way; only the size of the scope around them differs        |

### Convergence

| Measurement                           |   Median |      p95 | Iterations | What is measured                                                                                                                                |
| ------------------------------------- | -------: | -------: | ---------: | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| 2 devices, 5 new rows each, converge  | 29.31 ms | 42.11 ms |         15 | each device creates its own rows at the same moment; the clock stops once every device holds identical state and none has anything left to send |
| 2 devices editing one field, converge |  3.12 ms |  6.10 ms |         15 | every device writes the same field of the same row at once; the highest stamp wins and the rest learn it                                        |
| 4 devices, 5 new rows each, converge  | 96.52 ms |   120 ms |         15 | each device creates its own rows at the same moment; the clock stops once every device holds identical state and none has anything left to send |
| 4 devices editing one field, converge |  4.63 ms |  8.54 ms |         15 | every device writes the same field of the same row at once; the highest stamp wins and the rest learn it                                        |
| 8 devices, 5 new rows each, converge  |   293 ms |   350 ms |         15 | each device creates its own rows at the same moment; the clock stops once every device holds identical state and none has anything left to send |
| 8 devices editing one field, converge |  8.06 ms | 13.82 ms |         15 | every device writes the same field of the same row at once; the highest stamp wins and the rest learn it                                        |

## The file this is generated from

`bench/results.json` carries the same numbers with one flat object per case: `id`, `group`,
`label`, `unit`, `median`, `p95`, `iterations`, `note`, plus the machine block above.
