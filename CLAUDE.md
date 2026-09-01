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

Run anything browser-facing in a browser. There is no harness for this yet, so it means building a
demo and driving it headless over the DevTools Protocol by hand. `TODO.md` records what a standing
harness would need to cover.

## Verification

```
pnpm vitest run --exclude 'tests/bughunt-*.test.ts'
pnpm typecheck
pnpm exec eslint .
npx prettier --check .
pnpm --filter weft-docs build
node scripts/comment-check.mjs --all
```

`comment-check.mjs` exits non-zero on its `error` tier. It matches wording, so a clean report leaves
the sentence that is grammatical, on topic, and carries nothing for a reader to find.

Generated artifacts are committed, so a stale one is a failure. Regenerate the demos whenever schema
or codegen output changes:

```
pnpm --filter weftdb-demo-todo --filter weftdb-demo-chat --filter weftdb-demo-issues run generate
```

## Files that are not yours

`BUGHUNT-*.md` and `tests/bughunt-*.test.ts` belong to a separate effort. Never read, edit, or run
them. The vitest exclusion above is not optional.

`TODO.md` and `notes/` are gitignored working documents, written against one commit and never
updated. Nothing in them is authoritative about the current tree.

## Compatibility

Nothing here is released. Rename instead of aliasing, delete instead of deprecating, and change a
wire format, a storage key, or a lock name outright. Do not leave a superseded answer beside the
current one.
