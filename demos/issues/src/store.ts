/**
 * What remains once the library and codegen have written the rest: the
 * statements the page reads, the writes it makes, and the tracker a first
 * visit arrives at.
 *
 * Row types, decoders, watches with their relationship includes, and mutators
 * come from `src/generated`, which `weft generate` writes from the schema. The
 * database, the worker holding it and the sync session come from
 * `openDemoDatabase`.
 *
 * Nothing here holds the database. A component reads it from `WeftProvider`
 * and passes it in, so no value in this module can be read before something
 * has subscribed to it.
 *
 * A row is mutated by its `RowUid` (§2.6). The `id` each collection declares
 * is what the joins read, because a relationship reads declared fields and
 * protocol identity is not one.
 */

import { openDemoDatabase, seedScopeOnce, type DemoDatabase, type DemoOpenOverrides } from "weftdb-demo-shared/open";
import { tabIdentity, type KeyValueStorage, type TabIdentity } from "weftdb-demo-shared/identity";
import {
  rankAfterLast,
  rankBetween,
  ranksForAppend,
  ranksForNarrowedMove,
  type MoveDirection,
} from "weftdb-demo-shared/rank";
import { hasConflictMarkers, type RowUid, type WeftDatabase } from "weftdb/client";
import type { ExternalStore } from "weftdb/client/query";
import { DEMO } from "./scope.ts";
import relayWorkerUrl from "./relay-worker.ts?sharedworker&url";
import storageWorkerUrl from "./storage-worker.ts?sharedworker&url";
import { configureClient, type AppSchema } from "./generated/client.ts";
import {
  watchComments,
  watchIssues,
  watchProjects,
  type CommentsRow,
  type IssuesRow,
  type ProjectsRow,
} from "./generated/hooks.ts";
import {
  createComments,
  createIssues,
  createProjects,
  deleteIssues,
  deleteProjects,
  isKnownIssuesStatus,
  updateIssues,
  updateProjects,
  type IssuesStatusValue,
} from "./generated/mutators.ts";

export type { CommentsRow, IssuesRow, ProjectsRow };
export type IssueDatabase = WeftDatabase<AppSchema>;

/**
 * The statuses an issue moves between, in the order the button cycles them.
 * `status` is an `S.enum`, so the row type is the union and this list has to
 * agree with it.
 */
export type Status = IssuesStatusValue;
export const STATUSES: readonly [Status, ...Status[]] = ["open", "started", "closed"];

/** `status` is a row's read value. Unknown statuses cycle from the first. */
export function nextStatus(status: IssuesRow["status"]): Status {
  const known = isKnownIssuesStatus(status) ? status : STATUSES[0];
  const index = STATUSES.indexOf(known);
  return STATUSES[(index + 1) % STATUSES.length] ?? STATUSES[0];
}

// ===========================================================================
// Rows, plus what only the client knows
// ===========================================================================

type RowOf<Store> = Store extends ExternalStore<readonly (infer Row)[] | undefined> ? Row : never;

export type ProjectWithIssues = RowOf<ReturnType<typeof projectsStore>>;
export type IssueWithRelations = RowOf<ReturnType<typeof issuesStore>>;

export interface ProjectView extends ProjectWithIssues {
  /** Local work no relay has acknowledged, read off `_weft_dirty` (§2.12). */
  readonly dirty: boolean;
}

export interface IssueView extends IssueWithRelations {
  readonly dirty: boolean;
  /** The body holds diff3 markers (§4.10), so two tabs edited one line while apart. */
  readonly conflicted: boolean;
}

export interface CommentView extends CommentsRow {
  readonly dirty: boolean;
}

export function projectView(row: ProjectWithIssues, dirty: ReadonlySet<string>): ProjectView {
  return { ...row, dirty: dirty.has(String(row.rowUid)) };
}

export function issueView(row: IssueWithRelations, dirty: ReadonlySet<string>): IssueView {
  return {
    ...row,
    dirty: dirty.has(String(row.rowUid)),
    conflicted: hasConflictMarkers(row.body),
  };
}

