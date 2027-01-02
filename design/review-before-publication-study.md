# Reviewing a change before publication: a study design

**What problem this solves.** A worker's change becomes a pull request before
an independent reviewer reads it. When the review has findings, the change
goes back through the whole line: wait for the checks, claim a repair, run an
agent, push, and be reviewed again. A [private
review](../GLOSSARY.md#private-review) would run on the host before the pull
request opens, where a fix and a new review take minutes. That only helps if
the review after publication continues from the private one. If it starts
over, the change is reviewed twice and still goes back. This design says what
a replay already showed, what has to exist before a trial, and which result
would settle the question.

It extends [managed review](hub-managed-review.md)
([#3591](https://github.com/jig-harness/jig/issues/3591)). No review policy,
merge rule or authority changes, and nothing here is built.

## What the replay showed

On 2026-12-28 Jig's own reviewer, in the version then in use, read 32 randomly
chosen merged [pickups](../GLOSSARY.md) offline, from their first published
versions. It posted nothing. In 26 of them the first run had findings. For
those, an agent fixed or rejected the findings and the reviewer read the
result again, at most twice. A fresh review of the whole change then judged
the result, and the commit that was really merged. The pull requests, versions
and figures per case are in [the record of the
replay](https://github.com/jig-harness/jig/pull/5562#issuecomment-8163925494).

| Question | Result |
| --- | --- |
| Does an earlier run find what the published review found? | One run found 70 to 73% of its 66 findings, two runs together 80% |
| How long does the private loop take? | A median of 3 minutes and $0.23 at list price. These pull requests had been open for a median of 176 minutes |
| Is the result as good as what was merged? | A fresh review raised 14 high findings after the loop and 17 on the merged commits, against 26.5 on the first versions, the mean of two runs. The first two are too close to tell apart |
| Does a fresh review come back clean? | After the loop in 1 of 26, on the merged commits in 3 of 26 |
| Did the merged commits hide serious defects? | No sign of it. An independent reader checked 12 high findings on them, chosen because no earlier round had settled them. All pointed at something real, wholly or in part. The reader rated two medium and ten low |

Two lessons shape the trial:

- **A clean review cannot be the goal.** A reviewer that starts over found
  something in 48 of these 52 reads. Today's line settles because a later round
  reads only what changed and holds small findings back.
- **The public review has to continue from the private one.** A first round
  holds almost nothing back: in 270 recorded pickups it opened a thread for 909
  of its 913 findings. The fresh review found something rated medium or high in
  25 of the 26 changes, so those would have gone back for repair anyway.

The replay has limits. Its fixing agents could not run tests. It used one
repository and one reviewer. It reviewed the whole change after every fix, which
the [second replay](#tested-offline) did not, and the reader checked only
findings rated high.

## Start a repair sooner, first

A smaller change needs no private review. The Hub starts a repair only when the
reviewer and every required check have finished, so that
[one round answers both](../packages/hub/README.md#repair-the-pull-request).
The review is usually done long before the checks. Starting as soon as it has
findings would have saved a median of 13 minutes for each of the 31 recent
pickups that a review sent back, about a tenth of the time they were open.

The cost is sometimes a second round. In at least 6 of their 40 repairs a check
failed as well. The round takes along every check that has failed by the time a
host claims it. One that fails later needs a round of its own, unless the push
of the first has replaced the commit by then.

This effect is too small to show in a trial on open time, and the replay gives
its size. Decide it as an ordinary change, and compare the time from review to
next version and the rounds per pull request before and after.

The trial below waits until this has been in use for about two weeks, since it
changes what the trial compares with and may make a private review unnecessary.

## What has to exist before a trial

1. **A review that can be continued.** The reviewer keeps its memory in its
   own comment on the pull request, so it has none before one exists. It needs
   to accept its own earlier record, bound to the commit, base, policy version
   and reviewer version, and then read only what changed since.
2. **A reviewer the worker cannot reach.** The host runs the pinned reviewer
   outside the worker's isolation, on a read-only copy, with the policy of the
   protected base and no forge token. The worker sees the findings as untrusted
   text. It never sees the reviewer's credentials or writes its record.
3. **A publisher for the record.** The [trusted host
   publisher](hub-managed-review.md#where-the-reviewer-runs) posts the record
   as the first round, under the reviewer's own identity. It posts only the
   record that the reviewer made for that exact commit, unchanged.
4. **A new step in the attempt.** After the worker's checks pass and before the
   result is handed over, the agent gets the findings and may change the code.
   The step that exists today only repairs the form of a result that can't be
   read or applied, and keeps the change as it is. The new step covers first
   versions and repairs, and needs no new kind of order.
5. **Checks after every correction.** A corrected change passes the worker's
   checks again, or the last version that passed them is handed over.
6. **A limit.** At most two corrections and ten minutes, checks included. When
   the review fails or takes longer, the change is published as it is today.

The record lists every private finding with its outcome, also the rejected ones
and the reason. It counts as review evidence only once it is posted for that
exact commit.

### Tested offline

The mark for going on was set before the test: with a review that continues, at
most a third of the changes may still have a finding open for the public
review. A second replay of the same 32 pickups, on 2026-12-28, met it. A private
copy of the reviewer started each later run from the record of the run before.
[The record](https://github.com/jig-harness/jig/pull/5562#issuecomment-8166167817)
has the figures per case.

| Private corrections | Changes that would still go back |
| --- | --- |
| None, as today | 26 of 32 |
| At most one | 9 of 32 |
| At most two | 2 of 32, with a 95% interval of 2 to 20% |

In four more changes the agent rejected every open finding, and no reviewer read
that answer. If all four came back, it would be 6 of 32. The loop took a median
of 3 minutes and $0.22 for the changes that had findings.

**No difference in the code showed.** A fresh review of the 26 results that the
first replay also has raised 61 findings, 13 of them high, against 61 and 17 on
the merged commits. The 95% interval for high findings per change runs from
0.42 fewer to 0.12 more. Counts that nobody checked cannot show that the code is
equally good, which is why the trial keeps its quality guard.

The share is low because a later round reads only changed lines and raises only
severe findings, as it does on a pull request today. So the loop should reach a
similar place earlier. How much time that saves on real pull requests is what the
trial would show.

## Protocol fixed before scoring

- **Decision owner.** The maintainer who sets the review policy. The study
  informs the choice and changes no policy.
- **Question.** Does a private review that the public one continues bring a
  pickup to merge-ready sooner, without letting more defects through?
- **Arms.** `today`: the line as it is when the trial starts. `private`: the
  same line with the private review in every attempt that hands over a change.
- **Assignment.** A coin per pickup, drawn from its issue before launch. Every
  later attempt and repair of that pickup keeps its arm. Count each pickup in
  the arm it was given, whatever happened to it, also when it never published.
- **Primary outcome.** Time from the first launch of the worker to the first
  moment the pull request is merge-ready. Time from opening would hide the
  minutes that the private review adds before it.
- **Unfinished pickups.** Follow each pickup for seven days from its launch. One
  that is not merge-ready by then, was given up or never published counts as
  seven days. The trial ends when the last pickup has had its seven days.
- **Estimate.** The ratio of the geometric mean times, `private` over `today`,
  with a two-sided 95% interval from resampling pickups within each arm.
- **Quality guard.** The same pinned reviewer reads every merged commit afresh.
  An independent reader who does not know the arm checks each high finding and
  rates it. Compare the raw count per pull request, and report every defect the
  reader confirms as high.
- **Also reported.** Published versions, cost, findings rejected, private
  reviews that failed or ran out of time, and what a person had to answer.
- **Sample.** 180 pickups per arm. In the 45 most recent ones, the logarithm
  of open time had a standard deviation of 1.13, so 158 per arm show a cut of
  30% four times in five. A rise from 0.65 to 0.95 high findings per merged
  pull request needs about 140 merged per arm, and 180 leaves 144 when a fifth
  stay unfinished. Work the size out again from launch times, with unfinished
  pickups counted as above, before starting. At the present pace the trial
  takes about six weeks.
- **Adopt** only when the 95% interval of the ratio of times lies below 1, its
  estimate is at most 0.8, the interval for the added high findings stays below
  0.3, and the extra cost is at most $1 per pickup.
- **Leave today's line** when the trial finishes and any of these fails.
- **Withhold** when more than a fifth of the pickups in either arm are
  unfinished after seven days, or when the reviewer, its policy or the repair
  rule changed during the trial.
- **Stop at once** when the worker could read the reviewer's credentials or
  change its record, or when a defect confirmed as high was in a private record
  and missing from the public one.

## What would change this design

- The earlier repair turns out to save most of what a private review could. Then
  keep that and drop the private review.
- Most of the remaining time turns out to be waiting for a free host. Then more
  capacity helps, and a private review makes it worse, since it keeps a host
  busy for longer.
- Another reviewer re-finds much less than 70%. The result here holds for one.
