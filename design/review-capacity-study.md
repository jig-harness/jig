# Review capacity and new pickups: a study design

**What problem this solves.** A line of agents can start work faster than
the person who reviews it can answer, approve and merge. Each new pickup
then adds to a queue of work waiting for that person: questions to answer,
decisions parked for them, pull requests to approve or merge. Work that
waits long goes stale. A ready pull request falls into conflict with its
base, or its head moves past the one its checks verified, and it is driven
again, so starting more work can mean finishing less. The obvious remedy, a
[start limit](../GLOSSARY.md#start-limit) that holds new pickups while the
review queue is full, has costs of its own: every held pickup is a delay, a
limit read off a partial record of the queue holds work for nothing, and a
limit that touched the work already in flight would lengthen the queue it
means to drain. This design says how to find out, from the
[outcome log](../GLOSSARY.md), whether and when such a limit would help,
before anyone turns one on.

This is the design of the study in backlog issue
[#3315](https://github.com/jig-harness/jig/issues/3315), one of the studies
of where autonomous delivery needs a person
([#3314](https://github.com/jig-harness/jig/issues/3314)). The study's tool
is built, as an experimental and read-only command:
[tools/review-capacity/](../tools/review-capacity/README.md). The practice
it serves is in [M12](../modules/M12-parallel-agent-ergonomics/README.md#limiting-starts-at-the-slowest-stage-a-worked-example)
and [M11](../modules/M11-process-observability/README.md#counting-waits-without-dropping-open-work).
No dispatch decision changes.

## How it works

### The protocol, fixed before scoring

A study states these before it reads a figure, and its report keeps them:

- **Decision owner.** The maintainer who sets a line's intake: the person
  who decides whether the [dispatcher](../GLOSSARY.md) holds new pickups,
  today by hand through [pickup holds](../GLOSSARY.md) and the red-base
  pause. The study informs that decision; it makes none.
- **Question.** Would a start limit on new pickups, keyed to the review
  queue, have held work while the queue was deep and old, and does the queue's
  depth go with [lost readiness](../GLOSSARY.md#lost-readiness) and longer
  waits per merged pull request?
- **Inputs.** The log's monthly text copies covering the window, the
  baseline window and the stretch before the release that began logging
  needs (0.314.0); optionally the forge's record of each pull request's
  merge or close (forge facts). Each input's completeness is reported: a
  missing optional source limits what the report may claim, and missing
  required evidence blocks the comparison it feeds, as
  [Jig Procedures](procedures.md#evidence-that-can-be-replayed) asks of
  replayed evidence.
- **Windows.** A window of 14 days ending at the last row, and a baseline
  window of the same length and scope: the fortnight before it, or one
  before a change the study weighs. Windows of different lengths are never
  compared.
- **Sample.** Every new pickup in the window, and every wait that overlaps
  it, including the ones already open when it starts and still open when it
  ends.
- **Criteria for acting.** Consider a start limit only when all of these
  hold. In the study window, the review queue's arrivals outpace its
  clearances, over the window and over its last week (the report's `arrived`
  line: `arrivals` above `clearances`, and `recentArrivals` above
  `recentClearances`, each at least one). Between the windows, the
  comparison is not withheld, and the window whose queue is deeper (the
  higher time-weighted mean depth, observed, over the stretches the rows
  observe) has the higher review wait and lost readiness per merged pull
  request. In the study window, the replay holds more new pickups than it
  starts (`wait` above `start`), unknown verdicts do not outnumber the held
  ones (`unknown` at most `wait`), and it holds them in more than one
  stretch (`holds` above one, so the holds are not a single burst); and the
  sensitivity table's nearest rows at the chosen hold depth (the next depth
  below and above it in the sweep, each with a positive age limit) also
  hold more new pickups than they start.
- **Criteria for withholding judgement.** Either window observed below the
  coverage floor (90% by default); a log that does not reach back before
  need rows began, when needs count; a window that merged no pull request
  (nothing to compare per merged pull request); windows whose queues are
  about as deep, which cannot show whether depth goes with lost readiness;
  or unknown verdicts outnumbering either decisive one. The report withholds
  its own conclusion on the first three; the person reading it applies the
  last two. A negative result, where the deeper
  queue goes with no more lost readiness and no longer waits, is a result:
  record it.
- **Evidence gaps, time and cost.** The report lists what it could not see,
  and ends with its own running time. It reads local files only; forge
  facts, when wanted, are one listing per repository that a person runs.
- **Delay to first actionable feedback.** A wait's time from when it began
  to the first end the log shows that settles it: for a need, a person's
  close (not a tick, a steward or a facts change); for a ready pull
  request, a merge or a delegated merge. A wait still open at the window's
  end has had none yet and is not counted; the share of ended review waits
  whose end names a person or a merge is reported beside it.

### What counts as waiting on a person

The log keeps two kinds of wait for a person, and the study reads both:

- **Needs**: a `need-opened` row when a need first appears on the line, and
  a `need-closed` row once it has been absent from two lines in a row, timed
  at the first. A need that closes and reopens within half an hour is one
  wait that flickered. Needs whose cause asks a person to keep the host
  running (an account, a quota, storage, a provider, a red base) are
  reported apart as operations needs and never counted as review.
- **Ready pull requests**, waiting for an approval or a person's merge. No
  row says when a pull request becomes ready or stops being ready: the
  board's [ready episodes](../GLOSSARY.md) are designed
  ([§ What waiting cost](dispatch-board.md#what-waiting-cost)) and not yet
  written. The study therefore reads a wait as beginning when a drive ends
  converged, or when a `ready` notice names its lane, and ending at a forge
  fact's merge or close, at a delegated merge, at a follow-up's start (a
  merge came before it), or at a new drive's start: readiness lost, with
  the re-drive's cause (a conflict with its base, its head moved past the
  verified head, or a re-arm). A forge fact decides over the log where the
  two disagree: a follow-up the log shows starting on a pull request the
  fact lists as open ends no wait, so the listing is taken after the window
  ends.

A delegated merge clears its wait without a person, so its wait counts as
self-clearing, beside serialized holds, drives (waiting for checks happens
inside them, and the log times a drive as a whole), follow-ups and steward
runs. None of it is counted in the review queue.

### Counting waits without dropping open work

The study counts every wait as
[M11 § Counting waits without dropping open work](../modules/M11-process-observability/README.md#counting-waits-without-dropping-open-work)
says, and these are the log's particulars:

- The tick's own rows are the heartbeat. A silence between them longer than
  an hour is a stretch the rows cannot speak for, and so is, when needs
  count, a stretch written by a release that did not log needs. A failure
  notice marks a repository's reads failing until the next of the tick's own
  rows about it that shows a read working (not another failure notice, a
  defect, or the heartbeat row the tick writes whatever its turn read), and
  the tick's until its next need row.
- A need first seen by the tick that ended such a stretch may have begun
  anywhere in it; a need within a minute of the first tick row of an
  observed stretch was opened by the tick that ended the silence before it,
  and a need seen later in the stretch is seen at its own time. A need seen
  by the first tick that logged needs, or before the first observed
  stretch, has no bound at all. Each is a
  [censored wait](../GLOSSARY.md#censored-wait), counted with its bound.
- The study keeps two series of the queue. The observed series counts the
  waits the rows show; the upper series adds every wait the rows allow but
  do not show: a merge no row showed ready (it waited since the last
  moment the rows show its pull request was not ready, a drive's start
  that lost readiness, or since the rows began; a forge fact for a pull
  request no row names is an unseen wait too), and a ready pull request
  with no end seen and no forge fact to say it is still open (a merge
  with no follow-up leaves no row of its own; a drive that ended with the
  pull request merged leaves an ended row of class `merged`, which counts
  as completed work). The queue as it was lies between them wherever the
  rows are observed.
- The time-weighted mean depth and the peak are taken over the stretches
  the rows observe in the window only; an unobserved stretch is unknown and
  never counted as an empty or unchanged queue. The observed share of the
  window is reported beside them.
- When the rows begin after need rows did, a need already open then and
  never closed is invisible, so the upper series is no bound: the study
  judges no pickup clear. No row marks a pull request already ready when
  the rows begin, so a study that counts ready pull requests, alone or
  with needs, judges no pickup clear either.

### The candidate rule

Hold new pickups while at least *H* pieces of work wait for a person in the
repository's review queue and the oldest of them has waited at least *T*;
resume once no more than *R* wait, *R* below *H* so a queue hovering at the
limit does not start and stop by turns. The study's starting values are
*H* 4, *T* 24 hours and *R* 2: points for the sensitivity table to move
from, not a recommendation. Depth and age are both needed. Depth alone holds
on a burst that clears within hours; age alone holds for one old question
nobody is answering.

Where the rows are not observed the rule's state is unknown, and it stays
unknown until the queue decides it again: deep and old enough to hold, or
drained to the resume depth. Since the rule depends on the path the queue
took, it runs over each series from the start of the rows. A new pickup
**would wait** where even the observed series holds, **would start** where
even the upper series is clear, and is **unknown** anywhere else. How long a
held pickup would have waited runs from its launch to where the observed
series' hold lifts (at least), and, where the upper series bounds the queue,
to where the upper series' does (at most); where it does not bound the
queue, the latest wait has no bound seen. A person's release cuts the
hold's spans and lifts a hold already on when the release starts.

The sensitivity table replays the same log under other thresholds, by
default hold depths of 2, 4, 8 and 16, each with no age limit and with a
day, resuming at half the hold depth. One queue per repository is the
default; `--pool` judges every repository against one shared queue, for a
person who reviews several.

### What the rule never holds

The rule judges new pickups only: the first launch of an item the log
shows. Drives (re-arms and takeovers), conflict repair, merges (delegated
merges included, and whether a pull request may be merged that way),
follow-ups, steward runs and relaunches of items already picked up keep
their admission, and the replay counts each kind it saw while it would have
held. Holding any of them would keep work in the queue the limit means to
drain. A relaunch differs from the red-base pause, which holds relaunches
too, because a red base breaks every pickup alike; here the item is already
admitted and claimed, and holding it would strand the claim.

Expedited pickups would pass the limit as they pass a red base
([overlap-aware admission § Expedited pickups](overlap-aware-admission.md#expedited-pickups)).
The log does not record a pickup's priority, so the replay holds every new
pickup alike, which overstates what would have waited.

### How a person would override it

Nothing here is built; these are the overrides a live rule would need, each
modelled on one the dispatcher already has:

- **Resume for a stretch**, as `dispatch.red_base_resume_at` acknowledges a
  red base ([§ Pausing pickups on a red base](overlap-aware-admission.md#pausing-pickups-on-a-red-base)).
  The replay models it with `--release <from>/<to>`: a pickup in such a
  stretch is released by a person, a hold already on lifts when the
  stretch starts, and the stretch cuts the rule's hold time, whatever the
  rule says.
- **Let one item through**, the inverse of a pickup hold that `jig send`
  writes and `release` withdraws.
- **Leave it off.** Like the [load factor](../GLOSSARY.md), which reports
  what it would hold before a person turns its limit on, a live rule would
  report first and hold only once switched on.

### Demonstrations

`--scenario` builds synthetic rows of three shapes and reads them through
the same path as a real log. They show the rule's behaviour on a queue whose
shape is known; they observe no line.

- **A growing queue**: review needs arrive every three hours and a person
  clears one every eight. The rule holds new pickups from the second day
  and never resumes, while drives, a conflict repair, follow-ups and a
  delegated merge carry on.
- **A transient burst**: six needs arrive within an hour and clear within
  a few hours. The age limit lets every pickup start; a depth-only rule
  holds two of them, about two hours in all.
- **Recovery**: seven needs are waiting when the window opens, a person
  releases starts for its first six hours and clears a need every two. The
  pickups in the release start, the two after it wait, and the rule resumes
  once two needs remain.

The replay never shows time saved. It reads the queue that followed the
starts that really happened, and a held start would have changed what came
after it.

### The audit criteria

M11's and M12's audit criteria stay as they are. The start limit is
advisory practice, its only tooling is experimental, and a criterion would
score repositories on a measurement no line has yet validated, which the
rule against unproven dials keeps out
([AGENTS.md](../AGENTS.md#writing-conventions-mandatory)). The criteria are
reviewed again if a study's result leads to a live rule.

## Build order

1. The study: the tool, its demonstrations, and the practice in M11 and
   M12. Built.
2. Run the study on a host's log with a baseline window, and record the
   result on the issue: act, leave intake alone, or withhold judgement, with
   the evidence gaps.
3. Only if the criteria for acting hold: write the board's ready-episode
   rows, so the ready queue is observed rather than inferred, and run the
   study again.
4. Only if a later study, run on the board's own ready-episode rows from
   step 3 with the same windows and rule, still meets the criteria for
   acting: design a live rule as a gauge the dispatcher reports before a
   person switches it on, and never enforce it.

## Left out

- **Live enforcement.** The study holds nothing.
- **A universal queue limit.** A limit is a repository's own, set from its
  own study; the defaults are starting points for the sensitivity table.
- **Account caps, validation load and delegated merge eligibility.** Each
  has its own mechanism ([validation capacity](../GLOSSARY.md), the
  [delegated merge policy](../docs/adr/ADR-0030-delegate-merges-at-the-certified-head.md));
  the study neither reads nor changes them.
- **A claim of time saved.** The replay cannot make one, so the report says
  so.

## Review

Reviewed on 2026-12-16 by a fresh-context adversarial reviewer (a subagent
that did not write the design), at commit `c30fcb2f2` plus this pull
request's changes, covering the design and its build order. The review's
points were settled in the text: the depth figures count observed stretches
only, the criteria for acting and for withholding judgement name the
figures the report prints, forge facts decide over the log and their
completeness is counted, a drive that ended with the pull request merged
counts as completed work, delay to first actionable feedback is defined,
and every build-order step carries its evidence gate.
