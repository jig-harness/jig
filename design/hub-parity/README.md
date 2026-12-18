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

- [The workflow inventory](workflows.json) lists every workflow the
  plugin in this tree supports: each skill, agent and hook, each `jig`
  command and its subcommands, and each dispatcher action in the
  protocol's
  [parity mapping](../hub-protocol/catalog.md#complete-surviving-dispatcher-action-parity-mapping).
  The inventory follows the plugin in the same tree, so it describes
  the release that tree ships, and a release that adds a workflow fails
  the check until the workflow is mapped. Each entry names the installed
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
visible, a hub outage, and recovery of the hub's own pending decision
after a crash. The workflow cases cover pickup with blockers, holds and
batches; drive rounds; follow-up and release settling; owner duties; and
work a person runs outside the line. A local skill's case is its
person's own pull request, which the hub shows and leaves alone; a host
tool's case asserts that nothing the hub sees or sends changed. Their
local behaviour stays covered by their own suites in the plugin.

## How a case is judged

The [reference model](../../tools/design/hub-parity/model.ts) replays a
case's events one at a time and reports, by identity, the work and its
status, the blockers, the decisions, the receipts and the intended
effects, with every delivery the receivers saw. `expect` events in a case
assert what is paused, visible and sent at that moment, and the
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
full release. Once a release is pinned, a capture takes only the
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
changed from the previous one and the entry does not acknowledge that
change (`observedChanges`, naming both releases, both digests and the
reason). These checks need no installed release, so they run with the
rest of the parity check. A new argument is therefore mapped once a
release that installs it is captured, not in the pull request that adds
it.

Capturing needs the release tags:

- `bun tools/design/capture-hub-release.ts --release <tag>` captures one
  release; the first one captured becomes the pinned release.
- `--intervening` captures every release tag after the last captured one
  that the checked-out commit contains.
- `--check` reinstalls every captured release, fails on any byte or
  behaviour that changed, fails when the indexed releases are not the
  contiguous release tags from the pinned one, fails while a later
  release is not yet captured on the release source, and fails closed
  when the release source cannot be read.

## Running the check

Run `bun tools/design/verify-hub-parity.ts` from the repository root.
It derives the supported workflows from the plugin in this tree and the
dispatcher actions from the protocol catalog, then fails when a workflow
has no entry, an entry names a missing case or no exercising event in
it, a retirement names no section or row, a required condition has no
case with the assertions that show it, or any case fails its
comparison, and when a captured release disagrees with the inventory.
Removing a workflow's entry or its case therefore fails the check. Its
tests also break one guard at a time in the model (pausing, revision
order, grants, crash recovery, resending a possibly-sent effect) and
require the cases to catch each break.
