/**
 * The page. An issue tracker with three collections and three relationships
 * between them, one device per tab. The list joins each issue to its project
 * and counts its comments. Nothing here is scripted, so open a second tab,
 * take one offline, and edit the same issue body in both.
 *
 * Reads are `useWeft` over a generated watch, writes are the functions in
 * `store.ts` over the generated mutators, and the database comes from
 * `WeftProvider`.
 */
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type RefObject,
  type SyntheticEvent,
} from "react";
import { Diff3EditorBuffer, MutationError, hasConflictMarkers, type RowUid, type SyncStatus } from "weftdb/client";
import { useWeft, useWeftStatus } from "weftdb-react";
import type { TabIdentity } from "weftdb-demo-shared/identity";
import { resetDemoData, watchDemoReset } from "weftdb-demo-shared/reset";
import {
  addComment,
  addIssue,
  addProject,
  commentView,
  commentsStore,
  dirtyCommentsStore,
  dirtyIssuesStore,
  dirtyProjectsStore,
  issueView,
  issues_projectRelation,
  issuesStore,
  moveIssue,
  nextStatus,
  projectView,
  projects_issuesRelation,
  projectsStore,
  removeIssue,
  removeProject,
  seedTracker,
  setIssueBody,
  setIssueStatus,
  setIssueTitle,
  uidSet,
  STATUSES,
  type CommentsRow,
  type CommentView,
  type IssueApp,
  type IssueDatabase,
  type IssuesRow,
  type IssueView,
  type ProjectView,
  type Status,
} from "./store.ts";
import { DEMO } from "./scope.ts";

export function App({ app }: { readonly app: IssueApp }): ReactNode {
  const { db, identity } = app;

  // Each watch comes straight from `weft generate`, with rows already decoded
  // into the type the schema describes. Unsent work and a conflicted merge
  // come from the client and not the schema, and are added on top.
  const projectRows = useWeft(useMemo(() => projectsStore(db), [db]));
  const issueRows = useWeft(useMemo(() => issuesStore(db), [db]));
  const dirtyProjects = uidSet(useWeft(useMemo(() => dirtyProjectsStore(db), [db])));
  const dirtyIssues = uidSet(useWeft(useMemo(() => dirtyIssuesStore(db), [db])));
  const status = useWeftStatus();

  const projects = useMemo(
    () => projectRows.map((row) => projectView(row, dirtyProjects)),
    [projectRows, dirtyProjects],
  );
  const issues = useMemo(() => issueRows.map((row) => issueView(row, dirtyIssues)), [issueRows, dirtyIssues]);

  // The seed decides once per scope and waits on a sync to do it, so it reads
  // the count from watches of its own instead of from this render. Depending
  // on the rows would ask the question again after answering it, and a ref
  // written during render is a value React may not have finished with.
  useEffect(() => {
    const projects = projectsStore(db);
    const issues = issuesStore(db);
    const stops = [projects.subscribe(() => undefined), issues.subscribe(() => undefined)];
    const count = (): number => projects.getSnapshot().length + issues.getSnapshot().length;
    void seedTracker(app, window.localStorage, count).finally(() => {
      for (const stop of stops) stop();
    });
  }, [app, db]);

  const [filter, setFilter] = useState<string | undefined>(undefined);
  const [only, setOnly] = useState<Status | undefined>(undefined);
  const [openIssue, setOpenIssue] = useState<string | undefined>(undefined);
  // A project or an issue can be deleted from another tab while it is on
  // screen here, so both selections are checked against the rows that actually
  // arrived instead of assumed to still be there.
  const project = projects.find((row) => row.id === filter);

  // The rail's project and the status filter narrow the list here, because
  // `rank` orders the whole collection and one statement in rank order serves
  // both the list and the joins. The joins read every row, because a rail
  // count and a project tag describe the tracker and not the slice on screen.
  const shown = useMemo(
    () =>
      issues.filter(
        (row) => (filter === undefined || row.project_id === filter) && (only === undefined || row.status === only),
      ),
    [issues, filter, only],
  );
  const issue = shown.find((row) => row.id === openIssue);

  return (
    <main>
      <Header identity={identity} db={db} status={status} />
      <Quarantine db={db} count={status.quarantinedCount} />
      <div className="board">
        <Rail
          db={db}
          identity={identity}
          projects={projects}
          issues={issues}
          selected={project?.id}
          onSelect={setFilter}
          only={only}
          onOnly={setOnly}
        />
        <section className="list">
          <IssueComposer db={db} identity={identity} projects={projects} issues={issues} selected={project?.id} />
          <ol className="issues">
            {shown.map((row, index) => (
              <IssueRow
                key={row.id}
                db={db}
                identity={identity}
                issue={row}
                projects={projects}
                index={index}
                rows={shown}
                issues={issues}
                open={row.id === openIssue}
                onOpen={() => setOpenIssue(row.id === openIssue ? undefined : row.id)}
              />
            ))}
          </ol>
          {shown.length === 0 ? (
            <p className="empty">
              {projects.length === 0
                ? "No projects yet. Add one on the left, then file an issue against it."
                : "No issues here. File one above."}
            </p>
          ) : null}
        </section>
      </div>
      {issue === undefined ? null : (
        <Detail db={db} identity={identity} issue={issue} projects={projects} onClose={() => setOpenIssue(undefined)} />
      )}
      <Guide />
    </main>
  );
}

