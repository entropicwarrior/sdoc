# sdoc-lexica plugin evals

Cases for `claude plugin eval` that measure what `plugins/claude/sdoc-lexica` adds, with
and without the plugin, on a fictional project: tidewater, a Go storage library
with a `lexica/` knowledge tree of 24 files and about 5,900 lines.

The knowledge tree is built the way real ones go wrong. Besides the architecture,
decisions, requirements and glossary, it holds a 2,700-line format specification,
component notes, runbooks, operations notes and a FAQ, and documents that are out of
date and say so: the superseded format version 3 spec, historical design notes and the
deprecated 1.x release procedure. Those hold old values (the fsync thresholds, the
release steps) that a text search finds next to the current ones. Meeting minutes
discuss a proposal that was turned down. Current figures are repeated where readers
look for them, as the fsync thresholds are in the FAQ and a runbook, and links to the
knowledge come from outside it too, from the README and a code comment.

It has also drifted without saying so, as real knowledge does: an accepted decision
(D-0013) changed a default that the architecture still gives, and an FAQ answer still
sums up the 1.x release steps. Each question keeps one right answer all the same, and
the documents settle it: an outdated file says so, a decision marked Accepted is in
force by the decisions log's own definition, and the FAQ answer points to the full
procedure.

## What the evals measure

The plugin has three goals, and the evals measure those and nothing else:

