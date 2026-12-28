# M11 — Process observability

**What problem this solves.** Teams instrument their *product* obsessively —
funnels, error rates, latency — and their *process* not at all. Nobody can say
what share of pull requests ([PRs](../../GLOSSARY.md)) actually get reviewed,
whether a gate passes 100% of the time (theater) or fails constantly (noise),
whether [CI](../../GLOSSARY.md) is quietly getting slower, or what the automated
reviewer costs against what it catches. So decisions about the delivery process
— promote this gate to blocking, keep paying for that reviewer, trust this
number — run on vibes. Worse, teams that *do* provision instruments often leave
them **fail-open**: a metric on the dashboard whose data source was never wired,
a key never set, a `TODO` where a query should be. That is not a half-measure —
it reads as a real measurement while it is silently dark, so the "measure" step
looks done and the decision runs on a gauge that reads zero because nothing
feeds it. This module instruments the delivery system itself, and makes
"claimed but not wired" a mechanical failure.

The same silence has a second form that no dashboard shows: **scheduled
automation that has stopped running.** A nightly run, a verification
watchdog, a weekly audit: each keeps displaying its last result after the
schedule is disabled, paused by the provider or edited out, and that last
result is usually green. A job that fails loudly gets fixed; a job that stops
quietly is found by accident, days later, by the failure it was there to
catch. This module also watches whether the schedules are still running, not
only how they last finished.

## Invariant