export function commentView(row: CommentsRow, dirty: ReadonlySet<string>): CommentView {
  return { ...row, dirty: dirty.has(String(row.rowUid)) };
}

/** Row uids of everything in `rows`, for the `dirty` flags above. */
export function uidSet(rows: readonly { readonly rowUid: RowUid }[] | undefined): ReadonlySet<string> {
  return new Set(rows?.map((row) => String(row.rowUid)));
}

// ===========================================================================
// Opening
// ===========================================================================

export interface WindowStorages {
  readonly sessionStorage: KeyValueStorage;
  readonly localStorage: KeyValueStorage;
}

export interface IssueApp {
  readonly identity: TabIdentity;
  readonly database: DemoDatabase<AppSchema>;
  readonly db: IssueDatabase;
}

/**
 * Opens this tab's database.
 *
 * The scope comes from local storage, so every tab of this browser opens the
 * same tracker while another visitor opens their own. The namespace comes from
 * session storage, so each tab is a database of its own, which makes a second
 * tab a second device instead of a second view.
 */
export async function openIssueApp(window: WindowStorages, overrides?: DemoOpenOverrides): Promise<IssueApp> {
  const identity = await tabIdentity(window.sessionStorage, window.localStorage, { demo: DEMO });
  const database = await openDemoDatabase<AppSchema>({
    configure: configureClient,
    identity,
    storageWorker: storageWorkerUrl,
    relayWorker: relayWorkerUrl,
    ...(overrides === undefined ? {} : { overrides }),
  });
  return { identity, database, db: database.db };
}

// ===========================================================================
// Statements
// ===========================================================================

export function projectsStore(db: IssueDatabase) {
  return watchProjects(db.query, {
    query: (statement) => statement.orderBy("rank"),
    include: { issues: true },
  });
}

/**
 * Every issue, in rank order, each with its project and its thread. `rank`
 * orders the whole collection, so the rail and the status filter narrow this
 * list in the page rather than in a statement per project, and one ordering
 * serves both.
 */
export function issuesStore(db: IssueDatabase) {
  return watchIssues(db.query, {
    query: (statement) => statement.orderBy("rank"),
    include: { project: true, comments: (statement) => statement.orderBy("rank") },
  });
}

/** One issue's thread, narrowed in SQL so only that thread crosses the port. */
export function commentsStore(db: IssueDatabase, issueId: string): ExternalStore<readonly CommentsRow[] | undefined> {
  return watchComments(db.query, {
    query: (statement) => statement.where("issue_id", "=", issueId).orderBy("rank"),
  });
}

export function dirtyProjectsStore(db: IssueDatabase): ExternalStore<readonly ProjectsRow[] | undefined> {
  return watchProjects(db.query, { query: (statement) => statement.where("_weft_dirty", "!=", 0) });
}

export function dirtyIssuesStore(db: IssueDatabase): ExternalStore<readonly IssuesRow[] | undefined> {
  return watchIssues(db.query, { query: (statement) => statement.where("_weft_dirty", "!=", 0) });
}

export function dirtyCommentsStore(db: IssueDatabase): ExternalStore<readonly CommentsRow[] | undefined> {
  return watchComments(db.query, { query: (statement) => statement.where("_weft_dirty", "!=", 0) });
}

// ===========================================================================
// Writes
// ===========================================================================

export function newId(prefix: string): string {
  return `${prefix}-${crypto.randomUUID()}`;
}

/**
 * A project after every project already in the rail, with whatever respacing
 * its key needed written beside it.
 *
 * §7.13 makes the two one transaction, so no other device reads a rail where
 * some of the respacing has landed and some has not.
 */
export async function addProject(
  db: IssueDatabase,
  identity: TabIdentity,
  name: string,
  after: readonly ProjectsRow[],
): Promise<void> {
  const placement = ranksForAppend(after, identity.deviceId);
  await db.transact(async (tx) => {
    await createProjects(tx, { id: newId("project"), name, rank: placement.rank });
    for (const change of placement.changes) {
      const row = after[change.at];
      if (row !== undefined) await updateProjects(tx, row.rowUid, { rank: change.rank });
    }
  });
}

