---
name: capacity
description: "Plan a dispatch host's account mix from what its accounts, stages and models spent (jig dispatch capacity), in an offline scenario simulator. Not for one pull request's state (use operator)."
argument-hint: "[--days n] [--ai-review-db path]... [--snapshot file] [--catalog file]"
allowed-tools: "Read Edit Write Bash(bun *) Bash(jig dispatch capacity *)"
---

# Capacity: what the fleet spends, and what a mix of plans would carry

A dispatch host runs pickups, drive re-arms, follow-ups, steward passes and
takeovers on several accounts, beside a person's own sessions and, where a
team runs one, an external reviewer. This skill answers, from what the host
already recorded and without asking a model to read transcripts: where do
the tokens and agent-hours go, how much downstream work does each pickup
bring, which account runs into its walls, and what mix of plans would carry
more development throughput within a budget.

It has two parts:

- **The report**: `jig dispatch capacity`, a read-only command that writes
  the `capacity-snapshot/v1` report from the host's dispatch state, tick
  receipts, machine file and session files. Its fields are in the
  [README](README.md#the-report).
- **The simulator**: one self-contained HTML page, seeded with the report
  and the plan catalog, where a person scales development throughput and
  edits the account mix.

### Paths and working directory

`${CLAUDE_SKILL_DIR}` in the commands below stands for the absolute path of
the directory containing this `SKILL.md`. Claude Code fills it in. In any
other harness, replace it with that path yourself before running a command:
a shell would expand the unset variable to an empty string.

Run every command from the root of a repository (the page goes under its
`.context/`), or pass `--out`.

## Steps

1. Read the terminal summary first, for the user and for you: run
   `jig dispatch capacity --days 14`. Add `--ai-review-db <path>` once per external reviewer's
   [review-usage export](references/review-usage-schema.md) the user names.
   Never point it at a reviewer's own database: it reads only the export.
   Exit 1 means an input did not read; report its message as it is.
2. Write the simulator page:

   ```bash
   bun "${CLAUDE_SKILL_DIR}/scripts/capacity.ts" --days 14
   ```

   It collects the same report the command prints (the same code, not a
   second reading), reads the catalog, and prints the page's path, by
   default `.context/capacity/capacity.html`. Give the user that path; it
   works offline in a browser or an inline frame. The page names accounts
   and models, never prompts or credentials; still, ask before publishing
   it. `--snapshot <file>` renders a report saved from
   `jig dispatch capacity --json` instead.
3. Summarise for the user in a few lines: the findings, the stage that
   spends most, the coupling ratios (re-arms and follow-ups per pickup),
   the account with the highest safety-ceiling or wall share, and what the
   simulator says the current mix sustains. Name what is unknown (an
   account whose tokens were unread, plans with no weekly tokens) rather
   than guessing.

## The plan catalog

The shipped catalog is `${CLAUDE_SKILL_DIR}/catalog/plans.yaml`: each
plan's price, the tiers it serves, the seat limit and terms its vendor
states, every one with the page it was read from and the day. A value the
page did not state is `null`, and the simulator says it is unknown. No plan
in it is a default or a recommendation.

The machine's own file, `~/.jig/capacity-plans.yaml` (or `--catalog`),
has the same shape: a plan or trap with a shipped id replaces it, a new id
adds one, `replace_defaults: true` drops the shipped ones, and `accounts`
names each dispatch account's plan, so the simulator starts from the real
mix. Vendors state allowances relative to other plans, not in tokens, so
`weekly_tokens` is the user's own figure; for a Codex account the page
estimates one from its weekly quota reading.

## Refreshing prices and terms

Only when the user asks. For each plan whose page you are to check, read
its `source.url` with the tool the session has for web pages, and change a
value only when the page states it. Write the day you read it in
`read_on`, set a value the page no longer states to `null`, and quote a
term as the page words it. Write the changes to the machine's file, not to
the shipped catalog, unless the user is changing Jig itself. Never fill a
price from memory.

## Reading the simulator

- **Coupled stages** (`pickup`, `rearm`, `followup`, `takeover`,
  `ai-review`) scale with the development multiplier; `steward` and
  `interactive` stay as measured.
- **Tiers**: frontier (M0's strategic and judgment), mid (execution),
  mechanical (scout); a model outside Jig's model families is
  unclassified, and any plan may serve it. A tier is served only by the
  plans that cover it, so spare mid capacity does not hide a frontier
  deficit.
- **Max sustainable dev multiplier** is the largest multiplier with no
  deficit in any tier; the **primary bottleneck** is the tier that runs
  short first above it and the stage bringing most of that tier's work.
- **Guardrails** list the monthly cost against the budget, a plan's seat
  limit per person, the terms its vendor states, one account holding most
  of a tier, and the catalog's traps for a model on a plan.

## Fail closed

The report changes nothing and makes no network call. A review export that
does not open, is in another schema or of an unknown version is refused
with its path; a catalog file with a field of the wrong shape is refused
with the file and the field. Report either as it is; do not work around
it.
