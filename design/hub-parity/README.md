# Workflow parity cases for the hosted hub

The hosted hub replaces the plugin's own dispatching, so every workflow
a team relies on today must keep working after the switch, and the
switch itself must never let two systems act on the same work. Before
anyone compares replacement packages, there has to be a fixed set of
cases that says what each workflow does today and what the new hub
must do with the same history. These cases are that set.

They serve the [parity step](../hosted-hub.md#proving-parity-before-the-cutover)
of the [build order](../hosted-hub.md#build-order). They change nothing in
the shipped plugin: the record, the reference model and the checks live
in this folder and in `tools/design/hub-parity/`.

## What is recorded

- [The workflow inventory](workflows.json) lists every workflow this tree
  supports: each skill, agent and hook of the plugin, each command of the
  standalone harness's `jig` (run from `packages/harness/src/main.ts`) and its
  subcommands, and each dispatcher action in the
  protocol's
  [parity mapping](../hub-protocol/catalog.md#complete-surviving-dispatcher-action-parity-mapping).
  The inventory's reference is the captured release, so it keeps
  describing that release when the tree drops a command, provided the
  tree's own listing succeeds: a failed `jig --help`, or a failed help of
  any command it lists, stops the comparison and fails the check even
  with a complete captured release. An entry therefore stays for every
  workflow of the tree, of a captured release, or of the dispatcher
  action mapping, until its cutover retires it; a workflow the
  tree adds fails the check until the workflow is mapped. Each entry names the installed
  entry point, the arguments it installs, its inputs, the observable
  result, its failure cases, the duties it carries and the acceptance
  evidence, and maps it either to
  reproducible cases or to an explicit
  [cutover retirement](../hub-protocol/catalog.md#explicit-cutover-retirements),
  naming the row of that table that retires it.
- [The release baseline](#the-release-baseline) records what each
  captured full release installs, in [`release-baseline.json`](release-baseline.json)
  and `releases/`.
- The cases in `cases/` are portable scenarios. Each holds a synthetic
  history of source observations under a controlled clock (every event
  carries its second from the case's start), explicit enrollment of
  sandbox targets, isolated `sandbox://` receivers, the released
  plugin's recorded baseline and the differences the switch is expected
  to show. An event's `via`, or an `exercise` event's `workflow`, names the
  workflow whose action or duty it exercises: every workflow a case is
  mapped to must be named by one of its events, and an event may name
  only a workflow mapped to that case. An `exercise` event names the
  workflow's duty, its outcome and the observable result it asserts; a
  `via` tag alone is not evidence that a workflow runs. Every workflow's
  documented result, duties and failures must be exercised by such
  events in its mapped cases. These events are assertions checked against
  the workflow inventory, not rows of the model's outcome.

A round-based task carries an `attempt` number on its source
observation. Its intended effect is identified by the task, the work and
that attempt, so a second review round, CI attempt or retry starts its
own effect while the earlier attempt's receipt stays recorded.

A case starts a new, empty hub. Only its enrollment and the authorized
source observations populate it: a case has no field for legacy files,
imported data or identities carried over from the plugin, and the check
refuses any field outside the case format, at the top level or inside
enrollment, inherited state, events and differences. Work is known by its source identity
(`target#item`), never by a plugin record.

## Startup and replay conditions

Two startup cases are kept apart. [Fresh startup](cases/fresh-startup.json)
begins with no plugin stores at all. [Overlap](cases/overlap-takeover.json)
begins on targets an earlier writer still holds: that writer is unfenced,
one item carries an active hold, and two effects it sent are uncertain.
The overlapping target stays paused until the writer is
[fenced](../../GLOSSARY.md#fencing) and every inherited effect is
settled from source evidence; the hold carries over as a blocker; a
target with no overlap starts at once.

The replay cases cover a lost reply (one possibly-sent effect, no second
send, even across a crash), source events delivered out of order, a
narrowed grant, a stopped fleet whose authorized source inventory stays
visible, a hub outage, recovery of the hub's own pending decision
after a crash, and [a release's counted re-run](cases/release-rerun.json).

In the release re-run case, an `authorize` event is a counted re-run
authorization already accepted by the source, projected onto one covered
failed run of a release. A person's `gates` answer covers the release's
failed runs. A steward record covers its named run at attempt `1` and
can be used once per repository and run. The replay starts at the pinning
step, where the owner host sets the run's `authorizedReruns` to the
observed `runAttempt`. A `rerun` event is
the owner host's reservation of a re-run of that run (`runId`, its
observed `runAttempt`, `1` before any re-run, and the host's owner
generation), and an `owner` event moves the target's owner lease to a new
generation. A `run` event is the source showing a failed run at a later
`runAttempt` with no authorization counted, as when the release workflow
retries it or a sent re-run moves it; a run's attempt never moves back.
The hub sends a re-run while `runAttempt <= authorizedReruns`:
with the pin at the observed attempt `N`, the reservation at `N` is sent
and one at `N + 1` is refused, so each authorization admits exactly one
more re-run whether the run failed on its first attempt, after a cancelled
check's retry or after the release workflow's spent automatic retries. The
case refuses a run with no authorization of its own release
(`not-authorized`; an authorization is counted for one release), a second
reservation of the same run and attempt, by the same release or
another release of the repository (`exclusivity-held`; a run's attempt
and exclusivity are kept per repository and run, its pin per release), a re-run
past its authorization (`budget-exhausted`), and one from a stale owner generation
(`stale-generation`). The owner host, reading the run before it reserves,
refuses a re-run naming an attempt its run has moved past
(`stale-attempt`), such as an earlier attempt under a pin of `3`, or the
authorized attempt itself once a `run` event shows the run past it. An
`expect` event's `refused` list asserts those refusals.
In a baseline, a refused row records that the released station sent
nothing for that request: its release decision offers one re-run of the
failed gates, and only the owner host writes.

The workflow cases cover pickup with blockers, holds and
batches; drive rounds; follow-up and release settling; owner duties; and
work a person runs outside the line. A local skill's case is its
person's own pull request, which the hub shows and leaves alone; a host
tool's case asserts that nothing the hub sees or sends changed. Their
local behaviour stays covered by their own suites in the plugin.

## How a case is judged

The [reference model](../../tools/design/hub-parity/model.ts) replays a
case's events one at a time and reports, by identity, the work and its
status, the blockers, the decisions, the receipts (a refused re-run is a
`refused` receipt) and the intended effects, with every delivery the
receivers saw. `expect` events in a case assert what is paused, visible,
sent and refused at that moment, and the
conditions each replay case requires must be shown by a matching
assertion on that work or decision, not by the input event alone. A
candidate implementation replays the same case and reports the same
shape.

The [comparison](../../tools/design/hub-parity/compare.ts) holds the
candidate against the baseline and fails acceptance on:

- any difference not declared in the case, a declared difference whose
  baseline and candidate rows are not exactly the ones that occurred,
  a duplicate declaration of one dimension and identity, and a declared
  difference that did not occur;
- any effect a receiver applied twice;
- any effect sent anywhere but the case's own sandbox receivers.

Three differences are expected and are the only ones a case may
declare, each only where its dimension, transition, affected work and
timing match that class:

| Class | Meaning |
| --- | --- |
| `earlier-visibility` | The hub reads the source itself, so observed work shows before any dispatcher reports it. Only a work row added where the baseline has none, for work in the case's source observations. |
| `targeted-not-discovery` | The hub evaluates the changed item instead of sweeping every repository on a timer, so the baseline's sweep receipt has no candidate row. Only a sweep receipt removed at or after the case's clock. |
| `outage-pause` | Managed starts wait while the hub or the fleet is down instead of falling back to independent dispatch. Only a work, blocker, receipt or effect row for work observed ready during that hub or fleet outage, with the matching pause reason. |

The baseline records what the released plugin does with the same history.
It is written by hand from the released plugin's documented behaviour,
not captured from a run: until a comparison adapter can replay a history
through the released runtime, the recorded baseline is the reference,
and the first comparison against a captured run checks it.

## The release baseline

The inventory is written by hand, so it can miss something the released
plugin really does. The [release baseline](../../GLOSSARY.md#release-baseline)
checks it against the installed bytes. The capture installs a release
tag's shipped artifact outside the checkout: the marketplace files and
`plugin/`, with the files the release filter leaves out (`__tests__/`,
`AGENTS.md`, `CLAUDE.md`) omitted, and digests every file it installs. It
runs each installed `jig` command as a host's dispatcher launches it,
inside the host's verified confinement (`tools/procedures`): no network,
no host files, an empty home, only a minimal `PATH`, no standard input,
no package installs, a time limit per command and a clock fixed at one
instant. It reads skills, agents and hooks from their installed files
without running them: YAML frontmatter is parsed as YAML, and a hook
registration is read independently of its script's extension, while an
unrecognized registration fails the capture. It records, for each
workflow:

| Kind | Entry point | Arguments | Result | Refusal |
| --- | --- | --- | --- | --- |
| `jig` command | `jig <command> [<subcommand>…]` | each option and operand its help lists, not an example | its help, with its exit status | the parser's answer to an argument it does not take |
| Skill | `/jig:<name>` | its argument hint | its description | none |
| Agent | its name | none | its description and tools | none |
| Hook | the event it registers on | none | its registration | none |

A command's recorded result is its help, not a run against live state,
and a hook's refusals at run time are not observed: those stay with the
replay cases above and the plugin's own tests. A command's refusal must
be the parser's own refusal of the unknown argument, not any nonzero
exit that echoes it. Output is stored with the run's own paths and every
timestamp replaced by placeholders, beside the SHA-256 digest of each
output. The first release captured is the pinned one; each release
published after it is captured in turn, until the cutover names the last
full release. While the hub is built on its own
[program branch](../../GLOSSARY.md#program-branch), that is
`main`'s frozen release, the reference for rebuilt parts too
([ADR-0033](../../docs/adr/ADR-0033-the-hosted-hub-replaces-code-in-place-on-a-program-branch.md)).
Capture it before the program branch is cut, or generate its record from a
separate checkout that holds the final tag and bring the record onto the
branch: a capture accepts only release tags merged into its own checkout,
while its completeness check reads the remote's tags. Once a release is pinned, a capture takes only the
release right after the last captured one, so no release in between is
skipped; a revision that is not a release tag is refused. Recapturing
an already-captured release installs it again and refuses to replace
its record when anything changed.

The comparison fails parity acceptance when a captured release installs
a workflow with no inventory entry, an entry point the entry does not
name at a command boundary, or an argument the entry does not list; when
a command accepts an argument it does not take; when an archived output
no longer matches its digest; when the inventory lists an argument no
captured release installs; or when a later release's result or refusal
changed or disappeared from the previous one and the entry does not
acknowledge that change (`observedChanges`, naming both releases, both
digests and the reason). These checks need no installed release, so they
run with the rest of the parity check. A new argument is therefore mapped
once a release that installs it is captured, not in the pull request that
adds it.

Capturing needs the release tags:

- `bun tools/design/capture-hub-release.ts --release <tag>` captures one
  release; the first one captured becomes the pinned release.
- `--intervening` captures every release tag after the last captured one
  that the checked-out commit contains.
- `--check` reinstalls every captured release, fails on any byte or
  behaviour that changed, fails when the indexed releases are not the
  contiguous release tags from the pinned one, fails when a release
  source's tag no longer points at its captured commit, fails while a
  later release is not yet captured on the release source, and fails
  closed when the release source cannot be read.

## Replays before a deletion

An area deletion on the program branch removes code together with the
tests that cover it. A workflow whose checks leave with that code keeps
no proof of how it behaved unless those checks ran against the frozen
release first. [`deletions.json`](deletions.json) lists each area
deletion, the workflows it takes checks from (an inventory id, or a
prefix: an id followed by a space, or ending in `:`; the most specific
prefix owns a workflow) and the release areas whose checks it removes.

`bun tools/design/replay-hub-release.ts --run` replays them against the
last captured release. It fetches the release tag into a shallow checkout
outside the checkout it runs from, refuses it unless its commit and its
shipped files are the captured record's commit and digest, installs its
locked dependencies, and runs the release's own test command on each
listed area, once cold and once warm on the same install. Every setup
command and every area run has a deadline and ends its whole process tree
when the deadline expires. The runs get the caller's environment without
Jig's session and launch variables (`JIG_*` other than the browser's,
`DRIVE_PR_*`, `CLAUDE_CODE_*`, `CI`) and without Git's repository
overrides. It archives each run in `replays/<tag>.json`: for the cold run
and for the warm run each, the counts of files, tests, failures and
skips, the exit status, the names of the first 20 failing tests, and the
run's wall time from the moment it held the host's test lock, the time to
its first failing test (`null` when none failed) and the lock wait. The
dashboard's browser tests need a Chromium-compatible browser
(`JIG_CHROMIUM`); the replay sets `JIG_REQUIRE_BROWSER=1`, so a host
without one fails the dashboard run instead of skipping its browser
checks, and tests the host's platform cannot run are still recorded as
skipped.

`--run --missing` keeps each passing run that the record already has of the
same release bytes and runs only the other areas, so a deletion that joins
the list later costs its own areas alone. A kept run names the Bun version it
ran on.

A kept workflow keeps its proof when a passing cold run and, when
recorded, a passing warm run (exit status 0, no failure, at least one
executed test) cover each area its deletion lists, by a run of that area
or of one containing it. A workflow the inventory retires needs no run:
its retirement row is its record. The parity check fails when the
deletion list is missing, when a listed prefix names no workflow, when a
listed workflow is installed by no captured release (dispatcher actions
excepted), when a workflow that a captured release installs and the tree
no longer does is on no deletion list and has no retirement, when the
record is missing, replays other bytes than the last captured release,
lacks a run of a listed area or does not list a workflow as the deletion
list derives it (its id, deletion, disposition and areas or retirement),
and when a kept workflow is left without a passing run. `--check`
reports the same without running anything, except a workflow on no
deletion list: only `verify-hub-parity.ts` compares the tree. An area
deletion that drops a check cites the record, or the workflow's
retirement row, for each workflow it affects. The record belongs to the
last captured release, so capturing a later release fails the parity
check until the replay runs against it.

## Review cases

Reviewers leave findings as comment threads and as points inside a review
summary. A long review does not fit one message, so it is read and
answered page by page, and any page can be lost, repeated or overtaken by
an edit. If the hub then counted part of a review as the whole, a finding
would go unanswered and a change could merge on evidence nobody completed.
The cases in `review-cases/` fix the expected findings, page assignments
and refusals for such reviews before anyone builds the real thing. They
follow the [complete review inventory](../hub-protocol/catalog-host-and-worker.md#op-host-08--worldread-v-1),
[review completion](../hub-protocol/catalog-host-and-worker.md#op-work-04--reviewrespond-v-1)
and [successive launch](../hub-protocol/ordering-and-recovery.md#work-attempt-state-machine)
rules.

A case has these parts:

- `binding`: what the review inventory is frozen against, from the work
  and attempt to the pull request, head, base, policy and evidence
  revision. The [inventory digest](../../GLOSSARY.md#inventory-digest) is an
  invented value. It only has to change when the inventory or its binding
  does, to one the case has not used before, and computing it stays with
  the protocol.
- `inventory`: the findings as the source holds them, in any order, and
  the number on each page the hub may serve. A finding is written
  `thread th-1@2`, `review-body body-1/f-1@3` or
  `summary-comment c-1/f-1@1`, ending in its revision. A run of numbered
  threads is written `thread 1000..1199@1`, with both ends equally long.
- `steps`: what happens, each at its second from the case's start. `read`
  asks the hub for a page, from zero or at an `offset`, and can misname the
  inventory's digest or total. `handoff` gives a
  held page to one worker under an order ID. `propose`, `refuse` and
  `timeout` are that worker's answer, and `settle` records that its process
  ended. A proposal answers its whole page unless `findings` says
  otherwise. Its `disposition` is `deferred` unless the step names another,
  and it carries a patch when that is `fixed`. Its
  `echo` misstates the order, work, attempt or page it answers. `change`
  alters the source, grant, policy or scope, or expires the inventory. The
  [reviewer profile](../../GLOSSARY.md#reviewer-profile) starts at revision
  1, and `change` can replace it.
  `restart` begins a later attempt. `result` records a review's own result,
  complete or partial, for the required purpose unless it names another.
  `write` tries a push, a thread reply or resolution, or a merge. A `reply`
  of `lost` or `truncated` damages the answer on its way. Repeating a
  `propose` sends the worker's recorded result again.
- `expect`: written by hand, never copied from the model. It lists the
  findings answered in order, every page assignment, and each refusal with
  the second of its step. A refusal is a
  [protocol error code](../hub-protocol/README.md#coded-failure-catalog) or one of
  the dispatcher's own reasons for not advancing, such as `page-mismatch`.
  `covered` says whether the walk answers the whole current inventory,
  `reviewSatisfied` whether the required review holds, and `admittedWrites`
  which writes the review evidence does not block. Other conditions of a
  merge, such as checks, approvals and holds, are outside these cases.

The [review model](../../tools/design/hub-parity/review-model.ts) replays
the reads, work orders and worker answers as protocol messages and checks
each against the published schemas and shared rules. A `write` is judged
without building its effect message. The model decides final coverage with
the same [`coversReview`](../../tools/design/hub-review-evidence.ts) the
protocol checks use. The outcome must equal `expect`. Separately, its findings and
page order must match a complete reading of the same inventory, taken
without pages or interruptions: nothing lost, nothing repeated.

Answering every finding never satisfies a required review. Only a complete
review result for the required purpose and the current head, base, policy
and reviewer profile does. A merge needs both, and every thread of the
inventory resolved at its current revision. A resolution counts only at the
evidence revision it was recorded at: the inventory lists the threads still
open, and any move of the evidence may reopen one, so a thread reopened
without a new comment holds the merge until it is resolved again. A push
needs an accepted proposal of the same attempt that carries a patch. A
resolution needs a thread the worker answered, and a reply also needs the
worker's draft. None of them goes ahead on an incomplete round or after a
fact it rests on has changed.

A worker may draft thread replies with its proposal. A draft on a page that
holds only summaries breaks the shared message rules (`invalid-request`).
On a page with threads, the dispatcher refuses a draft for anything outside
that page (`effect-forbidden`).

The cases choose an answer where the protocol does not settle one. The
contract may still change these:

- A changed policy is `stale-revision`, like a changed head or base.
- A merge over an unresolved thread is `effect-forbidden`, the closest code
  [delegated merge](../hub-protocol/catalog-effects-and-extensions.md#op-eff-05--mergedelegate-v-1)
  has.
- A thread write or drafted reply at another revision of an answered thread
  is `stale-revision`.
- A push without a patch and a reply without a draft are
  `proposal-mismatch`, and a second handoff under one order ID is
  `key-reused`.
- The [dispatcher's own reasons](../../tools/design/hub-parity/review-cases.ts)
  (`LOCAL_REASONS`) have no protocol code. A read is refused with
  `inventory-over-limit` when the inventory is past the walk's limit and
  `identity-repeated` when it names one finding twice, so the hub would need
  a code for each. `binding-mismatch` is a proposal that echoes another
  order, work, attempt or page, and `page-mismatch` one whose outcomes are
  not exactly the page's. `attempt-spent` is a handoff from a changed
  inventory after the attempt launched a worker: the new inventory may be
  read, but its pages need a new attempt.
- A new authority generation ends the attempt. A fresh read does not revive
  it, and a handoff stays `stale-generation` until a later attempt.
- After a new grant, a fresh read lets the same attempt go on. No case tests
  that.
- A thread answered `fixed` or `deferred` may be resolved. One answered
  `needs-human` waits for a person: resolving it and merging over it are
  `effect-forbidden`, whatever was resolved before it or answered after it
  at the same revision. A person's answer gives the thread a new revision,
  and a later walk answers that one.
- The protocol has no message for a review result, so the model keeps it as
  a plain record. A complete current result keeps counting when a partial
  one follows it, and no case tests that. Whether a complete review that
  found a problem blocks is left open, and so is whether `deferred` is
  enough for a summary finding.
- The model's own pushes, replies and resolutions do not move the head, the
  thread or the evidence revision. A case states such a move as a `change`.

The cases cross the limit on findings in one walk. The limits on its pages
and staged bytes are left to the implementation's own tests.

The guard that hands off the next page only after the previous one is
settled and verified is the dispatcher's own here: the hub's launch
admission does not yet receive the page assignment, so these cases do not
show that the hub enforces it.

## Running the check

Run `bun tools/design/verify-hub-parity.ts` from the repository root.
It reads the workflows from the captured releases and the plugin in this
tree, and the dispatcher actions from the protocol catalog. A workflow the
tree no longer lists passes while a captured release installs it, once the
tree's own listing has succeeded; one the tree lists must have an entry. It fails when a workflow has no entry, an
entry names a missing case or no exercising event in it, a retirement names no section or row, a required condition has no
case with the assertions that show it, or any case fails its
comparison, when a captured release disagrees with the inventory, and
when a workflow on the deletion list has neither a passing replay nor a
retirement.
Removing a workflow's entry or its case therefore fails the check. It
also replays the review cases and names each required review condition
that no passing case shows. Add `--timings` to print each scenario's wall
time, slowest first.

Its tests also break one guard at a time in the models and require the
cases to catch each break: pausing, revision order, grants, crash recovery
and resending a possibly-sent effect for the workflow cases, and every
[guard of the review model](../../tools/design/hub-parity/review-faults.ts)
for the review cases.