export interface NewIssue {
  readonly projectId: string;
  readonly title: string;
  readonly body?: string;
  readonly status?: Status;
}

/**
 * `after` is every issue, not the slice on screen. `rank` orders the whole
 * collection, so minting from one project's slice would give the first issue
 * of every project the same key, and the unfiltered list would interleave them.
 * It is also the list a respacing is spread over, for the same reason.
 */
export async function addIssue(
  db: IssueDatabase,
  identity: TabIdentity,
  issue: NewIssue,
  after: readonly IssuesRow[],
): Promise<void> {
  const placement = ranksForAppend(after, identity.deviceId);
  await db.transact(async (tx) => {
    await createIssues(tx, {
      id: newId("issue"),
      project_id: issue.projectId,
      title: issue.title,
      body: issue.body ?? "",
      status: issue.status ?? "open",
      rank: placement.rank,
    });
    for (const change of placement.changes) {
      const row = after[change.at];
      if (row !== undefined) await updateIssues(tx, row.rowUid, { rank: change.rank });
    }
  });
}

/**
 * A comment at the end of its thread.
 *
 * `comments` is append-class (§4.4), so a comment's key is the one it was
 * written with for ever and no respacing can reach it. Nothing here checks the
 * length, because a thread would have to reach about sixteen hundred comments
 * for the keys to grow past the limit, and there would be nothing to do about
 * it then.
 */
export async function addComment(
  db: IssueDatabase,
  identity: TabIdentity,
  issueId: string,
  body: string,
  thread: readonly CommentsRow[],
): Promise<void> {
  const trimmed = body.trim();
  if (trimmed === "") return;
  await createComments(db, {
    id: newId("comment"),
    issue_id: issueId,
    body: trimmed,
    rank: rankAfterLast(thread, identity.deviceId),
    created: Date.now(),
    author_label: identity.label,
    author_device: identity.deviceId,
  });
}

export async function renameProject(db: IssueDatabase, rowUid: RowUid, name: string): Promise<void> {
  await updateProjects(db, rowUid, { name });
}

export async function setIssueTitle(db: IssueDatabase, rowUid: RowUid, title: string): Promise<void> {
  await updateIssues(db, rowUid, { title });
}

export async function setIssueBody(db: IssueDatabase, rowUid: RowUid, body: string): Promise<void> {
  await updateIssues(db, rowUid, { body });
}

export async function setIssueStatus(db: IssueDatabase, rowUid: RowUid, status: Status): Promise<void> {
  await updateIssues(db, rowUid, { status });
}

/**
 * §4.11 / §4.12. A pure last-writer-wins write to the row's liveness register,
 * with no expected register and no precondition. The issues that named this
 * project keep their `project_id`, because the protocol has no cascade and a
 * join that resolves to nothing renders as an unknown project.
 */
export async function removeProject(db: IssueDatabase, rowUid: RowUid): Promise<void> {
  await deleteProjects(db, rowUid);
}

export async function removeIssue(db: IssueDatabase, rowUid: RowUid): Promise<void> {
  await deleteIssues(db, rowUid);
}

/**
 * Moves an issue one place within the list it is shown in.
 *
 * `shown` has been narrowed by the rail's project and by the status filter, and
 * it says which issue the row passes, because a move computed against every
 * issue in the scope would put the row between two the person cannot see.
 *
 * `all` is every issue. It bounds the new key against the issues the filter
 * hid, and it is what a respacing of long keys is spread over. Respacing the
 * rows on screen alone would hold their order and the order of the issues
 * filtered out of them, and let the two interleave differently, on as many rows
 * as the run is wide.
 */
export async function moveIssue(
  db: IssueDatabase,
  identity: TabIdentity,
  all: readonly IssuesRow[],
  shown: readonly IssuesRow[],
  index: number,
  direction: MoveDirection,
): Promise<void> {
  const changes = ranksForNarrowedMove(all, shown, index, direction, identity.deviceId);
  if (changes.length === 0) return;
  await db.transact(async (tx) => {
    for (const change of changes) {
      const row = all[change.at];
      if (row !== undefined) await updateIssues(tx, row.rowUid, { rank: change.rank });
    }
  });
}