> The delivery process **emits telemetry** — review outcomes and their cost,
> gate results and their duration, cycle times — as a **closed set of typed
> events**. Every process metric declares a **wired source**: an instrument
> that is provisioned but dark (fail-open, `TODO`, unset) is treated as worse
> than absent and fails a gate. Dashboards make process **drift visible**, and
> **measurements drive promote/demote decisions** for gates and review
> [lenses](../../GLOSSARY.md#review-lens) — a promotion must cite a recorded measurement
> from a **provably live** instrument before autonomy increases.

> Every **scheduled job** declares the **cadence** it is expected to produce a
> result at. A job whose latest result is older than that cadence plus a
> grace, or that has produced none, is **stale** (unless its failures in a
> row already make it **red**, the more specific fact), and **stale is never
> green**: a job is exactly one of green, degraded, red, stale or running.
> The watcher reports to an **external monitor** on a success and on a
> failure, so if the watcher itself stops, the missing report raises the
> incident (a **dead-man's switch**). How many failures in a row make a job
> red is configured per job.

> External-precondition failures reconcile one current issue per registry;
> a complete healthy observation closes it automatically.

> A scheduled check reports each distinct cause as **one issue**, identified by
> a stable [cause fingerprint](../../GLOSSARY.md). Recurrences update that issue;
> confirmed recovery closes it. A [flood breaker](../../GLOSSARY.md) for each
> cause announces when it suppresses repeated comments after **N consecutive
> failures**, and re-arms only on genuine recovery. The test job produces
> evidence only; a separate triage step classifies and reconciles issues.

Everything below applies these tool-independent statements;
concrete per-backend wiring lives in [mappings.md](mappings.md).

## One current issue for external preconditions

An external precondition that fails every day needs one current issue, not
one issue per run. A [reconciler](../../GLOSSARY.md) compares a complete
observation with the tracker's current state: it opens the registry's issue
when anything fails, updates it with the current failing entries, and closes
it automatically only after every entry passes or has a valid, visible
waiver. Pending checks and failed reads keep it open. Each entry names its
owner and recovery action; the report does not contain secret values.

Use a stable machine marker rather than a title search, read every page of
open issues, and serialize observations that write the same marker. A marker
anyone can type is an identifier, not ownership: consider only issues the
reconciling identity opened. If a
lookup fails or duplicate open issues carry the marker, fail without writing
or closing anything. An invalid registry is an observation failure, never an
empty green report. Tracker failures fail the run as well: checking without
maintaining the issue leaves the operational work invisible.

The [M10 reference](../M10-environments-deploy/reference/external-preconditions/)
provides the external-registry reconciler behind a tracker interface, with a
GitHub Issues adapter. The checks remain read-only against the systems they
inspect; tracker reconciliation is the explicit write boundary. The
[heartbeat](#invariant) still watches whether the scheduled observation ran.

## Core pieces

1. **Typed process events** — the process emits a closed set of event types
   (review outcome + cost, gate pass/fail + duration, cycle times, deploy
   results), declared once in [`templates/event-schema.yaml`](templates/event-schema.yaml)
   and validated by the [event-schema lint](reference/event-schema-lint/) so a
   typo'd type or a missing required field can't quietly corrupt a metric. This
   measures the **delivery process, not the product**.
2. **A metric registry with no dark instruments** — every process metric lives
   in [`templates/metrics-registry.yaml`](templates/metrics-registry.yaml) with
   a **wired `source`** and an **owner**. The [no-dark-instruments gate](reference/no-dark-instruments/)
   fails the build if any source is missing, empty, or a placeholder, because
   a silently-dark instrument makes the "measure" step aspirational.
3. **Parity measurement — reused from [M8](../M8-learning-loop/), not
   duplicated.** *What* a reviewer's recall/precision/`missed_blockers` numbers
   mean and how they gate promotion is [M8](../M8-learning-loop/)'s
   [parity report](../M8-learning-loop/reference/parity-report/). M11 owns the
   other half: the **telemetry emission** those numbers are computed from, the
   **registry** they are declared in, and the **no-dark-instruments** discipline
   that keeps them honest.
4. **Dashboards that make drift visible** — metrics roll up from the events into
   dashboards whose job is to surface an adoption rate sliding, a gate's
   pass-rate collapsing, or cycle time creeping up, early enough to act. The
   registry is the single source of truth ([SSoT](../../GLOSSARY.md)) for what
   is measured; dashboards render from it.
5. **Measurements drive promote/demote** — a gate goes advisory→blocking, or a
   reviewer/lens comment-only→blocking, only on a recorded measurement that
   clears [M7](../M7-pr-lifecycle-review/)'s precision bar — and only if the
   instrument behind that measurement is provably live. Demotion (step back to
   advisory, fix the instrument) needs no such ceremony. Trust is
   one-directional: real measurement before more autonomy.

6. **A heartbeat for scheduled automation** — see the next section. A
   [cadence registry](templates/scheduled-jobs.yaml) names every scheduled job
   and how often it must produce a result; the
   [heartbeat classifier](reference/heartbeat/) puts each job in a class from
   its run history; an external monitor notices when the watcher itself goes
   quiet.

The model as a copyable narrative is [`templates/TELEMETRY.md`](templates/TELEMETRY.md).

## Measure the work behind a review finding

Follow a claim from its first appearance through investigation and resolution.
Count it once across rounds, including a later correction or rejection.
Keep the independent verdict on its validity separate from what the author
did. An author may defer a real defect or accept an unnecessary edit.

For a comparable set of changes, report the cost of running the reviewer,
agent work spent checking and repairing findings, and observed human effort
separately. Include investigations of false alarms. For each measure, divide
the total only by distinct confirmed defects in the same changes with that
measure completely observed. Compare reviewers only on changes measured for
both. If the sets cannot be matched, a measure is incomplete, or no defect was
confirmed, report only the observed totals. Show unresolved claims, missing
measurements and the share of changes covered alongside each result. Leave
unobserved effort unknown.
Elapsed time between comments measures delay. It cannot tell you how long
someone spent investigating.

An experimental, read-only study
([tools/review-finding-cost/](../../tools/review-finding-cost/README.md))
joins findings to their downstream lifecycle and independent verdicts, separates
reviewer spend, responding agent spend, observed human effort and elapsed wait,
and replays the advisory alternative in which a claim with a proof gap stays a
question ([study design](../../design/review-finding-cost-study.md)).

## Merge conflicts: share and coverage

Parallel work's conflict rate measures pull requests, rather than how many
paths or repeated resolutions one pull request produced. The
[`merge_conflict` event](templates/event-schema.yaml) names the operation,
path and cause; when available it also carries the concluding commit, pull
request, decision, reason, regions, elapsed time and source. Replay and live
evidence of the same concluding commit and path are one conflict.
[`resolve-conflicts`](../../plugin/skills/resolve-conflicts/SKILL.md) keeps
the local live record; a repository's emitter can send those events to its
own event pipeline. The local record is only this clone's evidence, and a
cause that could not be derived stays unknown.

The [metric registry](templates/metrics-registry.yaml)'s
`merge-conflict-share` uses the forge's merged pull requests over the
scoreboard's window as its cohort. A pull request is conflicted when a
replayed or live record names it. It is observed clean only when replay
reaches its head without a conflict and the forge records no force-push;
a force-push can hide a rebase's conflicts. All others are unknown. Silence
in the live record never proves a clean pull request. Cherry-picks and
reverts resolved in other clones can remain invisible to both sources.

Report conflicted over conflicted plus observed-clean pull requests, with
coverage as that measured population over the whole cohort. Also bound the
whole-cohort share by counting unknown pull requests first clean, then
conflicted. Withhold the verdict below the configured coverage floor or
when those bounds reach different verdicts against the baseline. A small
unobserved part of the cohort must not decide whether a change helped.
The same bound rule applies to late-round and self-inflicted shares on
incomplete populations.

The [`drive-pr` scoreboard](../../plugin/skills/drive-pr/README.md) is the
runnable form; [M12](../M12-parallel-agent-ergonomics/README.md) owns the
practice of acting on recurring conflict paths.

## Counting waits without dropping open work

A measure of waiting (for a review, a person's answer, a merge) errs in the
direction that flatters. Count only the waits that ended inside a window,
and the longest waits drop out, because they are still open; so does every
wait that began before the window. A window with a stuck queue then reads
as a quick one. Count waits so that open work stays in:

- **Keep both edges.** A wait already open when the window starts counts
  from the window's start, and one still open when it ends counts to its
  end, marked open. Report the oldest outstanding wait beside the median of
  the ended ones, and arrivals and clearances a day over the window and its
  most recent part, so a growing queue shows as growing.
- **Unknown is not empty.** A record speaks only for the stretches it was
  written in. A gap in its writer's heartbeat, a stretch written before the
  writer recorded waits at all, and a stretch in which its reads were
  failing are each unknown. Report coverage, the share of the window
  observed, first, and never read an unobserved stretch as a queue with
  nothing in it.
- **Bound what was not seen.** A wait first seen at the end of an
  unobserved stretch began somewhere inside it, and one seen in the first
  record of all may have begun any time before. Count each as a
  [censored wait](../../GLOSSARY.md#censored-wait) with the bound the record
  gives, never as starting when it was first seen.
- **Keep two series where the record is incomplete.** One counts the waits
  the record shows; the other adds each wait it allows but does not show:
  work that ended with no sign of having waited, or a wait whose end no
  record shows. Where the record is observed, the true queue lies between
  them, and only a conclusion both support stands, as the
  [merge-conflict share](#merge-conflicts-share-and-coverage) is bounded by
  counting its unknown pull requests both ways.
- **Time an end by the record that shows it.** When only a later event
  implies a wait's end (a merge known from the follow-up that came after
  it), the end lies before that event; say so beside the figure.
- **Keep who must act apart.** Waits a person clears (an answer, an
  approval, a merge by hand) are the review queue. Waits that clear by
  themselves (a delegated merge, a check, a serialized hold) are reported
  beside it, not in it, so the automation's progress does not hide a
  person's backlog.

The [dispatch board](../../design/dispatch-board.md#what-waiting-cost)
designs [ready episodes](../../GLOSSARY.md) so that a ready pull request's
wait is recorded rather than inferred. An experimental, read-only study
([tools/review-capacity/](../../tools/review-capacity/README.md)) counts the
waits in a [dispatcher](../../GLOSSARY.md)'s
[outcome log](../../GLOSSARY.md) this way, and
[M12](../M12-parallel-agent-ergonomics/README.md#limiting-starts-at-the-slowest-stage-a-worked-example)
uses the count to decide whether to limit new starts.

## Heartbeat: a stopped schedule is stale, never green

A disabled workflow keeps its last green run. So "how did it last finish?" is
the wrong only question: the other is "when did it last finish?", asked of the
clock.

**The cadence registry.** Every scheduled job is listed in one file with the
interval it must produce a result at, a grace for the lateness a provider
adds (it starts scheduled runs late under load and sometimes drops one), and
the number of failures in a row that make it red. The job that runs the
classifier is listed too, marked as the watcher, and left out of the
classification: the external monitor is what watches it. One list is the single
source of truth for what is watched. A check fails a scheduled workflow that
is missing from it, so a new schedule cannot arrive unwatched: that is the
dark instrument the registry's own gate refuses, one level up.

**The classes.** From the registry, the job's recent runs and the time now,
the [classifier](reference/heartbeat/) puts each job in exactly one:

| Class | Means |
|-------|-------|
| green | the last result is a success, inside the cadence plus grace |
| degraded | recent failures, fewer in a row than the job's red threshold |
| red | at least the job's threshold of failures in a row |
| stale | no result inside the cadence plus grace, or never one |
| running | a run is in progress, and the job is otherwise green or degraded |

These rules keep the classes honest:

1. **Stale is a failure of the watcher's verdict.** A watcher exits non-zero
   for red and for stale alike. "It stopped" and "it failed" both need a
   person, and only one of them used to show.
2. **Only a success or a failure is a result.** A cancelled or skipped run says
   nothing about whether the job works; it neither makes the job fresh nor
   ends a streak of failures. A job whose every run is cancelled is stale.
3. **A run in progress is bounded.** It counts as running for a declared
   maximum; past it the run is hung and counts as no run. A job that has never
   produced a result is running only while its first run is younger than the
   cadence plus grace. It never excuses an
   overdue job and never hides a red one.
4. **Missing evidence reads as stale.** A declared job with no run in the
   history is stale, and so is every job when the history is empty, because an
   empty history is what a collection that failed silently leaves behind. A
   history the classifier cannot trust (not valid, a time more than five
   minutes ahead of the watcher's clock) is an error, never a pass.

**The dead-man's switch.** The watcher is itself a scheduled job, and nothing
inside the repository can notice that it has stopped. So it reports its
verdict to a monitor *outside* the system it watches, on **both** outcomes: a
success report when every job is green, degraded or running, a failure report
when any is red or stale. The monitor expects a report every cadence and
raises an incident when none arrives. Silence is then a signal in its own
right: the watcher stopped, the schedule that runs it was disabled, the runner
pool is down, or the provider is. Reporting only on failure would make a dead
watcher indistinguishable from a healthy quiet one. The monitor products that
do this, and the watcher workflow, are in [mappings.md](mappings.md#heartbeat-monitoring).

**Thresholds per job.** How many consecutive failures make a job red is the
job's own setting, because a flaky external check and a deploy verification
should not page at the same count. The value is the repository's; the rule is
that a threshold can only be raised in the registry, in review, never in the
watcher, so a job cannot be quietened by tuning the thing that watches it.

Tie-ins: [M10](../M10-environments-deploy/README.md)'s verified-pointer
watchdog is one scheduled job this registry should list, and the heartbeat is
what notices if the watchdog itself stops; [M13](../M13-pipeline-economy/README.md)'s
queue-stall check covers a run that never started, this covers a schedule
that never fired.

## Scheduled failures: one issue per cause

A nightly failure can disappear in a log nobody reads. Filing a fresh issue
for every run solves visibility by creating a second problem: one outage
buries unrelated findings under repeated tickets. Keep one issue per cause,
with bounded updates and an explicit recovery signal.

**Separate evidence from triage.** The test job writes results and the scope
it actually checked; it never calls a tracker or a model. A separate triage
step reads that evidence and classifies each finding before reporting it:

| Classification | Meaning | What the issue records |
| --- | --- | --- |
| regression | behaviour previously supported now fails | the broken expectation and evidence of the change |
| intended change | the expectation no longer matches an approved behaviour change | the decision and the expectation to update |
| flake | equivalent executions disagree without an intended behaviour change | the inconsistent results and the reliability work owed |
| environment | an external dependency or execution environment prevented the check | the failed prerequisite and its owner |

A successful retry alone does not prove a flake, and missing evidence does
not justify guessing a classification. Inconclusive triage fails visibly and
leaves existing issues open until evidence supports a decision. All classes
retain an owner and evidence; none turns the test job's failure into a pass.

**Stable identity.** A cause fingerprint uses the repository, relevant check
or shared prerequisite, affected scope (such as an environment), and a
normalized failure signature. It excludes run identifiers, timestamps and
transient log values that do not identify a distinct cause; a value naming
an affected resource or endpoint stays in. Runs showing the same cause find the same issue;
independent causes get separate issues. Several checks that establish the
same failed prerequisite can share its cause, with their evidence attached.
Keep the fingerprint on the issue and compare it exactly after searching;
a similar title is not identity, and a fingerprint anyone can copy is not
ownership: write only to an issue the triage identity created. A recurrence comments on the existing issue
with its classification and evidence, rather than filing another. A cause
that returns after recovery reopens that same issue.

**Recovery requires a check.** Close an issue automatically only when a later,
complete result actually exercises its affected scope and confirms that the
cause is absent. A skipped, cancelled, missing, partial or failed collection
is unknown, not recovered. Nor does a green result from an unrelated check
close it. Another cause blocking the affected check leaves the earlier cause
unknown. Record the recovery evidence when closing. This complements the
[heartbeat](#heartbeat-a-stopped-schedule-is-stale-never-green): a schedule
that stopped cannot close its own failure issues through silence.

**Announced flood breaker.** Choose and review a positive threshold N for
consecutive failed observations of each cause. The first failure opens or
reopens its issue; subsequent failures comment until the Nth failure, whose
update announces that further recurrence comments are suppressed, why, and
what recovery will re-arm reporting. For N = 1 the opening or reopening
notice includes the announcement. While suppressed, keep collecting evidence
and recording the cause's latest observation and count in durable state;
leave the issue open. Suppression changes notification volume, never the
check's verdict or whether other causes report. Unknown observations neither
advance nor reset the streak. A confirmed recovery posts its evidence, closes
the issue and clears the streak and suppression; the next failure reports
again. Restarting the triage process, waiting a period, or a person closing
an issue does not constitute recovery or reset the breaker.

Reporting must survive retries and overlapping runs: processing the same
observation twice neither duplicates a comment nor advances the streak, and
an old result cannot close an issue after a newer failure. Serialize changes
for each cause and retain durable progress across restarts. A tracker error
fails triage visibly; it never becomes an empty finding list or a recovery.
The [tracker mappings](mappings.md#scheduled-failure-issues) describe how a
repository can implement this practice today. Jig's reusable [reconciler](../../GLOSSARY.md) is
[future work](../../design/scheduled-failure-reconciliation.md).

## Rework across runs: a worked example

A drive stops itself when it reaches a limit: so many rounds, so many
retries. Each limit looks at one run. A line can stay inside every limit and
still redo the same work. The same changes conflict again and again, one
change undoes another, a person steps in more often than last month. No run
failed, so no run reports it. The cost shows only when many runs are read
together, and it is easy to misread: more conflicts may mean worse work, or
only more of the work that always conflicts.

The practice compares windows of delivery evidence, and warns a person only
when the change persists:

1. **Declare the limits first.** Before counting, write down what makes a
   change count (for example more than three review rounds, one or more
   unplanned interventions, a first answer later than a day), the window
   length and where windows start, the baseline, the minimum sample and every
   threshold below. A
   threshold edited after a result is no longer a measurement.
2. **Count shares of changes, with denominators.** Each measure is the share
   of changes that crossed a limit, such as conflict while the change was
   being worked. Print the count over its denominator, never a bare
   percentage. Unplanned human acts count; an ordinary approval or merge does
   not.
3. **Keep unfinished and unknown work in.** A change not yet finished is
   *open*; a change whose field was never collected is *unknown*. Report the
   share with two bounds: open and unknown work counted as not over, then as
   over. Report coverage, the share of changes whose measure is known, beside
   it. A field that is **missing** was not collected; `null`, an empty list or
   0 was collected and did not happen. The two are never the same. Medians
   hide what is missing, so print a count where you can: interventions in
   total, and for first answers the number still waiting and the oldest wait.
4. **Compare like with like.** A window may hold more of a kind of work that
   always conflicts more (a different [workload
   mix](../../GLOSSARY.md#workload-mix)). Weight each workload's share by the
   baseline's mix and compare that. Print the change as measured beside the
   like-for-like change: the difference is mix, and only the like-for-like
   change may warn.
5. **Warn only on a persistent change.** A window is *worse* when even its
   low bound sits a set margin above the baseline's high bound, and *clear*
   when its high bound is within a smaller margin. Two worse windows in a row
   warn; two clear ones in a row recover. One bad window is a spike and warns
   nobody.
6. **A missing signal is not recovery.** A window with too few changes
   (*sparse*), too little coverage or a gap in what the collector watched
   (*unavailable*), or mostly work of a kind the baseline has too little of
   (*incomparable*) neither warns nor recovers: a warning stands until clear
   windows are seen, and the report says that the signal is missing. Say, with
   each warning, what evidence would clear it.
7. **One finding per origin, with one owner.** Tell rework from backlog:
   conflicts, late rounds and interventions mean work is redone after a
   pickup; a conflict while the change waits for a person's first answer, or a
   slow first answer, mean work waits for a person, and more pickups would
   add to it. An area that shows both gets two findings, each with its own
   origin. Judge each area alone, then, measure by measure, the rest of the
   line without the areas that warned on it, and report a line-wide problem only if that still
   warns. Group repeated evidence by its origin: a path that changes keep
   undoing (for rework, only while it was warning when the measures were
   worse), then one recorded conflict cause behind at least half of the
   conflicts, else the area itself. Areas with the same origin are one
   finding, which goes to the area's owner, or to the decision owner when it
   spans areas. The origin is a lead to check, not a proven cause. A finding
   that recovers and warns again keeps its identity, and the report counts its
   returns.
8. **Do not count a repair as the problem.** A change that says it repairs a
   finding the replay had already raised (by naming that finding's id in the
   separate `repairs` claim, currently supplied by a person) is left out of
   the measures, so the fix never reads as fresh rework. It is listed on the
   finding and the same comparison rechecks it, concluding only from windows
   after its merge that could be judged. A claim that matches no finding is
   ordinary work. Separately, a repair states its
   [repair origin](../../GLOSSARY.md#repair-origin) in one `Repair-Origin`
   commit trailer (the introducing change, `none`, or `unknown`) to record
   which change introduced the defect; `none` and `unknown` identify no
   change, and the trailer alone neither identifies a replay finding nor
   excludes the repair from the measures.
9. **[Opposing edits](../../GLOSSARY.md#opposing-edits) are lines, not files.** Two changes touching one file is
   overlap. Change B undoes change A only when, at the same path and later,
   it removes the lines A added and puts back the lines A removed, each by at
   least a declared share. Replacing A's lines with other lines is no undo,
   and a change counts at most one undo. Keep apart a revert someone states,
   a person correcting their own change, and an undo between different
   owners: only the last warns, at a declared number of undos.

The report changes nothing. It may show what a scoped pause of new pickups
would affect (drives, conflict repair, merges, follow-ups and the linked repair
would continue), and it shows a person's stop and resume. A person decides; on
recovery with a stop in force, the report says that a person may resume.

The table replays synthetic lines built to a known shape. They are
demonstrations; they observe no line. Each has a baseline of two windows of
ten changes, and in the scenarios about conflicts, 2 of the 20 conflicted
(10%).

| Scenario | What was built | What the replay reports |
| --- | --- | --- |
| Opposing edits | One path is changed, then changed back by another owner, then changed again, over two windows | Two undos between owners: a warning at that path. The path is then untouched, so the signal is missing and the warning stands |
| Stated revert | Two reverts that say so, by a different owner each time | Two undos, both stated reverts: no finding |
| Overlap only | Four changes each add different lines to one file | Six pairs overlap, none undoes another: no finding |
| Spike | 5 of 10 changes conflict in one window, then 1 of 10 | One worse window (+40 points), then clear: no finding |
| Sparse | All 4 changes in each judged window conflict | 4 changes is under the minimum of 8: every window is sparse, nothing warns |
| Sustained | 5 of 10 conflict in each of four windows | Worse in all four (+40 points); warns after the second, one finding with one owner |
| Recovery | Two such windows, then two with 1 of 10, a person's stop in force | Warns, then recovers after the second clear window; the stop remains, so a person may resume |
| Unavailable | Two such windows, then two whose conflicts were never collected | Coverage 0% in both: unavailable, not clear; the warning stands and the signal is missing |
| Mix shift | Docs work falls from 14 of 20 changes to 3 of 10; feature work conflicts in 2 of 6, then 3 of 7 | Change +20 points as measured, +3 like for like: no finding |
| Backlog | First answers take 40 hours and 5 of 10 changes conflict while waiting | 10 of 10 slow answers against 0 of 20, and 5 of 10 waiting conflicts: a backlog finding; rework measures stay clear |
| Repair | A warning, a repair change that names it, a stop and pending work | The repair is left out and listed, its recheck pending (0 of 2 windows since its merge could be judged); a new pickup would wait, the linked repair, drives, conflict repair, merges and follow-ups continue |

An experimental, read-only replay
([tools/recurring-rework/](../../tools/recurring-rework/README.md)) runs the
comparison over an evidence file or one of these scenarios. No collector writes
such a file yet. [M12](../M12-parallel-agent-ergonomics/README.md)'s conflict
analysis says where conflicts gather;
[M8](../M8-learning-loop/README.md#a-cause-that-returns) says what happens
when a cause returns.

## What happens after the merge

A change can merge with its tests green and every review finding settled and
still be reverted or repaired in the weeks after. Other delivery signals each
answer a different question: defect-escape tracking watches whether a known
review finding came back later, recurring-rework analysis tracks rework across
delivery runs, and an outcome check measures whether a declared product goal
landed in the weeks after merge. None of them answers the code-level question
about a merged change: was it reverted, or were its lines repaired, afterwards?
A defect no reviewer raised and no goal check named is invisible to all of them.

The practice measures a change's post-merge repair before a decision reads a
cost-per-delivery or convergence-speed figure beside it:

1. **Declare the protocol before scoring.** Write down the follow-up window
   (28 days, with a 14-day second reading), the size bands, the candidate
   repair thresholds (how many lines, what share of the later change, how
   soon), the repository's declared repair classification signal with any
   fallback declared and reported apart (see
   [M11 mappings](mappings.md#post-merge-repair-signals)), the mechanical
   changes, and the paths the repository declares derived, generated, vendored
   or lock files. Print a digest of the values; a threshold edited after a
   result is no longer a measurement.
2. **Keep the outcomes apart.** A [stated revert](../../GLOSSARY.md#stated-revert)
   says it reverts the change; a [stated repair](../../GLOSSARY.md#stated-repair)
   names the change as the origin of the defect it repairs; a
   [candidate repair](../../GLOSSARY.md#candidate-repair) is a later
   repair-type change that modifies or deletes enough of the change's lines
   within the window; a [planned follow-up](../../GLOSSARY.md#planned-follow-up)
   settles a review finding the change deferred and is expected work, never a
   repair; any later revision is the share of the change's lines another
   change touched. A mechanical change (a release, a regeneration, a
   dependency update) is left out of tracing and repairs, a whitespace-only
   edit or a pure rename is no revision, and line provenance follows surviving
   lines across renames.
3. **Count shares with denominators, bounds and coverage.** Every rate is a
   count over its denominator across one repository and one size band. A
   change whose window has not closed at the cut stays open, not clean: an
   observed repair raises the lower bound while the open window stays outside
   coverage, and open or unknown work sits in both bounds. A missing attribute
   is unknown, never zero. Compare further attributes from an optional
   evidence file within the same size band.
4. **A candidate is a lead, not a verdict.** Report candidate rates as
   candidates, unadjudicated, and print a seeded audit sheet from flagged,
   loosely flagged and unflagged control rows that hides each row's group and
   threshold scoring features. A person grades a sample bound to that sheet;
   only then does the report state precision.
5. **Pair the figure with every cost or speed claim.** A cost-per-delivery or
   convergence-speed figure is quoted with this figure or with an explicit
   "unmeasured". A cheap delivery repaired twice is not cheap.

An experimental, read-only study
([tools/post-merge-outcomes/](../../tools/post-merge-outcomes/README.md))
measures this over an optional evidence file and local git history, or over
demonstration scenarios. It reads local files and the local git history only,
writes nothing, calls nothing and changes no policy; it ships with no release
and is no maturity requirement. Maturity scoring stays unchanged while this
practice is experimental: no collector writes the evidence in production yet,
and no validated, graded results exist to justify gating maturity on it.

## Maturity levels

- **Lite** — the process events you care about are **named and documented**
  ([`TELEMETRY.md`](templates/TELEMETRY.md) + [`event-schema.yaml`](templates/event-schema.yaml)),
  and **at least one is actually emitted** (start with gate results — you
  already run gates). Enforcement may be convention.
- **Standard** — a **metrics registry** exists with wired sources and the
  [no-dark-instruments check](reference/no-dark-instruments/) runs
  (mechanical); **review outcomes and gate results are emitted as events**
  validated by the [event-schema lint](reference/event-schema-lint/);
  **every scheduled job is in the [cadence registry](templates/scheduled-jobs.yaml)
  and a scheduled watcher classifies its runs**, failing for a job that is
  stale or red (mechanical); **each external-precondition registry
  [reconciles one current issue](#one-current-issue-for-external-preconditions)**
  that closes only after a complete healthy observation (mechanical); and
  scheduled failures have evidence-only test jobs and separate triage that
  maintains one issue per cause, with confirmed recovery and an announced
  per-cause flood breaker (mechanical).
- **Strict** — both gates run in [CI](../../GLOSSARY.md) with their self-tests
  (mechanical); **the watcher reports to an external monitor on success and
  on failure**, so a watcher that stops is itself an incident;
  **reviewer/lens promotion decisions cite recorded measurements**
  (ties to [M7](../M7-pr-lifecycle-review/) / [M8](../M8-learning-loop/)); and
  dashboards for **gate pass-rate, review-adoption, and cost** exist and are
  reviewed on a cadence.

## Adoption steps

1. Copy [`TELEMETRY.md`](templates/TELEMETRY.md) and
   [`event-schema.yaml`](templates/event-schema.yaml); prune the event set to
   what you emit, and wire one emitter for real — `gate_result` is the cheapest
   start (the [M1](../M1-gates-enforcement-ladder/) gates already produce the
   pass/fail).
2. Start a [`metrics-registry.yaml`](templates/metrics-registry.yaml): register
   only metrics you will actually watch, each with a **wired** source and an
   owner.
3. Add the [no-dark-instruments gate](reference/no-dark-instruments/) so a
   metric can never merge with an unwired source, and the
   [event-schema lint](reference/event-schema-lint/) so emitted events can't
   drift from the schema.
4. Build dashboards from the registry (recipes per backend in
   [mappings.md](mappings.md)); review them on a cadence.
5. List every scheduled job in a
   [`scheduled-jobs.yaml`](templates/scheduled-jobs.yaml) with the cadence you
   expect, add the [coverage check](reference/heartbeat/) so a new schedule
   cannot arrive unlisted, and run the
   [heartbeat classifier](reference/heartbeat/) on a schedule of its own over
   the provider's run history ([collectors per provider](mappings.md#heartbeat-monitoring)).
   Make it fail on red and on stale.
6. Have the watcher report to an external monitor on both outcomes, and have
   the monitor page when a report is missing.
7. Separate scheduled-check evidence collection from triage. Adopt the
   [issue lifecycle above](#scheduled-failures-one-issue-per-cause), choose N
   per cause policy, and verify recurrence, suppression, recovery, unknown
   evidence, concurrent runs and replay before enabling tracker writes.
8. Gate every promote decision in [M7](../M7-pr-lifecycle-review/) /
   [M8](../M8-learning-loop/) on a measurement from a **live** instrument —
   never a dark one.

## Status

### Runnable form

Jig's [`drive-pr`](../../plugin/skills/drive-pr/README.md) skill measures
the review process it runs, as scripts a repository can call on its own:

| Script | What it measures |
|--------|------------------|
| `loop-metrics.ts` | One pull request's review-loop cost: rounds, threads, the outcome mix, and how much of the final change landed after review began. A drive prints it when it stops |
| `defect-escape.ts` | Whether findings the loop declined to fix (`wont-fix`, `deferred`) came back as defects |
| `fractal-metrics.ts` | The cross-PR scoreboard: review figures and merged-PR conflict share with coverage over a window, each judged against a recorded baseline whose source document must still contain it, so a stale baseline is caught |
| `fleet-health.ts` | Ceremony against progress: review rounds and follow-ups weighed against merged product work, with the thresholds in the repository's own fleet-health file. Beside the stalled-epic signal it keeps an [epic census](../../GLOSSARY.md): started epics that are finished but still open, blocked on a last child or two, or owned by nobody. The census is read-only, feeds the closure step, and repeats that closing needs an acceptance verdict |

Their configuration is `fleet_health` and `drive.escape_baseline_doc` in the
[configuration reference](../../plugin/CONFIGURATION.md#fleet_health).

### What the module provides

| Piece | What it is |
|-------|------------|
| [`templates/TELEMETRY.md`](templates/TELEMETRY.md) | The copyable model: events → metrics → promote/demote, linked to [M7](../M7-pr-lifecycle-review/)'s precision bar and [M8](../M8-learning-loop/)'s measure step |
| [`templates/event-schema.yaml`](templates/event-schema.yaml) | A generic schema of typed process events |
| [`templates/metrics-registry.yaml`](templates/metrics-registry.yaml) | The registry of process metrics, each with a wired source and an owner |
| [`reference/event-schema-lint/`](reference/event-schema-lint/) | Validates an emitted event stream against the schema |
| [`reference/no-dark-instruments/`](reference/no-dark-instruments/) | Fails when a registered metric's source is missing, empty or a placeholder |
| [`templates/scheduled-jobs.yaml`](templates/scheduled-jobs.yaml) | The cadence registry: every scheduled job, how often it must produce a result, its grace and its red threshold |
| [`reference/heartbeat/`](reference/heartbeat/) | The classifier (green, degraded, red, stale, running, over a run history and the registry) and the coverage check (a scheduled workflow missing from the registry fails) |
| [`mappings.md`](mappings.md) | Telemetry and analytics backends, where events are emitted from, dashboard homes |
| [maturity criteria](../../plugin/skills/audit/criteria/M11-process-observability.yaml) | The criteria the [audit skill](../../plugin/skills/audit/README.md) scores |

Jig declares its own scheduled workflow in `.config/scheduled-jobs.yaml` and
runs the coverage check in its gates. It does not yet run the watcher: that
needs a monitor account, which is a person's decision, so the watcher and its
dead-man's switch are described and tested here but not yet switched on for
Jig itself.

Each reference gate is a standalone Bun script with a self-test and fixtures.
The parity and precision computation is not repeated here: it is
[M8](../M8-learning-loop/)'s [parity report](../M8-learning-loop/reference/parity-report/),
and M11 owns the emission, registry and dashboard side.

### Left out by design

- **Product outcome checks.** Whether a change improved its intended product
  signal is a later measurement of a
  [delivery goal](../../GLOSSARY.md#delivery-goal), recorded in a
  [Procedures outcome record](../../design/procedures.md#findings-and-follow-up)
  and read over a comparison window after delivery closes. It is not a
  process metric or event, so M11 stays focused on delivery metrics
  ([the outcome check study](../../design/outcome-check-study.md)).
- **A dashboard product and threshold values.** The specific charts, layout,
  backend wiring, metric thresholds and alert values belong to each
  repository. The module provides the mechanism (typed events, a wired
  registry, the two gates) and the decision rules, not the numbers or a
  particular vendor's dashboard.
- **A monitor product, and the cadences.** Which external monitor receives the
  watcher's reports, and which jobs run how often, are the repository's.
  [mappings.md](mappings.md#heartbeat-monitoring) lists the products that
  support the pattern; the module requires only a monitor that raises an
  incident when an expected report does not arrive.
- **Automatic repair.** The heartbeat says a job is stale or red and does not
  restart or repair it. External-precondition findings and scheduled-failure
  triage maintain tracker issues for people to act on, but never repair the
  inspected system; classification does not approve a changed expectation.
- **A required backend.** Telemetry backends (product-analytics tools, data
  warehouses, CI-native metrics) appear only as options in
  [mappings.md](mappings.md).
- **CI time and cost.** Measuring what each workflow and job costs, so a
  decision about what runs where cites a number, is
  [M13 pipeline economy](../M13-pipeline-economy/README.md)'s Strict level.

### Future

An emission-coverage check, a test that runs a program over fixtures and
fails on a metric its registry declares that no run emitted, closes the gap
the no-dark-instruments check leaves (a source named is not a source that
sends). It joins this module once a repository's own process telemetry has
used one.

A reusable scheduled-failure reconciler on the existing tracker interface is
[designed](../../design/scheduled-failure-reconciliation.md), but not shipped.
The doctrine and tracker mappings above are adoptable with a repository's own
triage; no new runtime configuration or tracker-writing command is provided.

An automatic pause of new pickups on a recurring-rework warning, and a
maturity criterion for it, wait until a real line has been studied. Until
then the [replay](../../tools/recurring-rework/README.md) stays advisory
tooling, and no maturity level asks for it.