/**
 * A write from an event handler that nobody awaits. §7.13 makes the local
 * write durable before the promise settles, so a refusal is the one outcome
 * left worth reporting.
 */
function accept(write: Promise<unknown>): void {
  void write.catch((error: unknown) => {
    if (error instanceof MutationError) console.warn("not authored:", error.refusal.kind);
    else throw error;
  });
}

function Header({
  identity,
  db,
  status,
}: {
  readonly identity: TabIdentity;
  readonly db: IssueDatabase;
  readonly status: SyncStatus;
}): ReactNode {
  const syncing = status.outstandingPhases.length > 0;
  return (
    <header>
      <div className="title">
        {/* The span is the wordmark's one flourish, `db` in the accent. It leaves `textContent` as
            "weftdb", which is what a screen reader and the tests both read. */}
        <h1>
          weft<span>db</span>
        </h1>
        <p>
          Projects hold issues, issues hold comments. Open this page in a second tab: each tab is a separate device, and
          everything below syncs between them.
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
        {/* Syncing shares a chip with the connection instead of mounting one of its own, so the
            commonest change on the page cannot alter how many chips there are. `.connection`
            reserves the width of the longest of the three words. */}
        <span
          className="badge connection"
          title={
            status.sessionEstablished
              ? "This tab has a session with the relay, which tells it when the tracker moves."
              : "No session yet, so this tab has nothing to sync against."
          }
        >
          {syncing ? "syncing…" : status.sessionEstablished ? "live" : "connecting"}
        </span>
        <span className="badge">cursor {status.cursor}</span>
        {status.pendingIntentCount > 0 ? <span className="badge warn">{status.pendingIntentCount} unsent</span> : null}
        {/* §5.5. Settled by the relay, and this device has not pulled far
            enough to show it. Naming the window keeps "saved" from claiming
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
 * work that never did.
 */
function Quarantine({ db, count }: { readonly db: IssueDatabase; readonly count: number }): ReactNode {
  const [entries, setEntries] = useState<Awaited<ReturnType<IssueDatabase["quarantine"]["list"]>>>([]);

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
 * The projects rail, and the status the list is narrowed to.
 *
 * Each project entry carries the count its `hasMany` resolves to, over every issue in the
 * tracker instead of over the slice on screen. The count says how much is in a project, and it
 * would be strange for it to change because somebody chose to look only at what is closed. The
 * status below it is a bound parameter of the list's statement, set in `App`.
 */
function Rail({
  db,
  identity,
  projects,
  issues,
  selected,
  onSelect,
  only,
  onOnly,
}: {
  readonly db: IssueDatabase;
  readonly identity: TabIdentity;
  readonly projects: readonly ProjectView[];
  readonly issues: readonly IssueView[];
  readonly selected: string | undefined;
  readonly onSelect: (id: string | undefined) => void;
  readonly only: Status | undefined;
  readonly onOnly: (status: Status | undefined) => void;
}): ReactNode {
  const [name, setName] = useState("");
  // `weft generate` indexes the rows it is given and hands back a lookup, so
  // a rail count costs a lookup per project instead of a scan per project.
  const issuesOfProject = useMemo(() => projects_issuesRelation(issues), [issues]);
  const add = (): void => {
    const trimmed = name.trim();
    if (trimmed === "") return;
    accept(addProject(db, identity, trimmed, projects));
    setName("");
  };

  return (
    <aside className="rail">
      <h2>Projects</h2>
      <ul className="projects">
        <li>
          <button
            type="button"
            className={selected === undefined ? "project on" : "project"}
            onClick={() => onSelect(undefined)}
          >
            <span className="project-name">All projects</span>
          </button>
        </li>
        {projects.map((project) => (
          <li key={project.id}>
            <button
              type="button"
              className={project.id === selected ? "project on" : "project"}
              onClick={() => onSelect(project.id)}
            >
              <span className="project-name">{project.name}</span>
              <span className="count">{issuesOfProject(project).length}</span>
            </button>
            <button
              type="button"
              className="danger"
              aria-label={`Delete project ${project.name}`}
              onClick={() => {
                if (project.id === selected) onSelect(undefined);
                accept(removeProject(db, project.rowUid));
              }}
            >
              ×
            </button>
          </li>
        ))}
      </ul>
      <div className="composer">
        <input
          value={name}
          placeholder="New project"
          aria-label="New project"
          onChange={(event) => setName(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") add();
          }}
        />
        <button type="button" className="primary" onClick={add}>
          Add
        </button>
      </div>
      <h2>Status</h2>
      <ul className="projects">
        {[undefined, ...STATUSES].map((status) => (
          <li key={status ?? "any"}>
            <button type="button" className={status === only ? "project on" : "project"} onClick={() => onOnly(status)}>
              <span className="project-name">{status ?? "Any status"}</span>
            </button>
          </li>
        ))}
      </ul>
    </aside>
  );
}

function IssueComposer({
  db,
  identity,
  projects,
  issues,
  selected,
}: {
  readonly db: IssueDatabase;
  readonly identity: TabIdentity;
  readonly projects: readonly ProjectView[];
  readonly issues: readonly IssuesRow[];
  readonly selected: string | undefined;
}): ReactNode {
  const [title, setTitle] = useState("");
  const [target, setTarget] = useState<string | undefined>(undefined);
  // The rail's filter is the default target, so filing against the project you are looking at
  // takes no second choice. The select still overrides it.
  const projectId = projects.find((row) => row.id === (target ?? selected))?.id ?? projects[0]?.id;
  const add = (): void => {
    const trimmed = title.trim();
    if (trimmed === "" || projectId === undefined) return;
    // Ranked against every issue, not the slice on screen, because `rank`
    // orders the whole collection.
    accept(addIssue(db, identity, { projectId, title: trimmed }, issues));
    setTitle("");
  };

  return (
    <div className="composer">
      <input
        value={title}
        placeholder={projects.length === 0 ? "Add a project first" : "File an issue"}
        aria-label="New issue"
        disabled={projects.length === 0}
        onChange={(event) => setTitle(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") add();
        }}
      />
      <select
        aria-label="Project for the new issue"
        value={projectId ?? ""}
        disabled={projects.length === 0}
        onChange={(event) => setTarget(event.target.value)}
      >
        {projects.map((project) => (
          <option key={project.id} value={project.id}>
            {project.name}
          </option>
        ))}
      </select>
      <button type="button" className="primary" disabled={projects.length === 0} onClick={add}>
        Add
      </button>
    </div>
  );
}

function IssueRow({
  db,
  identity,
  issue,
  projects,
  index,
  rows,
  issues,
  open,
  onOpen,
}: {
  readonly db: IssueDatabase;
  readonly identity: TabIdentity;
  readonly issue: IssueView;
  readonly projects: readonly ProjectView[];
  readonly index: number;
  /** The list this row is in, which is what the arrows move it within. */
  readonly rows: readonly IssueView[];
  /** Every issue, which is the list `rank` orders and a respacing is spread over. */
  readonly issues: readonly IssueView[];
  readonly open: boolean;
  readonly onOpen: () => void;
}): ReactNode {
  // The `hasOne` back to the project. A row can name a project this device has
  // not synced yet, which is why the name has a fallback.
  const owner = useMemo(() => issues_projectRelation(projects), [projects])(issue);
  const thread = useWeft(useMemo(() => commentsStore(db, issue.id), [db, issue.id]));
  const count = thread.length;

  return (
    <li className={open ? "issue open" : "issue"}>
      <div className="line">
        <button
          type="button"
          className={`status ${issue.status}`}
          aria-label={`Status of ${issue.title} is ${issue.status}`}
          onClick={() => accept(setIssueStatus(db, issue.rowUid, nextStatus(issue.status)))}
        >
          {issue.status}
        </button>
        <TitleField db={db} issue={issue} />
        <span className="meta">
          <span className="project-tag">{owner?.name ?? "unknown project"}</span>
          <span className="comment-count" title={`${count} comment${count === 1 ? "" : "s"}`}>
            {count} ▸
          </span>
        </span>
        <div className="row-actions">
          {/* One chip, never two. A row that is both conflicted and unsent has one thing worth
              acting on, and a second chip beside it widens the row without adding to that. */}
          {issue.conflicted ? (
            <span className="badge bad small">conflict</span>
          ) : issue.dirty ? (
            <span className="badge warn small">unsent</span>
          ) : null}
          <button
            type="button"
            aria-label={`Move ${issue.title} up`}
            disabled={index === 0}
            onClick={() => accept(moveIssue(db, identity, issues, rows, index, "up"))}
          >
            ↑
          </button>
          <button
            type="button"
            aria-label={`Move ${issue.title} down`}
            disabled={index === rows.length - 1}
            onClick={() => accept(moveIssue(db, identity, issues, rows, index, "down"))}
          >
            ↓
          </button>
          <button
            type="button"
            className={open ? "notes-toggle open" : "notes-toggle"}
            aria-label={`Open ${issue.title}`}
            onClick={onOpen}
          >
            open
          </button>
          <button
            type="button"
            className="danger"
            aria-label={`Delete ${issue.title}`}
            onClick={() => accept(removeIssue(db, issue.rowUid))}
          >
            ×
          </button>
        </div>
      </div>
    </li>
  );
}

function TitleField({ db, issue }: { readonly db: IssueDatabase; readonly issue: IssueView }): ReactNode {
  const field = useBufferedField(issue.rowUid, "title", issue.title, (title) => setIssueTitle(db, issue.rowUid, title));
  return (
    <input
      className="issue-title"
      value={field.value}
      aria-label={`Title of ${issue.title}`}
      onChange={(event) => field.onChange(event.target.value)}
      onFocus={field.onFocus}
      onBlur={field.onBlur}
    />
  );
}

/**
 * One issue, its project, its body, and the comments its `hasMany` resolves to, as a modal over
 * the list. The list stays where it was, because a modal `<dialog>` sits in the top layer and
 * scrolls nothing behind it, so closing puts the reader back on the row they came from.
 */
function Detail({
  db,
  identity,
  issue,
  projects,
  onClose,
}: {
  readonly db: IssueDatabase;
  readonly identity: TabIdentity;
  readonly issue: IssueView;
  readonly projects: readonly ProjectView[];
  readonly onClose: () => void;
}): ReactNode {
  const dialog = useRef<HTMLDialogElement>(null);
  const modal = useModal(dialog, onClose);
  const heading = useId();
  const owner = useMemo(() => issues_projectRelation(projects), [projects])(issue);
  // The thread is narrowed in SQL, so only this issue's comments cross the
  // port. `issues_commentsRelation` is what would join them in memory instead.
  const rows = useWeft(useMemo(() => commentsStore(db, issue.id), [db, issue.id]));
  const dirty = uidSet(useWeft(useMemo(() => dirtyCommentsStore(db), [db])));
  const thread = useMemo(() => rows.map((row) => commentView(row, dirty)), [rows, dirty]);

  // The dialog only exists while an issue is open, decided by the row's own control, so the
  // effect opens it as soon as it mounts.
  const { open } = modal;
  useEffect(() => open(), [open]);

  return (
    <dialog
      className="modal detail"
      ref={dialog}
      aria-labelledby={heading}
      onCancel={modal.onCancel}
      onClick={modal.onClick}
    >
      <h2 id={heading}>
        {issue.title}
        <span className="in-project">in {owner?.name ?? "unknown project"}</span>
      </h2>
      <Body db={db} issue={issue} />
      <ol className="comments">
        {thread.map((comment) => (
          <Comment key={comment.id} comment={comment} />
        ))}
      </ol>
      {thread.length === 0 ? <p className="hint">No comments on this issue yet.</p> : null}
      <CommentComposer db={db} identity={identity} issue={issue} thread={rows} />
      <button type="button" className="primary modal-close" onClick={modal.close}>
        Close
      </button>
    </dialog>
  );
}

function Body({ db, issue }: { readonly db: IssueDatabase; readonly issue: IssueView }): ReactNode {
  const field = useBufferedField(issue.rowUid, "body", issue.body, (body) => setIssueBody(db, issue.rowUid, body));
  return (
    <div className={issue.conflicted ? "body conflicted" : "body"}>
      <textarea
        value={field.value}
        rows={Math.max(3, field.value.split("\n").length)}
        placeholder="The issue body merges line by line, so two tabs can write here at once."
        aria-label={`Body of ${issue.title}`}
        onChange={(event) => field.onChange(event.target.value)}
        onFocus={field.onFocus}
        onBlur={field.onBlur}
      />
      {hasConflictMarkers(issue.body) ? (
        <p className="hint bad">
          Two tabs edited the same line, so §4.10 kept both versions verbatim behind markers. Editing the markers away
          resolves it, and there is no conflict record left behind afterwards.
        </p>
      ) : null}
    </div>
  );
}

/**
 * There is nothing to edit here. `comments` is an event log, so §4.4 makes the
 * row append-class from the transaction that wrote it. Codegen emits `create`
 * alone, and the relay refuses a later `set` or `delete` whatever a client
 * sends.
 */
function Comment({ comment }: { readonly comment: CommentView }): ReactNode {
  return (
    <li className="comment">
      <div className="byline">
        <span className="who">{comment.author_label}</span>
        <span className="device">{comment.author_device}</span>
        {comment.dirty ? <span className="badge warn small">unsent</span> : null}
      </div>
      <p className="comment-body">{comment.body}</p>
    </li>
  );
}

function CommentComposer({
  db,
  identity,
  issue,
  thread,
}: {
  readonly db: IssueDatabase;
  readonly identity: TabIdentity;
  readonly issue: IssueView;
  readonly thread: readonly CommentsRow[];
}): ReactNode {
  const [body, setBody] = useState("");
  const add = (): void => {
    const trimmed = body.trim();
    if (trimmed === "") return;
    accept(addComment(db, identity, issue.id, trimmed, thread));
    setBody("");
  };

  return (
    <div className="composer">
      <input
        value={body}
        placeholder="Add a comment"
        aria-label="New comment"
        onChange={(event) => setBody(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") add();
        }}
      />
      <button type="button" className="primary" onClick={add}>
        Comment
      </button>
    </div>
  );
}

/**
 * Clearing the demo, behind a second click.
 *
 * There is no undo, and this sits beside a button people press to read something, so the
 * confirmation is the label. A first click arms it and a second carries it out. Arming lapses,
 * which is what keeps a click made and forgotten from arming the click after it.
 *
 * A reset in another tab retires the scope this one is on, so this is also where a tab hears
 * that and reloads onto the new one.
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

/**
 * The guide is a modal instead of a panel, because it is read once, at the start, and then it
 * is in the way of the thing it is describing.
 */
function Guide(): ReactNode {
  const dialog = useRef<HTMLDialogElement>(null);
  const modal = useModal(dialog);
  const heading = useId();

  return (
    <>
      <footer className="guide-open">
        <button type="button" onClick={modal.open}>
          Things worth trying
        </button>
        <ResetData />
      </footer>
      {/* A sibling of the trigger, kept out of its wrapper, because nesting the dialog inside
          would let `.guide-open button` reach the dialog's own button and repaint it too. */}
      <dialog
        className="modal guide"
        ref={dialog}
        aria-labelledby={heading}
        onCancel={modal.onCancel}
        onClick={modal.onClick}
      >
        <h2 id={heading}>Things worth trying</h2>
        <GuideBody onClose={modal.close} />
      </dialog>
    </>
  );
}

function GuideBody({ onClose }: { readonly onClose: () => void }): ReactNode {
  return (
    <>
      <ul>
        <li>
          <strong>Open a second tab.</strong> It is a second device with its own outbox. File an issue in one and it
          appears in the other within a poll.
        </li>
        <li>
          <strong>Watch the joins move.</strong> Comment in one tab and the count on the issue row in the other tab
          follows, because the count is resolved from rows rather than stored on the issue.
        </li>
        <li>
          <strong>Delete a project with issues in it.</strong> The issues stay, and their project name falls back to{" "}
          <code>unknown project</code>. Nothing cascades: a row that points at a missing row is an ordinary state in a
          syncing database.
        </li>
        <li>
          <strong>Go offline in one tab.</strong> Keep filing and commenting — the unsent count climbs. Come back online
          and it drains.
        </li>
        <li>
          <strong>Edit different fields.</strong> Offline in both: rename an issue in one, cycle its status in the
          other. Both survive, because merging is per field.
        </li>
        <li>
          <strong>Edit different lines of one issue body.</strong> diff3 merges the prose without asking anyone. Edit
          the same line and both versions come back behind markers.
        </li>
        <li>
          <strong>Delete an issue under an unsent comment.</strong> The comment is quarantined, not silently dropped.
        </li>
        <li>
          <strong>Reload.</strong> Local storage is the state, not a cache: unsent work is still there afterwards.
        </li>
      </ul>
      <button type="button" className="primary modal-close" onClick={onClose}>
        Close
      </button>
    </>
  );
}

/** How long a modal's closing animation runs for, in step with the stylesheet. */
const MODAL_CLOSE_MS = 130;

interface Modal {
  readonly open: () => void;
  readonly close: () => void;
  /** Escape, taken over so the closing animation is not skipped. */
  readonly onCancel: (event: SyntheticEvent<HTMLDialogElement>) => void;
  /** A click on the backdrop. */
  readonly onClick: (event: ReactMouseEvent<HTMLDialogElement>) => void;
}

/**
 * A modal `<dialog>`, with the closing animation and focus return this hook adds on top.
 *
 * Escape, the focus trap, the inert backdrop and the top layer are all native to `<dialog>`, and
 * reimplementing any of them over a fixed-position div is easy to get wrong. What is added here
 * is the closing animation, and returning focus to whatever opened the dialog. Current engines
 * already return focus themselves, and recording the opener makes that hold in engines that do
 * not.
 *
 * The element's ref belongs to the caller, which keeps a ref out of this hook's return value and
 * off the render path.
 */
function useModal(dialog: RefObject<HTMLDialogElement | null>, onClosed?: () => void): Modal {
  const ref = dialog;
  const opener = useRef<HTMLElement | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(
    () => () => {
      if (timer.current !== undefined) clearTimeout(timer.current);
    },
    [],
  );

  const open = useCallback((): void => {
    const element = ref.current;
    if (element === null || element.open) return;
    // `instanceof HTMLElement` would read a global that exists only in a browser, and this tree
    // is also rendered where it does not. What matters is whether the element can take focus back.
    const active = document.activeElement as Partial<HTMLElement> | null;
    opener.current = typeof active?.focus === "function" ? (active as HTMLElement) : null;
    element.showModal();
  }, [ref]);

  /**
   * `close()` takes the dialog out of the top layer immediately, so it has to be held open for as
   * long as the stylesheet's closing animation. The marker is set with `setAttribute` instead of
   * through React state, because a class React owns would be reconciled away by the next store
   * update, which lands often here, and the dialog would blink out mid-animation. The close
   * itself runs off a timer instead of `animationend`, because an animation that never fires
   * must not leave a modal stuck open over the page.
   */
  const close = (): void => {
    const element = ref.current;
    if (element === null) return;
    const finish = (): void => {
      element.removeAttribute("data-closing");
      element.close();
      opener.current?.focus();
      onClosed?.();
    };
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      finish();
      return;
    }
    element.setAttribute("data-closing", "");
    if (timer.current !== undefined) clearTimeout(timer.current);
    timer.current = setTimeout(finish, MODAL_CLOSE_MS);
  };

  return {
    open,
    close,
    onCancel: (event) => {
      event.preventDefault();
      close();
    },
    // A click on the backdrop is dispatched to the dialog itself, so "outside" has to be measured
    // instead of assumed. The dialog's own padding is inside its box too.
    onClick: (event) => {
      if (event.target !== event.currentTarget) return;
      const box = event.currentTarget.getBoundingClientRect();
      const outside =
        event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom;
      if (outside) close();
    },
  };
}
/** How long a field waits after the last keystroke before it becomes a transaction. */
const COMMIT_IDLE_MS = 600;

// `Diff3EditorBuffer` keys held edits by address, and this hook is asked about
// one row at a time, so the table is a constant.
const ISSUES = "issues" as Parameters<Diff3EditorBuffer["receiveRemote"]>[0]["tableName"];
type FieldNameOf = Parameters<Diff3EditorBuffer["receiveRemote"]>[0]["fieldName"];

/**
 * A text field that behaves the way a text field has to in a syncing app.
 *
 * Typing is local until you pause, so a whole word becomes one transaction
 * instead of one per keystroke. A value arriving from another tab while you
 * are typing is held by `Diff3EditorBuffer` until you leave the field, so
 * nothing rewrites the text under your caret mid-word.
 */
function useBufferedField(
  rowUid: RowUid,
  field: string,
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
    for (const edit of buffer.current.receiveRemote({
      tableName: ISSUES,
      rowUid,
      fieldName: field as FieldNameOf,
      value,
    })) {
      committed.current = edit.value;
      setDraft(edit.value);
    }
  }, [value, rowUid, field]);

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
    // A keystroke becomes a transaction once the typing stops, and the row can
    // go in between, deleted here or deleted elsewhere and pulled in. The
    // intent is still authored, and §5.19 reconciles the whole transaction
    // against what the next pull says.
    accept(commit(next));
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
      // Nothing of your own to keep, so whatever arrived while you were here applies now.
      const last = held.at(-1);
      if (!edited && last !== undefined) {
        committed.current = last.value;
        setDraft(last.value);
      }
    },
  };
}
