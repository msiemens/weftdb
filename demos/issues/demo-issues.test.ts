/**
 * The issues demo: three collections, three relationships, two devices.
 *
 * What the relationships resolve against is rows this device already holds
 * (§1.2 keeps the relay blind to them), so these assert that a join answers
 * from a synced set rather than that the relay performed one.
 */

import { afterEach, expect, test } from "vitest";
import { RANK_CORE_LIMIT } from "weftdb-demo-shared/rank";
import {
  addComment,
  addIssue,
  addProject,
  commentsStore,
  issuesStore,
  moveIssue,
  nextStatus,
  openIssueApp,
  projectsStore,
  removeIssue,
  setIssueBody,
  setIssueStatus,
  type CommentsRow,
  type IssueApp,
  type IssuesRow,
  type ProjectsRow,
} from "weftdb-demo-issues";
import { schema } from "weftdb-demo-issues/schema";
import { DemoBrowser, eventually, ready } from "../shared/demo-fixtures.ts";

let browser: DemoBrowser | undefined;

afterEach(async () => {
  await browser?.close();
  browser = undefined;
});

function open(name: string): Promise<IssueApp> {
  if (browser === undefined) browser = new DemoBrowser({ schema, demo: "issues" });
  return openIssueApp(browser.window(name), browser.overrides());
}

function watchProjects(app: IssueApp) {
  const store = projectsStore(app.db);
  const stop = store.subscribe(() => undefined);
  return { rows: () => store.getSnapshot() ?? [], stop };
}

function watchIssues(app: IssueApp) {
  const store = issuesStore(app.db);
  const stop = store.subscribe(() => undefined);
  return { rows: () => store.getSnapshot() ?? [], stop };
}

function watchThread(app: IssueApp, issueId: string) {
  const store = commentsStore(app.db, issueId);
  const stop = store.subscribe(() => undefined);
  return { rows: () => store.getSnapshot() ?? [], stop };
}

test("an issue filed on one device reaches the other and keeps its project", async () => {
  const a = await open("tab-a");
  const b = await open("tab-b");
  const projectsA = watchProjects(a);
  const issuesA = watchIssues(a);
  const projectsB = watchProjects(b);
  const issuesB = watchIssues(b);

  await addProject(a.db, a.identity, "Loom firmware", projectsA.rows());
  await eventually(() => projectsA.rows().length === 1, "the project was never written");
  const project = projectsA.rows()[0];

  await addIssue(a.db, a.identity, { projectId: project.id, title: "Shuttle stalls" }, issuesA.rows());

  await eventually(() => issuesB.rows().length === 1, "the issue never reached the second device");
  await eventually(() => projectsB.rows().length === 1, "the project never reached the second device");

  // The `hasOne` resolves on the receiving device against rows it now holds.
  await eventually(() => issuesB.rows()[0]?.project?.name === "Loom firmware", "the project never joined the issue");

  projectsA.stop();
  issuesA.stop();
  projectsB.stop();
  issuesB.stop();
});

test("a project counts the issues its hasMany resolves to", async () => {
  const a = await open("tab-a");
  const projects = watchProjects(a);
  const issues = watchIssues(a);

  await addProject(a.db, a.identity, "Weaving room", projects.rows());
  await eventually(() => projects.rows().length === 1, "the project was never written");
  const project = projects.rows()[0];

  for (const title of ["one", "two", "three"]) {
    await addIssue(a.db, a.identity, { projectId: project.id, title }, issues.rows());
    await eventually(() => issues.rows().some((row) => row.title === title), `${title} was never written`);
  }

  await eventually(() => projects.rows()[0]?.issues.length === 3, "the project never gained its three issues");

  // A second project's issues do not leak into the first's count.
  await addProject(a.db, a.identity, "Other", projects.rows());
  await eventually(() => projects.rows().length === 2, "the second project was never written");
  const other = projects.rows().find((row) => row.name === "Other")!;
  await addIssue(a.db, a.identity, { projectId: other.id, title: "elsewhere" }, issues.rows());
  await eventually(() => issues.rows().length === 4, "the fourth issue was never written");

  await eventually(
    () => projects.rows().find((row) => row.id === project.id)?.issues.length === 3,
    "the first project's count changed",
  );
  await eventually(() => projects.rows().find((row) => row.id === other.id)?.issues.length === 1, "the other count");

  projects.stop();
  issues.stop();
});

