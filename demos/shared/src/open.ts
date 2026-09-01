/**
 * The page side of a demo's database.
 *
 * Each tab is a device. A browser normally wants one database per person
 * however many tabs are open, which is what one `SharedWorker` per origin
 * gives, and a demo about two devices merging has nothing to show under that.
 * The namespace is what separates them. A database is a namespace and a scope
 * together, so a namespace per tab gives every tab its own client, its own
 * storage and its own writer inside that one worker, while the scope stays the
 * visitor's and the rows stay one list. What a second tab is here is what a
 * second laptop is in a deployment.
 *
 * A static page has no server behind it, so the relay is a second
 * `SharedWorker` of this browser (`relay-worker-entry.ts`). Only a page can
 * construct one, and only the storage worker can run a sync session, so the
 * page opens the relay and transfers its port into the storage worker over a
 * connection of its own before opening the database.
 */

import { sharedWorker, workerEndpoint } from "weftdb/client";
import type { ClientConfig, SchemaShape, SyncStatus, WeftClient, WeftDatabase } from "weftdb/client";
import { DEMO_RELAY_MESSAGE } from "./storage-worker.ts";
import type { RelayEndpoint } from "./relay-port.ts";
import type { KeyValueStorage, TabIdentity } from "./identity.ts";
import { logWireTraffic, DEMO_WIRE_LOG_LIMIT } from "./wire-log.ts";

export interface DemoOpenOverrides {
  /**
   * Stands in for the browser's `SharedWorker`, so a test drives the assembly
   * under Node. Called once for the demo's control connection, and once more
   * for the connection the client itself runs over.
   */
  readonly connect?: (url: URL | string) => RelayEndpoint;
  /** Opens one port to the relay. `null` means this demo runs with no relay at all. */
  readonly relayPort?: (() => RelayEndpoint) | null;
}

export interface DemoDatabaseOptions<S extends SchemaShape> {
  /** The generated `configureClient`, which supplies the schema this demo was built from. */
  readonly configure: (options: Omit<ClientConfig, "schema">) => WeftClient<S>;
  readonly identity: TabIdentity;
  readonly storageWorker: URL | string;
  readonly relayWorker: URL | string;
  readonly onError?: (error: Error) => void;
  /** Envelope log. Defaults to on in a page and off elsewhere. */
  readonly wire?: boolean;
  readonly overrides?: DemoOpenOverrides;
}

export interface DemoDatabase<S extends SchemaShape> {
  readonly db: WeftDatabase<S>;
  /** False where the browser has no `SharedWorker`, which is a device with no session. */
  readonly syncing: boolean;
  dispose(): Promise<void>;
}

export async function openDemoDatabase<S extends SchemaShape>(
  options: DemoDatabaseOptions<S>,
): Promise<DemoDatabase<S>> {
  const overrides = options.overrides ?? {};
  const openRelayPort = relayOpener(options.relayWorker, overrides.relayPort);
  const connect = overrides.connect ?? defaultConnect;

  // Posted before the database opens, because every session the storage worker
  // builds runs over the line this names. A port is transferred, so a worker
  // the browser restarted holds none of the ports the tabs it lost handed in,
  // and each connection brings a new one for whichever worker answers it.
  const control = connect(options.storageWorker);
  control.start?.();
  const relayPort = openRelayPort?.();
  if (relayPort !== undefined) {
    control.postMessage(
      {
        weft: DEMO_RELAY_MESSAGE,
        namespace: options.identity.namespace,
        scopeId: String(options.identity.scopeId),
        port: relayPort,
      },
      [relayPort],
    );
  }

  const client = options.configure({
    // A test supplies a port to a worker it already serves; a page names the
    // script and lets the browser find or start the one worker for the origin.
    storage:
      overrides.connect === undefined
        ? sharedWorker({ url: options.storageWorker })
        : workerEndpoint({ endpoint: overrides.connect(options.storageWorker) }),
    namespace: options.identity.namespace,
  });

  const db = await client.open(options.identity.scopeId, {
    credential: () => options.identity.token,
    // These demos have no socket to open in a network panel, so the envelope
    // log is the only way to watch the protocol. `wire-log.ts` prints it.
    debug: true,
    wireLogLimit: DEMO_WIRE_LOG_LIMIT,
    ...(options.onError === undefined ? {} : { onError: options.onError }),
  });
  await db.start();

  // On for a page, off under Node, because the log is there for a person
  // watching a console that has no network panel to open.
  const wanted = options.wire ?? (globalThis as { document?: unknown }).document !== undefined;
  const wire = wanted ? logWireTraffic(db, { label: options.identity.label }) : null;

  return {
    db,
    syncing: openRelayPort !== undefined,
    dispose: async () => {
      wire?.unsubscribe();
      await db.close();
      control.close?.();
    },
  };
}

