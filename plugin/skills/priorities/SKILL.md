---
name: priorities
description: "Change what a repository or host declares as its priorities: validate a priorities/v1 record, prepare a record change as a pull request plan or a host weights or individual priorities file change as a local diff, show how the dispatcher's shortlist would move, or run the progress review (review mode). Never starts work or edits tracker Priority. Not for starting work (use do-item) or commanding stations (use operator)."
argument-hint: "[validate | weights | shortlist | review | the change you want]"
disable-model-invocation: true
---

# Priorities: declare what the line should start next

A [priorities record](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md)
states a level's objectives (`priorities/v1`); the host's
[weights file](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md)
says how the weighted [priority lanes](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md)
share the starts, and the host's individual priorities file
(`$JIG_HOME/priorities.local.yaml`) overrides a repository's record on that
host for one person. The dispatcher ranks a shortlist from them and reports
it; only a host that sets `priorities.enforce` starts its pickups in that
order. This skill prepares and checks a
change to either and shows the shortlist it would give. The human's page is
[README.md](README.md); the fields are in
[CONFIGURATION.md](../../CONFIGURATION.md#priorities). Run from the consumer
repository; `<skill-dir>` below means this installed skill's absolute
directory.

It never launches work, never writes the tracker and never changes an
issue's Priority field. To start an item hand over to `/jig:do-item`; to
hold, release or drive a station, to `/jig:operator`.

## Which change

| The person wants to change | Where it lives | What you prepare |
| --- | --- | --- |
| The repository's objectives, their classes, epics or shares | `.config/priorities.yaml` on the default branch | A pull request plan |
| How the lanes share starts on this host | `$JIG_HOME/weights.local.yaml` (`~/.jig/weights.local.yaml`), `lanes:` | A local diff for the host's owner |
| What this host serves for one person | `$JIG_HOME/priorities.local.yaml` (`~/.jig/priorities.local.yaml`), an `individual` record that overrides the record of each repository it names on this host | A local diff for the host's owner |
| The site's record | the hub's operator configuration | Nothing: name the hub's procedure and stop |

Write the record from the person's stated goals. Never infer objectives from
the order of a plan page or from the tracker's Priority fields. When the
goal, the class (`core`, `tactical`, `peripheral`) or the epics are unclear,
ask: with Claude Code's `AskUserQuestion` where the session can use it, as a
plain-text numbered question in any other interactive runtime (one numbered line per option, the recommended one first and marked as the default where there is one, which the reply `default` takes), and with
nobody to answer, stop and state the question rather than pick.

## Check what is there

```sh
bun "<skill-dir>/scripts/priorities.ts" validate [--file <path>]
bun "<skill-dir>/scripts/priorities.ts" validate --local [--file <path>]
bun "<skill-dir>/scripts/priorities.ts" weights [--file <path>]
```

`validate` exits 0 for a valid record, 1 with every problem named (an
unknown field, a duplicate id, an empty selector, a negative value, a share
above one, a lane's shares above one, both or neither of `epics` and
`refs`), 2 for a usage error. A reference to another level's objective is a
note: it resolves only where that level's record is read. `validate
--local` reads the host's individual priorities file (or `--file`) as the
dispatcher does: it refuses a dangling link, a file that is not regular, a
file Git tracks, a file or directory above it that another user owns or
others may write, a record that is not `individual` and a reference of its
own that does not resolve, and exits 1 naming why, since such a file blocks
objective allocation on the host. Run in a repository's checkout, it also
refuses a reference to an objective that checkout's `.config/priorities.yaml`
lacks. A missing, blank or comment-only file overrides nothing and exits 0. `weights` prints
each lane's weight and share and exits 1 when the file has a problem; a
problem takes the lane, or every weighted lane, out of rotation, and the
tick report names it too.

## Preview the shortlist

Write the proposed file to a scratch path, then compare it with the
dispatcher's newest ranking of this repository on this host:

```sh
bun --no-env-file --config="<skill-dir>/../../dispatch/bunfig.toml" "<skill-dir>/scripts/priorities.ts" shortlist [--repo owner/name] [--record <proposed.yaml>] [--local] [--local-file <proposed-local.yaml>] [--weights <proposed-weights.yaml>] [--json]
```

It re-ranks the same tracker snapshot with the proposed record or weights
and prints the positions added, removed and moved, and each lane share that
changes. With no ranking on this host it says so: show the validation alone.
A proposed weights file with a problem exits 1 with the problems named (in
`problems` with `--json`): fix the file before showing the diff. `--local`
ranks with the host's individual priorities file as the tick would, its
references resolved against the repository's record (the proposed
`--record`, else the one the ranking used, else the one the default branch
holds when run in the repository's checkout), and says on stderr whether it
overrides that record. `--local-file <path>` does the same with a proposed
file, read with the same checks, so write the proposal beside the current
one in `$JIG_HOME`. A file the tick would refuse, or a repository record
that cannot be read, exits 1 with why.

## Prepare the change

- **Repository record.** Prepare a pull request plan: a branch name, the
  edited `.config/priorities.yaml` (with `revision` raised by one), the
  `validate` output and the shortlist diff for its body. Show the plan and
  stop: the person, or the session they hand it to, opens the pull request
  under the repository's pull-request policy.
- **Weights file or the individual priorities file.** Prepare a local
  diff: write the proposed file beside the current one and show `diff -u
  <current> <proposed>` with the `weights` or `validate --local --file
  <proposed>` output and the `shortlist --local-file <proposed>` diff. The host's owner applies it;
  the dispatcher reads both files again on its next tick, with no restart.
  Keep the individual file owner-only (`chmod 600`, in an owner-only
  directory) and outside any repository. Never put an individual record or
  a person's identity in a pull request.

## Batchable work

When a signal suggests several small issues could go in one pull request,
ask `work-batch`'s own rules, never a copy of them:

```sh
bun "<skill-dir>/scripts/priorities.ts" batchable --issues issues.json
```

It passes the issues in `issues.json` (a JSON array in pool form, as
`/jig:work-batch` documents) to work-batch's eligibility mode and prints
its verdicts. Report them; hand any
batch to `/jig:work-batch`.

## Review progress

The progress review reads a mechanical digest of the repository's work and
proposes findings; the tick or a person acts on them. It is a trial: the
owner host's tick runs it on a schedule only where the machine file sets
`progress_review.enabled`
([CONFIGURATION.md](../../CONFIGURATION.md#the-machines-dispatch-file)), and
this mode runs the same review on demand:

```sh
bun --no-env-file --config="<skill-dir>/../../dispatch/bunfig.toml" "<skill-dir>/scripts/priorities.ts" review [--repo owner/name] [--fresh] [--epics <epics.json>] [--json]
```

It reads the dispatcher's newest ranking on this host (the tracker snapshot
the tick read) and the line's records, and sends no outside call. Its report
names each input as complete or partial with when it was read, lists every
known Urgent issue (marked `Urgent: reading incomplete`: the snapshot is the
pickup queue and its ancestors, so it never proves the repository has no
other), and the findings it computed: `urgent` for
Urgent work with no movement past the host's no-movement threshold,
`progress` for each epic, and `epics-in-flight` when `--epics` names a
complete reading (`{"inProgress": [...], "closed28": [...], "readAt":
"...", "complete": true}`, gathered through the tracker skills) whose epics
in progress exceed the host's threshold. Partial data never supports a
finding that something did not happen. An unchanged input reuses the last
review's output and says so; `--fresh` reviews again, within the host's cap
of reviews in a rolling hour. Exit 0 for a review made or reused, 1 when
none ran (no ranking yet, the hour's cap spent, the deadline passed).

Read the digest (`--json` prints it beside the report, as `digest`; `null` when the review failed or did not run) and propose the judgment findings it supports:
`repeated-hold` (a hold class that recurs, its remedy and an existing issue
or a file draft), `idle-capacity`, `scope-growth` and `decision-owed`, each
with the facts [the design](https://github.com/jig-harness/jig/blob/main/design/priorities-and-overview.md#progress-review-proposals-after-mechanical-facts)
lists. Write them to a JSON file, `{"inputRevision": "...", "findings":
[...], "drafts": [...], "covers": [...]}`, the file and each finding naming
the review's `inputHash` as its `inputRevision`, and submit it. `covers` lists the judgment kinds you judged
whole: an open finding of a covered kind that the submission no longer
makes is resolved, and only when the review's tracker, launch and needs
inputs were complete. Submitting a finding of a kind does not cover it; a
kind `covers` leaves out stays as it is:

```sh
bun --no-env-file --config="<skill-dir>/../../dispatch/bunfig.toml" "<skill-dir>/scripts/priorities.ts" review --submit <findings.json> [--repo owner/name]
```

It refuses the whole submission when a finding is not one of the closed
kinds or lacks a fact, is a kind the review computes itself, the file or a
finding was made from an earlier input, a finding names a target the review
did not read or links a draft proposed for another finding, or a draft lacks
its taxonomy, priority, duplicate and scope checks, or one of them did not pass. A draft is a record, not
an issue: never file it, change a priority or start work from a finding.