test("a comment thread is narrowed to its issue and reaches the other device", async () => {
  const a = await open("tab-a");
  const b = await open("tab-b");
  const projects = watchProjects(a);
  const issues = watchIssues(a);

  await addProject(a.db, a.identity, "Loom firmware", projects.rows());
  await eventually(() => projects.rows().length === 1, "the project was never written");
  const project = projects.rows()[0];

  for (const title of ["first issue", "second issue"]) {
    await addIssue(a.db, a.identity, { projectId: project.id, title }, issues.rows());
    await eventually(() => issues.rows().some((row) => row.title === title), `${title} was never written`);
  }
  const first = issues.rows().find((row) => row.title === "first issue")!;
  const second = issues.rows().find((row) => row.title === "second issue")!;

  const threadA = watchThread(a, first.id);
  await addComment(a.db, a.identity, first.id, "on the first", threadA.rows());
  await addComment(a.db, a.identity, second.id, "on the second", []);

  await eventually(() => threadA.rows().length === 1, "the comment never landed on its issue");
  expect(threadA.rows()[0]?.body).toBe("on the first");
  expect(threadA.rows()[0]?.author_label).toBe(a.identity.label);

  const threadB = watchThread(b, first.id);
  await eventually(
    () => threadB.rows().some((row) => row.body === "on the first"),
    "the comment never reached the second device",
  );
  // The other issue's comment stays out of this thread.
  expect(threadB.rows().map((row: CommentsRow) => row.body)).not.toContain("on the second");

  projects.stop();
  issues.stop();
  threadA.stop();
  threadB.stop();
});

test("status cycles through the values the schema declares", async () => {
  const a = await open("tab-a");
  const b = await open("tab-b");
  const projects = watchProjects(a);
  const issues = watchIssues(a);
  const issuesB = watchIssues(b);

  await addProject(a.db, a.identity, "Loom firmware", projects.rows());
  await eventually(() => projects.rows().length === 1, "the project was never written");
  await addIssue(a.db, a.identity, { projectId: projects.rows()[0].id, title: "Cycle me" }, issues.rows());
  await eventually(() => issues.rows().length === 1, "the issue was never written");

  expect(issues.rows()[0]?.status).toBe("open");
  await setIssueStatus(a.db, issues.rows()[0].rowUid, nextStatus("open"));
  await eventually(() => issues.rows()[0]?.status === "started", "the status never moved");
  await eventually(() => issuesB.rows()[0]?.status === "started", "the status never reached the other device");

  projects.stop();
  issues.stop();
  issuesB.stop();
});

test("two devices editing different lines of one body both keep their work", async () => {
  const a = await open("tab-a");
  const b = await open("tab-b");
  const projects = watchProjects(a);
  const issuesA = watchIssues(a);
  const issuesB = watchIssues(b);

  await addProject(a.db, a.identity, "Loom firmware", projects.rows());
  await eventually(() => projects.rows().length === 1, "the project was never written");
  await addIssue(
    a.db,
    a.identity,
    { projectId: projects.rows()[0].id, title: "Body merge", body: "one\ntwo\nthree" },
    issuesA.rows(),
  );
  await eventually(() => issuesB.rows()[0]?.body === "one\ntwo\nthree", "the body never reached the second device");

  await ready(a);
  await ready(b);
  await a.db.setOnline(false);
  await b.db.setOnline(false);
  await eventually(() => !a.db.status().online && !b.db.status().online, "a device never went offline");

  await setIssueBody(a.db, issuesA.rows()[0].rowUid, "ONE\ntwo\nthree");
  await setIssueBody(b.db, issuesB.rows()[0].rowUid, "one\ntwo\nTHREE");

  await a.db.setOnline(true);
  await b.db.setOnline(true);

  await eventually(
    () => issuesA.rows()[0]?.body === "ONE\ntwo\nTHREE" && issuesB.rows()[0]?.body === "ONE\ntwo\nTHREE",
    `the body did not merge: A=${JSON.stringify(issuesA.rows()[0]?.body)} B=${JSON.stringify(issuesB.rows()[0]?.body)}`,
    20_000,
  );

  projects.stop();
  issuesA.stop();
  issuesB.stop();
});

test("reordering moves one issue within the list it is shown in", async () => {
  const a = await open("tab-a");
  const projects = watchProjects(a);
  const issues = watchIssues(a);

  await addProject(a.db, a.identity, "Loom firmware", projects.rows());
  await eventually(() => projects.rows().length === 1, "the project was never written");
  const project = projects.rows()[0];
  for (const title of ["alpha", "beta", "gamma"]) {
    await addIssue(a.db, a.identity, { projectId: project.id, title }, issues.rows());
    await eventually(() => issues.rows().some((row) => row.title === title), `${title} was never written`);
  }
  expect(issues.rows().map((row: IssuesRow) => row.title)).toEqual(["alpha", "beta", "gamma"]);

  await moveIssue(a.db, a.identity, issues.rows(), issues.rows(), 0, "down");

  await eventually(
    () => issues.rows()[0]?.title === "beta",
    `the move did not reorder: ${issues
      .rows()
      .map((row: IssuesRow) => row.title)
      .join(",")}`,
  );

  projects.stop();
  issues.stop();
});