export interface SeedScopeOptions<S extends SchemaShape> {
  /** Where the mark that this scope has been seeded is kept, so every tab reads the same one. */
  readonly storage: KeyValueStorage;
  /** The mark's key, under `weftdb-demo/<demo>/` with the rest of this visitor's state. */
  readonly key: string;
  readonly database: DemoDatabase<S>;
  /** How many rows the scope holds, as this device sees it. */
  readonly count: () => number;
  readonly write: () => Promise<void>;
}

/**
 * Writes a demo's starting rows, once per visitor scope.
 *
 * Local storage has no compare-and-set, so three tabs opened together read the
 * same unset mark before any of them has written it. A Web Lock is the mutual
 * exclusion an origin has across its contexts, and it is held until the promise
 * its body returns has settled, so the rows are written inside it and the tabs
 * waiting behind it find the mark set.
 *
 * A new tab is a new device, and a device starts empty and stays empty until it
 * has pulled, so a row count read before then reports a fresh scope for every
 * tab there will ever be. The mark is what decides. The count keeps a scope
 * that already holds rows from being seeded again where the mark was cleared,
 * so a visitor who empties the list keeps it empty.
 */
export async function seedScopeOnce<S extends SchemaShape>(options: SeedScopeOptions<S>): Promise<void> {
  const { storage, key } = options;
  if (storage.getItem(key) !== null) return;
  await withTabLock(key, async () => {
    if (storage.getItem(key) !== null) return;
    await caughtUp(options.database);
    storage.setItem(key, new Date().toISOString());
    if (options.count() > 0) return;
    await options.write();
  });
}

/** How long a first visit waits to hear what its scope holds before deciding it is empty. */
const SEED_CATCH_UP_MS = 2_000;

/**
 * Waits until this device has installed the scope's current state, which is
 * §5.4's completeness for its cursor.
 *
 * A device that has a session, knows its epoch (§2.1) and has nothing
 * outstanding has admitted a pull. A relay that cannot be reached never gets
 * there, and the deadline is what a first visit costs when the demo is opened
 * with nothing to sync to.
 */
async function caughtUp<S extends SchemaShape>(database: DemoDatabase<S>): Promise<void> {
  if (!database.syncing) return;
  const deadline = Date.now() + SEED_CATCH_UP_MS;
  while (!settled(database.db.status())) {
    if (Date.now() > deadline) return;
    await database.db.wake();
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function settled(status: SyncStatus): boolean {
  return status.online && status.sessionEstablished && status.epoch !== null && status.outstandingPhases.length === 0;
}

interface LockManager {
  request<T>(name: string, body: () => Promise<T>): Promise<T>;
}

async function withTabLock<T>(name: string, body: () => Promise<T>): Promise<T> {
  const locks = (globalThis as { navigator?: { locks?: LockManager } }).navigator?.locks;
  if (locks === undefined) return body();
  return locks.request(name, body);
}

/**
 * How this tab opens a line to this browser's one relay, or nothing where it
 * has no `SharedWorker`.
 *
 * A `SharedWorker` is identified by its script URL, which is what lets the
 * relay be one server for every tab, and why constructing it again yields
 * another port onto the same server. A browser without one still opens the
 * demo and the database still works, with only the syncing gone.
 */
function relayOpener(
  url: URL | string,
  override: (() => RelayEndpoint) | null | undefined,
): (() => RelayEndpoint) | undefined {
  if (override !== undefined) return override ?? undefined;
  if (sharedWorkerConstructor() === undefined) return undefined;
  return () => defaultConnect(url);
}

interface SharedWorkerConstructor {
  new (url: URL | string, options?: { type: "module" }): { readonly port: RelayEndpoint };
}

function sharedWorkerConstructor(): SharedWorkerConstructor | undefined {
  return (globalThis as { SharedWorker?: SharedWorkerConstructor }).SharedWorker;
}

function defaultConnect(url: URL | string): RelayEndpoint {
  const constructor = sharedWorkerConstructor();
  if (constructor === undefined) {
    throw new Error("this browser has no SharedWorker, so the demo cannot open its worker");
  }
  return new constructor(url, { type: "module" }).port;
}