// ===========================================================================
// The tracker a first visit arrives at
// ===========================================================================

interface SeedComment {
  readonly body: string;
  readonly label: string;
  readonly device: string;
}

interface SeedIssue {
  readonly title: string;
  readonly body: string;
  readonly status: Status;
  readonly comments?: readonly SeedComment[];
}

interface SeedProject {
  readonly name: string;
  readonly issues: readonly SeedIssue[];
}

/**
 * What a first visit opens on. Two projects, issues across all three statuses,
 * and one thread, so every join on the page resolves to something before
 * anyone has typed anything.
 */
const SEED: readonly SeedProject[] = [
  {
    name: "Loom firmware",
    issues: [
      {
        title: "Shuttle stalls at row 12",
        body: "Reproduces on the test warp every time.\nThe stall clears if the beam is re-tensioned by hand.",
        status: "started",
        comments: [
          {
            body: "Happens on the second pass, not the first. The encoder reads 11 when the shuttle is at 12.",
            label: "ada",
            device: "workshop-laptop",
          },
          {
            body: "That matches the off-by-one in the row counter. Sending a patch against 2.1.",
            label: "gerd",
            device: "floor-tablet",
          },
          {
            body: "Patch holds for 400 rows. Leaving this open until it has run a full bolt.",
            label: "ada",
            device: "workshop-laptop",
          },
        ],
      },
      {
        title: "Tension sensor drifts after an hour",
        body: "Reads 4% high once the frame is warm. Recalibrating mid-run corrects it.",
        status: "open",
      },
      {
        title: "Firmware 2.1 release notes",
        body: "Written up and published with the 2.1 tag.",
        status: "closed",
      },
    ],
  },
  {
    name: "Weaving room",
    issues: [
      {
        title: "Warp beam needs re-threading",
        body: "Threads 340 to 360 are crossed.",
        status: "open",
        comments: [
          {
            body: "Booked for Thursday morning, before the indigo run.",
            label: "gerd",
            device: "floor-tablet",
          },
        ],
      },
      {
        title: "Order more indigo weft",
        body: "Two cones left. Lead time is three weeks.",
        status: "started",
      },
    ],
  },
];

/**
 * Writes the starting rows once per visitor scope, through the same mutators
 * the page uses.
 *
 * Every rank is chained from the one before instead of read back, because
 * React re-renders no subscription between two awaits inside this loop. The
 * issue chain runs across the whole seed, because `rank` orders the whole
 * collection; restarting it per project would give every project's first issue
 * the same key.
 */
export function seedTracker(app: IssueApp, storage: KeyValueStorage, count: () => number): Promise<void> {
  const device = app.identity.deviceId;
  const next = (previous: string | null): string => rankBetween(previous, null, device);

  return seedScopeOnce({
    storage,
    key: `weftdb-demo/${DEMO}/${String(app.identity.scopeId)}/seeded`,
    database: app.database,
    count,
    write: async () => {
      let projectRank: string | null = null;
      let issueRank: string | null = null;
      for (const project of SEED) {
        const projectId = newId("project");
        projectRank = next(projectRank);
        await createProjects(app.db, { id: projectId, name: project.name, rank: projectRank });

        for (const issue of project.issues) {
          const issueId = newId("issue");
          issueRank = next(issueRank);
          await createIssues(app.db, {
            id: issueId,
            project_id: projectId,
            title: issue.title,
            body: issue.body,
            status: issue.status,
            rank: issueRank,
          });

          // Ranked in the order they are written, so the thread reads the way
          // the seed reads. The chain is per issue, which is what a thread is
          // narrowed to.
          let commentRank: string | null = null;
          for (const comment of issue.comments ?? []) {
            commentRank = next(commentRank);
            await createComments(app.db, {
              id: newId("comment"),
              issue_id: issueId,
              body: comment.body,
              rank: commentRank,
              created: Date.now(),
              author_label: comment.label,
              author_device: comment.device,
            });
          }
        }
      }
    },
  });
}
