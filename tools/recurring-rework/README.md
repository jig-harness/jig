# Recurring rework replay

A line of agents can finish every run inside its retry budget and still redo
the same work again and again: the same changes conflict, one change undoes
another, a person steps in more often than before. Each run looks fine; the
accumulated cost shows only across runs. This tool replays a line's delivery
evidence in fixed windows and reports persistent deterioration, so a person
can investigate it. It separates work that is redone after a pickup from work
that waits for a person, and it says which scope is affected and what
evidence would clear the warning.

It is **experimental and read-only**. It reads local files, writes nothing,
calls nothing and starts nothing. A report never changes a policy, pauses
anything or files an issue. It ships with no release and is no maturity
requirement. The practice it serves is
[M11's worked example](../../modules/M11-process-observability/README.md#rework-across-runs-a-worked-example),
with
[M12's conflict analysis](../../modules/M12-parallel-agent-ergonomics/README.md)
and [M8's handling of a cause that returns](../../modules/M8-learning-loop/README.md#a-cause-that-returns).

## Usage

```sh
# An observation: your own evidence file.
bun tools/recurring-rework/replay.ts --evidence evidence.json

# The same, with a protocol you declared beforehand, as JSON.
bun tools/recurring-rework/replay.ts --evidence evidence.json --protocol protocol.json --json

# A demonstration on synthetic evidence.
bun tools/recurring-rework/replay.ts --scenario sustained
```

Scenarios: `opposing-edits`, `stated-revert`, `overlap-only`, `spike`,
`sparse`, `sustained`, `recovery`, `unavailable`, `mix-shift`, `backlog`,
`repair`. A demonstration says so in its first line.

It exits 0 with the report, and 2 for a usage error, a file it cannot read,
or evidence or a protocol that is invalid. Invalid evidence is refused with
the field at fault named (a bad instant, a duplicate id, an end before its
start, a change after the cut).

## The protocol

Every threshold is declared before any change is scored. `DEFAULT_PROTOCOL`
in [protocol.ts](protocol.ts) holds them; `--protocol` replaces it as a
whole (every field, no other). The report prints the values and a short
SHA-256 digest of them, so a threshold edited after a result shows.

| Setting | Default | Meaning |
| --- | --- | --- |
| window length, anchor, baseline windows | 7 days, `2026-01-05T00:00:00Z`, 2 (pooled) | Window boundaries fall at whole window lengths from the anchor, so a later cut adds windows and moves none. Windows start at the first whole one at or after the earliest observed instant and end at the last that closed by the cut; the first two are the baseline. A change that started before them, or in the window still open at the cut, is left out of the measures, and the report counts it |
| minimum sample, per workload | 8, 3 | Fewer changes make a window `sparse`, or a workload too thin to compare |
| coverage floor | 80% | Share of a window's changes whose measure was collected |
| comparable share | 50% | The smaller of the baseline's share of changes, and the window's, that lie in workloads both have enough of. Less than this makes a window `incomparable`, so work the baseline never saw cannot let a warning read as clear |
| worse margin, recovery margin | 20, 10 points | Where the change from the baseline counts as worse, or as clear. The worse margin is above 0 and the recovery margin under it; the comparable share is above 0 |
| windows to warn, to recover | 2, 2 | Consecutive windows |
| limits | over 3 rounds, 1 or more interventions, 24 h to a first answer | What makes a change count toward a measure |
| opposing edits | 50% of lines, 2 undos | An undo reverses at least that share of each side the undone change has (of its added lines, those removed; of its removed lines, those put back); a path warns at that many undos between owners |

Each measure is the share of changes that crossed a limit: conflict
while being worked, late review rounds and unplanned interventions
(rework), conflict while waiting for a person and a slow first answer
(backlog). The line is judged, measure by measure, without the scopes that warned on it (and, for the rework measures, without those of a warned path). A scope that warns on both kinds gives two findings, a rework
finding and a backlog finding, each with its own origin. A path that changes
keep undoing is the origin of a rework finding only when one of its stretches of
warning shares a window with one of a rework measure's. Open and unknown
work has a place in each: the share is a pair of
bounds, counting it as not over, then as over. Each window is compared
like for like, with each workload's share weighted by the baseline's mix, so
a shift in the work is reported as mix, never as deterioration.

**Opposing edits** are lines, not files. Change B undoes change A when, at the
same path and later, B removes A's added lines and puts back A's removed
lines, each side by the declared share; where A only added (or only removed),
the one side decides. A rewrite that replaces A's lines with other lines is no
undo, and neither is sharing a file, which is only overlap. A change counts at
most one undo per path: the change it names in `reverts` if it undoes that
one, else the latest one it undoes. Undos kept apart by what they are (a
stated revert, a person correcting their own change, and an undo between
different owners) warn only when between owners; undos far apart do not add
up, since clear windows in a row forget them. Only an undo between owners ends
a path's recovery count; a window holding only a stated revert or a
self-correction counts as an edited window, and is clear when its edits were
collected and it was observed.

A path warns only from undos in the judged windows; baseline edits are history
to match them against. A window with a gap in what was collected shows
nothing, whatever undos are visible in it. A repeated line counts once per copy.

A **missing** field was not collected and is unknown; `null`, `[]` or `0`
was collected and has not happened. Missing data never warns and never
recovers: a window it makes unavailable leaves the streaks as they are.

## The evidence

One JSON file, `recurring-rework-evidence/v1`: `observed` (the intervals the
collector covered), `cut` (when evidence ends), `changes`, `owners` (scope to
owner), `decisions` (a person's `stop` and `resume`) and `pending` (work
waiting in the line). A change carries `id`, `workload`, `scope`, `owner`,
`started`, `ended` (null while open), `outcome` (`merged`, `closed` or
`open`) and the fields below. `scenarios.ts` builds small examples.

Every collected instant of a change (review request, first answer, conflicts,
edits) lies between its `started` and `ended`, and there is no first answer
without a review request; anything else is refused.

**No collector exists.** Jig does not write this file. The table says where
each field can come from today, and what is missing.

| Field | Where it can come from in Jig today |
| --- | --- |
| `id`, `started`, `ended`, `outcome` | The forge's pull request: merged or closed time; `started` is its opening or its first commit, whichever is earlier |
| `workload` | The tracker item's type facet |
| `scope` | The pull request's change areas ([`change-areas` skill](../../plugin/skills/change-areas/README.md)) |
| `owner` | The change's author on the forge. A scope's owner (`owners`) is a person's declaration; Jig records none |
| `conflicts` | The [live conflict record](../../plugin/skills/resolve-conflicts/SKILL.md#the-live-record) (path, cause, pull request), for this clone only, and the history report's replay of merges. Silence in either does not prove a clean pull request |
| `rounds` | `drive-state.ts rounds <PR>` of the [`drive-pr` skill](../../plugin/skills/drive-pr/README.md) |
| `interventions` | Re-arms and takeovers in the drive's ledger and the dispatcher's outcome log. An unplanned human act is not marked as such anywhere, so a collector decides which acts count |
| `review_requested_at`, `first_answer_at` | The forge's pull request timeline: the review request, and the first review or comment by someone other than the author |
| `edits` | The pull request's commits, with each changed line hashed. No Jig tool does this. A collector leaves out blank and trivial lines (a lone bracket, for example): an identical line elsewhere in the file would otherwise look reversed |
| `reverts` | A revert's own commit message (`This reverts commit`); the live conflict record also logs reverts. The reason is a person's |
| `repairs` | Nothing: a person writes the finding id this change repairs, in the pull request, for a collector to read |
| `decisions` | `jig send` records and drive mailbox directives; each names a finding id the replay itself derives, so a person writes it down |
| `pending` | `jig dispatch line --json` |

## What it cannot see

- **A renamed file is a new path.** An undo across a rename is not seen, and
  neither is the overlap.
- **A finding's id can change.** It derives from its kind and its origin, so
  if later evidence gives the same problem a different origin (a recorded
  cause where there was none, or an opposed path), it appears under a new id,
  and a repair claim or a person's stop that named the old id no longer
  matches. The report lists a stop or a repair claim it cannot match.
- **It judges with what is known at the cut**, not as the windows looked live.

## Stopping and resuming by hand

The report previews what a scoped pause would do and pauses nothing. Jig has
no scope-wide pause. Today a person holds new pickups one item at a time on
the dispatching host, with `jig send 'pickup@owner/name#KEY' hold`, and
withdraws a hold with `release` at the same address
([plugin README](../../plugin/README.md#telling-a-station-what-to-do)). A
running drive is held with `jig send drive@owner/name <PR> pause` and
`resume pause`; drives, conflict repair, merges and follow-ups are not held
by a pickup hold. Nothing resumes by itself: when a finding recovers while a
stop is in force, the report says a person may resume.

## Layout

| File | Role |
| --- | --- |
| `evidence.ts`, `protocol.ts` | The evidence file and its boundary check; the protocol and its digest |
| `measures.ts` | The measures, their bounds and medians, and the windows |
| `tracks.ts` | One measure over the windows: like-for-like state, streaks, warning |
| `edits.ts` | Opposing edits: undo against overlap, a path's warning and recovery |
| `findings.ts` | Smallest scope, one finding per origin, one owner, repairs, stop and resume, pause preview |
| `report.ts`, `replay.ts` | The text report and the command |
| `scenarios.ts` | The demonstrations, and the small builder the tests reuse |

The tests sit beside the files and run from the repository root with
`bun test tools/recurring-rework`, on synthetic evidence only.

## Why the audit criteria stay as they are

The audit scores observable facts about a repository: a file exists, a job
runs, a hook is configured. This replay is an experiment with no collector
and no result from a real line, so there is nothing a repository could show.
The practice text asks for nothing new that an adopter's repository would
hold, and the existing criteria already cover what it relies on
([M12](../../plugin/skills/audit/criteria/M12-parallel-agent-ergonomics.yaml)'s
measured conflict hotspots,
[M8](../../plugin/skills/audit/criteria/M8-learning-loop.yaml)'s approval of
scaffolding changes). A criterion waits until a real line has been studied.
