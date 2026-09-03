# Working in this repository

Project rules. The global rules in `~/.claude/CLAUDE.md` also apply and are not repeated here.

## Prose in Markdown

`docs/STYLE.md` governs everything under `docs/src/content/docs/**`. Read it before editing any page
there, every time. Its register cannot be inferred from the surrounding text.

Run the checker on every page you touch:

```
node scripts/style-check.mjs docs/src/content/docs/concepts/scopes.md ...
```

Fix the hits in prose you wrote. Leave pre-existing hits alone; §4 forbids reflowing a paragraph for
an unrelated edit, so a page you touched can still report hits that are not yours. List them in your
report.

A clean report covers the mechanical checks only. The checker does not evaluate register. It does not
check whether a heading is a noun phrase on a concept page and a gerund on a guide, whether a
sentence is rhetorical contrast, whether a paragraph justifies a feature's absence, or whether a
sample runs as written. Read the sibling pages before inventing a heading.

`STYLE.md` does not govern `DESIGN.md`, package READMEs, source comments, commit messages,
`TODO.md`, or `notes/`. Those use a looser voice. Keep the two registers separate in both
directions.

## Code comments

You are most strictly prohibited from writing ANY comments in source code OTHER THAN brief comments that
refer to a specific spec section. You MAY NOT narrate your reasoning behind a function's design or
implementation.

## Briefing subagents

Launch every subagent as a Sonnet agent. Pass `model: "sonnet"` on the `Agent` tool, whatever the
agent type or the size of the task.

Do not ask an agent to justify its decisions in its report. A brief that says "say why" produces
justification-shaped comments in the source, because the agent writes the reasoning while working and
the source is where it is working. `on purpose`, a contrast defending an unquestioned choice, and a
comment whose subject is the export surface all trace back to a brief that asked for reasons.

Ask for what happened:

- what changed, by file
- what was deleted, and the line count
- which tests were verified to discriminate, and what was broken to prove each one
- what turned out to be wrong in the spec once they reached it
- what was left undone

Where a judgement needs explaining, ask for the alternatives and the evidence, and state in the same
sentence that it belongs in the report and not in the tree.

Give every agent `node scripts/comment-check.mjs <files>` as a required step, and run it against
their output before accepting the work. The brief alone is not sufficient.

Tell every agent to regenerate the demo artifacts before doing anything else:

```
pnpm codegen
```

A worktree checks out tracked files only, so without this the demo suites fail and `typecheck` and
`eslint` report errors an agent then has to reason around and explain in its report. Every one of
those reports so far has spent paragraphs on it.

`pnpm codegen` runs all four generators. The demos are not the only one: `codegen/fixtures/`,
`examples/browser/` and `tests/e2e/playwright/fixture/` each generate into an untracked
`generated/`, and `typecheck` compiles all three.

Tell every agent to write temporary files (scripts, query files, intermediate output) to
`$CLAUDE_JOB_DIR/tmp`, never to `/tmp`. Parallel jobs share `/tmp` and clobber each other's files.
That directory already exists; nothing needs creating.

Bound every test run an agent makes: `timeout 300 pnpm vitest run <file> --testTimeout=15000`. An
unsettled promise hangs the runner instead of failing it, and an unbounded run costs minutes before
producing any information.

Partition scopes by directory and state the boundary explicitly. Agents that spawn their own forks
drift outside their scope and collide with each other. Verify each agent's claims against the tree
rather than accepting its report; two agents in one sweep reported clean scopes that were not clean.

Do not redirect a running agent to a different task. An agent briefed to distrust injected
instructions treats the redirect as one and continues with its original task. Stop it and dispatch a
new one.

## Tests

A test lives with what it tests:

| Subject                                  | Where                                        |
| ---------------------------------------- | -------------------------------------------- |
| one module                               | beside it, `packages/weftdb/src/<module>/`   |
| the library across modules               | `tests/`                                     |
| a package other than `weftdb`            | that package, or its demo under `demos/`     |
| a browser                                | `tests/e2e/playwright/`                      |

`tests/world/` and `tests/quint/` hold harnesses, not tests. `src/` is what the package ships, so
nothing but the library and its colocated unit tests belongs there.

`pool: "forks"` in `vitest.config.ts` is for the files that spawn a child process, named there in one
list. SQLite bindings run under threads throughout and are not a reason to fork.

Verify every new test discriminates: break the code it covers, confirm the test goes red, restore the
code. Report which tests you verified and what you broke. A test that passes against broken code
certifies the bug.

Assert the property the code must hold. A count of how many times something was published is usually
incidental; that no two consecutive values repeat is usually the property.

## What a green suite does not prove

These defects shipped past a full green run because Node and a browser differ:

- **Port lifecycle.** Node's `MessagePort` starts when a listener is attached; a browser's needs
  `start()`. Every follower would have waited for ever on an answer already sent.
- **Bundling.** `"sideEffects": false` let a bundler drop a worker entry point, producing a 0-byte
  `SharedWorker`.
- **Integration at a seam.** Tests registered statements by hand, so the path the React hook took was
  never exercised, and every compiled query rendered empty in a browser.
- **Close events.** `MessagePort` fires `close` under `node:worker_threads` and in no browser, so a
  green suite asserted that a tab notices its dead `SharedWorker` while every browser left it
  unaware.

Where a test fake can model the browser's weaker guarantee, write it that way. That catches this
class of defect without a browser.

Run anything browser-facing in a browser:

```
pnpm test:e2e:browser
```

Eight Playwright specs against real Chromium, in `tests/e2e/playwright/`. `shared-worker` and
`refresh-quarantine` cover port lifecycle and close events, `multi-client` covers the seam, and any
real page load covers bundling, so all four classes above have a standing check. Run it for a change
to storage, the worker boundary, the transport, or a driver.

## Verification

```
pnpm vitest run
pnpm typecheck
pnpm exec eslint .
npx prettier --check .
pnpm --filter weft-docs build
node scripts/comment-check.mjs --all
```

`comment-check.mjs` exits non-zero on its `error` tier. It matches wording, so a clean report leaves
the sentence that is grammatical, on topic, and carries nothing for a reader to find.

Most generated artifacts are ignored by `.gitignore`'s `generated` rule; `client.sql` and
`mutators.ts` are tracked only because they predate it. So a fresh checkout or worktree is missing
`client.ts`, `database.ts`, `hooks.ts` and `weft.lock.json`, and the demo suites fail until they are
built. The demos are not the only generator: `codegen/fixtures/generated/`,
`examples/browser/generated/` and `tests/e2e/playwright/fixture/generated/` are untracked too, and
`typecheck` compiles all three. Regenerate after a fresh checkout, and whenever schema or codegen
output changes:

```
pnpm codegen
```

## Files that are not yours

`BUGHUNT-*.md` belongs to a separate effort. Never read or edit it.

`TODO.md` and `notes/` are gitignored working documents, written against one commit and never
updated. Nothing in them is authoritative about the current tree.

## Compatibility

Nothing here is released. Rename instead of aliasing, delete instead of deprecating, and change a
wire format, a storage key, or a lock name outright. Do not leave a superseded answer beside the
current one.