/**
 * `rank` orders every issue, and the rail and the status filter narrow what the
 * arrows move within. A respacing spread over the rows on screen alone holds
 * their order and the order of the rows filtered out of them, and lets the two
 * interleave differently, so the move is given both lists.
 *
 * Growing a key past the limit takes about sixteen hundred rows or a few
 * hundred moves at one spot, so the grown keys are handed to the move instead.
 */
test("a move inside a filtered list respaces around the issues the filter hides", async () => {
  const a = await open("tab-a");
  const projects = watchProjects(a);
  const issues = watchIssues(a);

  await addProject(a.db, a.identity, "Loom firmware", projects.rows());
  await eventually(() => projects.rows().length === 1, "the first project was never written");
  await addProject(a.db, a.identity, "Weaving room", projects.rows());
  await eventually(() => projects.rows().length === 2, "the second project was never written");
  const loom = projects.rows().find((row: ProjectsRow) => row.name === "Loom firmware")!;
  const room = projects.rows().find((row: ProjectsRow) => row.name === "Weaving room")!;

  // Filed alternately, so the two projects interleave in rank order and a
  // respacing of one of them has the other's rows to cross.
  const filings = [
    { project: loom, title: "loom one" },
    { project: room, title: "room one" },
    { project: loom, title: "loom two" },
    { project: room, title: "room two" },
  ];
  for (const filing of filings) {
    await addIssue(a.db, a.identity, { projectId: filing.project.id, title: filing.title }, issues.rows());
    await eventually(() => issues.rows().some((row) => row.title === filing.title), `${filing.title} was never filed`);
  }
  expect(issues.rows().map((row: IssuesRow) => row.title)).toEqual(["loom one", "room one", "loom two", "room two"]);

  const grown = issues.rows().map((row, index) => ({
    ...row,
    rank: `${"z".repeat(RANK_CORE_LIMIT)}${String.fromCharCode(0x41 + index * 2)}:${a.identity.deviceId}`,
  }));
  const shown = grown.filter((row) => row.project_id === loom.id);

  await moveIssue(a.db, a.identity, grown, shown, 0, "down");

  await eventually(
    () => issues.rows().filter((row) => row.project_id === loom.id)[0]?.title === "loom two",
    () =>
      `the move did not reorder the list on screen: ${issues
        .rows()
        .map((row) => row.title)
        .join(",")}`,
  );
  expect(issues.rows().map((row: IssuesRow) => row.title)).toEqual(["room one", "loom two", "loom one", "room two"]);

  projects.stop();
  issues.stop();
});

test("an issue's comments reach the other device through its include, and leave other issues untouched", async () => {
  const a = await open("tab-a");
  const b = await open("tab-b");
  const projects = watchProjects(a);
  const issuesA = watchIssues(a);
  const issuesB = watchIssues(b);

  await addProject(a.db, a.identity, "Loom firmware", projects.rows());
  await eventually(() => projects.rows().length === 1, "the project was never written");
  const project = projects.rows()[0];
  for (const title of ["first issue", "second issue"]) {
    await addIssue(a.db, a.identity, { projectId: project.id, title }, issuesA.rows());
    await eventually(() => issuesA.rows().some((row) => row.title === title), `${title} was never written`);
  }
  await eventually(
    () => issuesB.rows().length === 2 && issuesB.rows().every((row) => row.project?.name === "Loom firmware"),
    "the issues never reached the second device with their project",
  );
  const first = issuesA.rows().find((row) => row.title === "first issue")!;
  const second = () => issuesB.rows().find((row) => row.title === "second issue")!;
  const untouched = second();

  await addComment(a.db, a.identity, first.id, "on the first", first.comments);

  await eventually(
    () => issuesB.rows().find((row) => row.title === "first issue")?.comments.length === 1,
    "the comment never joined its issue on the second device",
  );
  expect(second().comments).toBe(untouched.comments);

  projects.stop();
  issuesA.stop();
  issuesB.stop();
});

test("a deleted issue leaves both devices and its project's count", async () => {
  const a = await open("tab-a");
  const b = await open("tab-b");
  const projects = watchProjects(a);
  const issuesA = watchIssues(a);
  const issuesB = watchIssues(b);

  await addProject(a.db, a.identity, "Loom firmware", projects.rows());
  await eventually(() => projects.rows().length === 1, "the project was never written");
  const project: ProjectsRow = projects.rows()[0];
  await addIssue(a.db, a.identity, { projectId: project.id, title: "Doomed" }, issuesA.rows());
  await eventually(() => issuesB.rows().length === 1, "the issue never reached the second device");

  await removeIssue(a.db, issuesA.rows()[0].rowUid);

  await eventually(() => issuesB.rows().length === 0, "the delete never reached the second device");
  await eventually(() => projects.rows()[0]?.issues.length === 0, "the project's count never dropped");

  projects.stop();
  issuesA.stop();
  issuesB.stop();
});
