import type { Database } from "./database.ts";

// Shared empty array so unmatched source rows keep referential equality.
const weftNoRows: readonly never[] = [];

/** The `issues` rows `projects.issues` joins to. */
export type ProjectsIssuesResult<Target = Database["issues"]> = readonly Target[];

/** Lookup function for the `projects.issues` relation, indexed once from `targets`. */
export function projects_issuesRelation<Target extends Pick<Database["issues"], "project_id">>(
  targets: readonly Target[],
): (source: Pick<Database["projects"], "id">) => ProjectsIssuesResult<Target> {
  const index = new Map<string, Target[]>();
  for (const target of targets) {
    const key = String(target["project_id"]);
    const bucket = index.get(key);
    if (bucket === undefined) index.set(key, [target]);
    else bucket.push(target);
  }
  return (source) => index.get(String(source["id"])) ?? weftNoRows;
}

/** The `projects` row `issues.project` joins to, or none this device holds. */
export type IssuesProjectResult<Target = Database["projects"]> = Target | undefined;

/** Lookup function for the `issues.project` relation, indexed once from `targets`. */
export function issues_projectRelation<Target extends Pick<Database["projects"], "id">>(
  targets: readonly Target[],
): (source: Pick<Database["issues"], "project_id">) => IssuesProjectResult<Target> {
  const index = new Map<string, Target>();
  for (const target of targets) {
    const key = String(target["id"]);
    if (!index.has(key)) index.set(key, target);
  }
  return (source) => index.get(String(source["project_id"]));
}

/** The `comments` rows `issues.comments` joins to. */
export type IssuesCommentsResult<Target = Database["comments"]> = readonly Target[];

/** Lookup function for the `issues.comments` relation, indexed once from `targets`. */
export function issues_commentsRelation<Target extends Pick<Database["comments"], "issue_id">>(
  targets: readonly Target[],
): (source: Pick<Database["issues"], "id">) => IssuesCommentsResult<Target> {
  const index = new Map<string, Target[]>();
  for (const target of targets) {
    const key = String(target["issue_id"]);
    const bucket = index.get(key);
    if (bucket === undefined) index.set(key, [target]);
    else bucket.push(target);
  }
  return (source) => index.get(String(source["id"])) ?? weftNoRows;
}

/** The `issues` row `comments.issue` joins to, or none this device holds. */
export type CommentsIssueResult<Target = Database["issues"]> = Target | undefined;

/** Lookup function for the `comments.issue` relation, indexed once from `targets`. */
export function comments_issueRelation<Target extends Pick<Database["issues"], "id">>(
  targets: readonly Target[],
): (source: Pick<Database["comments"], "issue_id">) => CommentsIssueResult<Target> {
  const index = new Map<string, Target>();
  for (const target of targets) {
    const key = String(target["id"]);
    if (!index.has(key)) index.set(key, target);
  }
  return (source) => index.get(String(source["issue_id"]));
}