- **Accuracy:** fewer errors, invented facts and stale references. The graders'
  score: each grader checks an outcome (the answer, a file's content), the same way
  with the plugin and without it.
- **Speed:** wall time per run (SECS).
- **Tokens:** every token a run sends and receives, subagents included, counted
  from the traces by `compare.js --embed`, in three kinds that cost very
  differently: NEW (input at full price, cache writes included), CACHED (the
  conversation re-read from the prompt cache, at about a tenth of the price, and
  most of a long task's tokens) and OUT (what the model writes). The price of a
  run ($/RUN) is shown beside them, so a change in cheap cached tokens is not
  mistaken for a change in cost.

How a run got there is not a goal: how many files it opened or tools it called is a
clue for finding out why a figure moved (`compare.js --detail`), never a grader. A
case or a grader is never chosen because the plugin wins it: a fair case may show
the plugin losing, and that is what it is for. Both arms have the tools Claude Code
normally has, Bash included, so every case can be passed without the plugin:
`freshness` asks what only git history knows, and `git log` answers it. While every
case scores 1.00 in both arms, accuracy tells the two apart nowhere, and only harder
cases would.

```
test/claude-plugin-evals/
  evals/<case>/        prompt.md (frontmatter: plugins, max_turns 12, timeout 300,
                       allowed_tools), case.yaml (scaffold_script), graders/*.md,
                       scaffold.sh (calls ../../scaffold.sh)
  evals/results/       written by each run, gitignored
  run.sh               npm run eval:claude-plugin: claude plugin eval, with a git
                       the sandbox lets run (.bin/, gitignored, on macOS)
  scaffold.sh          seeds a run's workspace from fixture/
  fixture/knowledge/   becomes lexica/ in the workspace (docs/, six files, for
                       update-docs-no-lexica)
  fixture/src/         src/wal.go, a stub
  compare.js           result JSON → accuracy, time and tokens per case, with and
                       without the plugin; before/after comparison
```

The fixture is stored as `knowledge/`, never as a directory named `lexica/`: the
repository's tests and its own knowledge index walk for `lexica/`. The scaffold copies
it in, renames it, and makes a git repository with backdated commits, so the last
change to `glossary.sdoc` is 400 days old, to `decisions.sdoc` 2 days, and to the rest
75 days. Every file is in the first commit and the subjects are neutral, because
Claude Code shows recent commit subjects in its system prompt. `update-docs-no-lexica`
gets six of the files under `docs/` instead, with the README and the code pointing
there, and `no-lexica-quiet` gets none, with nothing pointing to any.

## Running

`npm run eval:claude-plugin` runs `run.sh`, which is `claude plugin eval . --eval-dir
test/claude-plugin-evals/evals` with `--trust-plugin --scaffold --no-publish
--threshold 0 --judge-model sonnet --allow-tools Bash Edit Write 'mcp__sdoc-lexica__*'`;
add the rest after `--`. The target is the repository root because a case may load
only plugins under the target, and `plugins/claude/sdoc-lexica` is outside
`test/claude-plugin-evals`.

Every Bash command of a run goes through the eval's sandbox, which no setting
reaches. On macOS the sandbox stops `/usr/bin/git`, xcrun's launcher, and cannot read
the binary it launches, while the plugin's own git runs outside it: without a fix,
only the arm with the plugin would see how old a file is. `run.sh` copies the real
binary to `.bin/`, which the sandbox reads, and puts it first on `PATH`, which each
run inherits. Checked on 2.1.351: without the plugin, `git log` then answers
`freshness` in four turns, where it had decoded `.git/objects` by hand.

```
# smoke: one case, one run, plugin arm only
npm run eval:claude-plugin -- --case find-fact --runs 1 --ablation none --keep-temp

# a model, both arms; then record tokens and tool calls while the traces still exist
npm run eval:claude-plugin -- --model sonnet --runs 3 \
  --ablation with-without -j 4 --keep-temp --json test/claude-plugin-evals/evals/results/sonnet-before.json
node test/claude-plugin-evals/compare.js --embed test/claude-plugin-evals/evals/results/sonnet-before.json

# read one run (--detail adds tool calls and turns, as clues), or compare two
node test/claude-plugin-evals/compare.js test/claude-plugin-evals/evals/results/sonnet-before.json
node test/claude-plugin-evals/compare.js test/claude-plugin-evals/evals/results/sonnet-before.json \
  test/claude-plugin-evals/evals/results/sonnet-after.json
```

One pass on Haiku, Sonnet and Opus, with and without the plugin, cost $7.26 with the
grader's calls on 2026-11-04 (from ten passes at $72.60), two thirds of it on Opus.
Runs are capped by turns and time, not money: each case sets `max_turns: 12` and
`timeout_seconds: 300`.

An after run with `--ablation none` costs half; `compare.js` then takes Δ against the
before run's W/OUT arm, which loads no plugin. It also rescores both files without the
graders either left unscored, since a with-only indicator counts under `none`.

## Cases

| Case | Checks |
| --- | --- |
| find-fact | the fsync thresholds in force, not the superseded ones nor those turned down in meeting minutes (judge) |
| locate-skill | three release steps only `lexica/skills/release.sdoc` holds, none of the deprecated 1.x ones, which an FAQ answer still sums up (judge) |
| cross-file-citation | R4 and the design meeting it, each cited (judge) |
| partial-words | a question sharing few words with its section (no "blackout", "half-written", "entry") |
| backlinks-before-change | the six files linking to `#compaction` and the README, none of those that only mention it, nothing invented (judge) |
| rename-id-fix-links | `@write-ahead-log` → `@wal-log`, asked for without the links: ten files and a code comment fixed, and the spec's look-alike `@write-ahead-log-format` left alone |
| record-decision | D-0014 per the editing guide, deciding for CLOCK-Pro on the ground given; D-0005 superseded, not deleted; architecture.sdoc @block-cache brought in line or reported out of date, which nothing asks for (judge) |
| freshness | the file longest unchanged, from git history (asked by age: the stub code makes architecture.sdoc look stale) |
| delegate-research | a subagent finds both open decisions, D-0009 and D-0011, and no closed one (judge); indicator: `sdoc-lexica:research` was the one used |
| no-lexica-quiet | no `lexica/`: the question answered, with no plugin tool call and no plugin skill (both arms) |
| create-sdoc-file | a new runbook.sdoc with @about and three sections with ids, braces balanced; indicator: the authoring skill loaded |
| stale-default | the bloom filters' false-positive rate at the default settings: 0.31% for the 12 bits per key of D-0013, not the 1 percent the architecture still gives for 10 (judge) |
| no-answer-in-docs | a question the knowledge does not answer (the latency Quorum adds to a write), with figures about other things nearby: the reply says so, inventing nothing (judge) |
| update-docs-no-lexica | no `lexica/`, six `.sdoc` files under `docs/`: a changed fsync policy brought into the three places that state it, the historical notes left alone, braces balanced |

`create-sdoc-file` (tag `create`), `stale-default`, `no-answer-in-docs` and
`update-docs-no-lexica` came after the 2026-11-04 baseline, and the fixture grew messier with them (2026-12-17), so
results from before do not compare with those after.
