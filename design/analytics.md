# Analytics, what came of the work: design

**What problem this solves.** Jig starts agents, reviews and repairs what
they make, and helps to merge it. A month later nobody can say what a finished
change took, what it cost, or whether a new rule made the next ones better.
The [hub](../GLOSSARY.md) shows what runs now, and forgets most of the rest
after 28 days. With this built, a person reads one short page a week, opens
the changes behind a number on it, and can try a new setting on every second
piece of work before making it the rule.

This is the design of [plan.md](plan.md) item 67
([#3589](https://github.com/jig-harness/jig/issues/3589)). It decides what is
built of [Seeing where the work went](hub-data.md#seeing-where-the-work-went)
and of the operation
[`OP-EXT-14`](hub-protocol/catalog-effects-and-extensions.md). Where they
differ, this design wins once it is accepted. The first steps of its
[build order](#build-order) are in Jig: they record, and nothing shows it yet.
What existed before them is under [What the hub records today](#what-the-hub-records-today).

In this text a *change* is one pull request that Jig opened or took over, from
the first start of an agent to its merge or close, or an item on which an agent
worked without ever opening one. *Scaffolding* is everything
that guides the agents: instructions, skills, rules, checks and settings. *Use*
is what the tokens of a change cost at list prices, whoever pays.

## The decisions it serves

A measure is built only if a person would decide something differently after
reading it.

| # | The question in plain words | Who asks | How often | What they do differently |
| --- | --- | --- | --- | --- |
| 1 | Which open change do I rescue, split or stop? | Developer, lead of a team | Weekly, or when one hangs | Step in, or close it before it takes more |
| 2 | What do we repair next in the scaffolding? | Lead | Weekly | Write the missing instruction, speed up or drop a check, change a reviewer's rule |
| 3 | Where does finished work stand still? | Lead | Weekly | Add a slot, move a check |
| 4 | Which kind of work do I hand over, and which do I split or keep? | Developer | Monthly | Label more of one kind; write a better issue for another |
| 5 | Is the money well spent? | Whoever pays | Monthly | Raise or lower a cap, move work between a subscription and paid use |
| 6 | Which model, at which effort, for which kind of work? | Lead | When a model or a price changes | Change the runner that serves a kind of work |
| 7 | Did the last repair of the scaffolding help? | Lead | Some weeks after it | Keep it, take it back, or try it elsewhere |

Left for later: *how much may merge without a person reading it?* Few merged
changes are known to come back, and how long one area needs before the figure
means anything isn't measured.

One pull request can grow enough during review to need splitting. Show its
size over successive versions for that one change alone, also where the change
is named as open or as worth a look. Tests, generated
files, reformatting and a moving base can all change the count.

Leave out lines and tokens as achievements, commits as a measure of output,
the share of code written by agents, "hours saved" and a total score.
Never total line counts across changes or compute a cost per line.

### What must never be built

- **No ranking, score or profile of people.** No list, filter, sort, total or
  export by person, whoever asks. None of these decisions needs one. A
  ranking also spoils the numbers it is made from: people hand over the easy
  work and hide the failures. Where such lists were tried, they produced
  [work for the list](https://blog.pragmaticengineer.com/the-pulse-tokenmaxxing-as-a-weird-new-trend/).
- **No league of teams.** Teams have different work. A team is chosen as a
  filter and compared with its own past. The hub never puts two of them side by
  side, and a [very small one](#hidden-repositories) gets no total.
- **No measure of human effort.** Nobody records it, and it can't be guessed
  from the times of comments. In a controlled trial, developers felt a fifth
  faster and [were a fifth slower](https://arxiv.org/abs/2507.09089).
- **No comparison of agents with people.** People keep the hard work, so the
  comparison is wrong before it starts. Changes that Jig had no part in are
  not measured at all.
- **No figure that acts by itself.** Nothing here changes a route, a cap, a
  rule or what may merge. A person does.

## What the hub records today

This was read from the code, field by field, before the first step of the
[build order](#build-order) went in. The [fact matrix](hub-storage/fact-matrix.md)
says "Stored" for several facts that have a place in the database, and code that
would write them, while no host or reader of ours sends them today.

*28 days* means 28 days after the end of the day (UTC) on which the fact is
counted. It can be longer: a measured fact goes only once the totals of its day
are stored, and stays while a later one rests on it. A copy of an item or a pull
request that a newer read replaced is in no total and goes by its age alone.
*Stays* means that nothing in the hub removes it by age.

| Fact | State today | For decisions |
| --- | --- | --- |
| Which runner, model, effort and tier were chosen, at the launch | Stays, where the host stated them | 6, 7 |
| When a run started and ended | Stays, where the host proved it | 1, 3, 4 |
| Tokens by model, for each run | 28 days **from the run**. A change that took five weeks can lose its first and often largest run before it is merged. Daily totals stay 400 days and monthly ones 24 months; neither names a change | 1, 2, 4, 5, 6 |
| Merge time | The event goes after 28 days. The pull request's row still has the time, if the forge stated it together with the merge commit and its parent | all |
| When a pull request was opened | Read from the forge for one purpose, and not kept | 1 |
| Repair runs and their cause | Stay. The launch counts a run that answers a review and failed checks at once as review only, but the hub's offer names every check and review point the run was **given**. Whether it **fixed** them is stored nowhere | 2, 4 |
| Reviews and threads | Kept while the pull request is open. Once it is closed, those older than 28 days can go. That a thread is resolved doesn't say that its finding was fixed. A severity is kept only for some severe findings, on pull requests that Jig manages | 2 |
| Checks | Current state and recent history. Managed pull requests can supply start and end. Stored full reads can also contain earlier snapshots. Check coverage before relying on them | 2, 3 |
| Type, size, area, priority and parent of the item | Current values only. A parent can be an ordinary issue. The epic field alone is empty | 1, 4, 6 |
| Code areas and size | A managed pull request can report lines per file and, with a repository catalogue, per area. Work can show the present values. A read can miss an intermediate version | 1, 2 |
| Questions to a person, holds, approvals | Start and end stay, with who answered. They show these acts, not every minute in which somebody was waited for | 3 |
| Waits for a free place, a check or a red base | Only the start. The record is deleted when the wait ends | 3 |
| What was in force: the packages on a host, and the hub's release | Written only once a rollout has begun, and then only the present ones | 7 |
| The repository's instructions in force | Not kept, but they can be read from the commit that the run started from, while the repository has it | 7 |
| Money | An estimate, only for accounts with a daily cap. It is kept with the run's tokens by model | 5 |
| Whether an account is billed by use | Every host reports "unknown". Only accounts marked as metered are known | 5 |
| Agent’s answer to a review thread | The agent can report fixed, replied, deferred or needs a person. The result stays on the machine. Jig’s replies and resolutions can be present in the hub. Neither proves a fix or a rejection. The thread reader drops the opener’s account kind | 2 |
| A merged change that was reverted or caused a later bug | Nowhere | 7 |
| Charges and applied bundles | The hub would store them. No host sends them | none |
| Tracker history | The hub stores it when a connector sends it. None of ours does | none |
| Estimates of effort | No source | none |

So the choice stays, and the use it must be judged by is lost after about 28
days. That loss is the first thing to end.

### Record these now, before any reader

These can't be had again later. The [build order](#build-order) starts with
them, and each is recorded without anything that shows it.

| Fact | What it costs to record |
| --- | --- |
| **One small row for each run that reports**, when its report arrives | Keep fresh input, output, cache read, cache write and reasoning by reported model. Preserve long cache writes at the granularity reported. Reasoning is included in output and long writes in writes. Keep duration, outcome and gaps in the same decision |
| **What was in force at each start** | The process reports its packages. Keep them with the hub release and the item’s type, size, declared area, priority, parent reference and whether that parent qualified as an epic. Preserve unknown separately from no parent |
| **The end of a wait** for a free place, a check or a red base | One closed record in place of the deletion |
| **What became of each finding** | Bind a stable reference to the thread, or to the finding in a summary, to the version first seen, the kind of opener and, when available, the answering attempt, answer and evidence of a commit. The answers are fixed, answered, deferred, left to a person and, new for agents, rejected. The kind of opener is a person or automatic, and left out when it isn't known. Send no text, name or login. Old hosts omit the field. An old hub refuses it, and the host then sends the result again without it |

These can wait, because the [forge](../GLOSSARY.md) still has them: when a
pull request was opened, the check times of older pull requests, reverts.

Not worth recording: tokens split between an agent and its helpers, the effort
that a provider really applied, and a forecast for each item. No decision above
turns on them.

## The measures

### The kept row

The hub keeps one [row](../GLOSSARY.md#kept-row) for each run, and later builds
from them one for each change when it ends.

**The row of a run** comes first and needs nothing else:

- **What the run was for and which model was chosen** stay in its launch and its
  offer, and are found by the same attempt. A run that never reported has no row:
  its launch shows it, with its tokens not known.
- **It is written in the same decision that stores the run's report**, so both
  are there or neither is. Nothing in it can refuse a report: what can't be read
  is a gap in the row.
- **It is found by the item of work and the number of the attempt.** In it each
  report is an entry, known by its kind (proposal or end) and the name of its
  run. Jig's host gives an attempt one run name in all its reports. Another name
  is another run. A row takes eight entries. If there were more it says so, and
  its use counts as "at least".
- **A run counts once.** As in today's totals, the end's tokens count, and the
  proposal's only where the end states none. The same report again changes
  nothing, nor does a proposal sent anew because the setting for approvals
  changed: it says the same of the run. A report that says something else is no
  revision. The first stays, marked, and its figures count as not known.
- **It adds no name of a pull request.** For a first build usually none exists yet
  when the report arrives. The item of a repair is a pull request, so there its
  key holds the number. The launch and the publication are
  found later by the same item and attempt; they stay.
- **It copies only what would go.** Runner, model, start and end stay anyway.
- **What was in force** is kept beside it at the claim and is bound to the
  process of the host. A process that never named its packages, or did so before
  this was built, is "unknown". So is a size that a tracker keeps where the hub
  doesn't read it.
- **A purge of a repository takes the run rows and the claim facts with it**,
  for every repository that the work rests on, also after a restore. The recovery
  log can keep images of them, as of other rows, until the hub begins a new log.
  That is decided and not built ([#5485](https://github.com/jig-harness/jig/issues/5485)).
  So a purge hides these rows at once, also in answers kept in memory, and upkeep
  then deletes them from the database. Until there is a new log, the log's images
  stay.
- **What else a purge leaves:** the item's own labels and parent, which belong to
  the reading of the tracker, the launches with the tokens kept for a daily cap,
  and the stored full reads of a pull request. An older backup keeps its copy until somebody deletes it, and an
  archive of PostgreSQL until it expires. Restored, it applies the purge before
  it serves. Once the hub has begun a new log, no backup from before it can be
  restored; its copy can still be read until it is deleted. The page for a data protection officer names all of these.
- **The way back.** The rows go into a table that exists, as new kinds of
  record. The release before opens the same store and leaves them alone.
  Reports that come in under it are added later if they are at most 28 days
  old; claims made under it stay unknown, and purges made under it are carried
  out on the rows at the next start.
- **Ended waits and outcomes of findings** are new kinds of record too, with the
  same purge and way back. The release before deletes a wait when it ends and
  keeps no outcome, so what falls into its time stays unknown.

These kinds of record are in Jig and do this, with the removal by age below.

**The row of a change** holds:

- **Identity.** Pull request, starting item, qualifying epic at first start
  and repositories the work rests on. A change that serves several epics
  belongs once under “several”. A second pull request for the same item
  replaces an unmerged first one and carries its use forward, as far as it is
  still kept.
- **What it was.** Kind, expected size and declared area at first start.
  Keep the distinct set of areas actually touched at the last comparison,
  its catalogue revision and any gaps separately.
- **What was in force.** Tier, coding tool, chosen model, effort, versions,
  and the side of a [trial](#did-it-help) once trials exist (step 15).
- **What it took.** Days and durations, runs and their assignments, repair
  rounds, reported models and separate token kinds, billing and time in parts.
  Keep the observed versions in order with base, additions and removals at
  each reading. Repeated reads of a version count once. Mark base changes,
  missing readings and any limit on the history.
- **What came of it.** Merge or other end, returns (from step 14), check failures
  and instability (from step 13), and distinct review findings with their latest
  answers by source kind and first observed version. The kind is a person,
  automatic or not known, and never a name.
- **What is unknown.** Keep a gap for every missing fact.

Neither row holds a title, a text, a path, or a name or account of a person. The
row of a run says when its reports were completed; the row of a change has no
clock time. Both are personal data all the same, because the pull request leads
to its author. [Who may see what](#who-may-see-what) treats it so.

The row of a change is written when it ends, and settled 28 days after the merge. A
late report is added to it while both the run and the change are within their 180
days, and never puts back what has gone. **A
value that is known is never replaced by an unknown one**, even when its raw
facts are gone, for as long as the row may keep it. This answers the open question of
[#3589](https://github.com/jig-harness/jig/issues/3589) on defects that show up
late: the raw facts keep their 28 days, and the settled row keeps the result.
What is learned after day 28 is added as *found later* and leaves the 28-day
figure alone. The group that a defect rate is computed from is thereby fixed,
but for a purge: it takes the change out of both sides of the rate, and the
answer says that it was corrected, with a number only where that tells nothing of
hidden work.

The row of a merged change is in Jig, without these parts:

- Review findings and their latest answers, which have rows of their own that
  live as long. Those of a comment deliberately don't lead to their pull request,
  and a copy below the change would. Step 13 decides how to join them.
- The names of checks, time in parts and other ends than a merge: steps 9 and 13.
- What is *found later*: the row takes a late report without saying that it came
  after day 28. Whoever computes a rate from a fixed group, steps 13 and 14, adds
  that mark.
- A merge whose time the forge doesn't state gets no row.

An attempt counts for the pull request that it led to and, if that one is closed
without a merge, for the next one of the same item. The qualifying epic is the
parent in what was in force at the first start of each item, so a change with
several items keeps each of them, and a reader forms “several”.

**After 180 days the rows go, whole.** The row of a run, the facts of its claim,
its ended waits and its answers to review comments are removed 180 days after
that run ended, and a host's packages when no claim names them any more. Taking
out only the pull request wouldn't do: the hub keeps its launches for good, with
the work, the model, the start and the end, so a row without a name would still
fit one of them. What stays are the daily and monthly totals that the hub keeps
today. They name no change, but a total of a quiet month can be the work of one.
So Results shows an older total only if it can't be traced to a single pull
request, alone or by subtracting another figure.

A fact without a run has its own day: a wait that ended without a launch counts
from its end, a comment that no run answered from the day it was first seen, and
a run whose end was never proved from its start.

The same clock holds in every row, page and answer of Results. The row of a change keeps its runs as
entries and sums them when it is read. An entry goes with its run, with
everything that came from it, the first start, the epic and an answer included.
The change then shows from which day its figures count and says "at least".
The row itself goes 180 days after the change ended, together with its versions
and sizes. No page, epic, trial, export or
restored copy shows or joins what is past its day. A finished trial keeps its
verdict and its counts, without its cases. One whose first cases go before it is
done gives no verdict.

So **an epic that runs longer than 180 days has no total for its whole life.** It
shows a dated window and says that the earlier part is missing. A report or a
revert that comes later finds no row, is counted as "came too late" and changes
no figure.

**This holds for what steps 1 to 4 add, and for Results. It doesn't hold for the
hub as a whole.** The launches, the offers, the publications and, for an account
with a daily cap, the tokens of each run stay as they do today, and still lead
from a run to its pull request. So does the recovery log
([#5531](https://github.com/jig-harness/jig/issues/5531)).

### Definitions

For an ended change the day is when the hub learned it ended, in whole weeks
from Monday or whole calendar months in Coordinated Universal Time (UTC).
The unfinished month ends at the last complete UTC day and gets no comparison
with full months. Reopening, replacement or a purge can correct an earlier
week. Mark it corrected. Typical means the median.

Read open changes separately and date that reading. For one epic since its
first start, show the counts by status. Sum agent time and permitted use for
its distinct started changes, including open and unmerged work, through the
reading. Show unstarted issues separately when membership is known. A missing
report or an unobserved part cannot supply a zero. Give no forecast.

| Measure | Definition | Unit |
| --- | --- | --- |
| Finished | Changes merged in the window | changes |
| Given up | Pull requests closed without a merge, and items whose agent stopped without a pull request and had no new start for 14 days | changes |
| Time on the line | First start of an agent to the merge. Time in which a person was waited for is in it and isn't singled out | typical, hours |
| Where the time went | The time on the line in parts: an agent works, a check runs, no free place, the base is red, not known. Each minute counts once, for the first of these that holds | hours |
| Repair rounds | Runs after opening for answering review comments, repairing a failed check, both together or resolving a merge conflict. Read the offer as well as the launch. A combined assignment counts once. Keep the names of all assigned checks beneath it. A retry of the first version is no repair | typical, rounds |
| Runs by purpose | Writing the first version, answering review comments, repairing a failed check, resolving a merge conflict, answering comments and repairing a failed check, following up after the merge, or unknown. Follow-up stands outside the change total. A reviewer running elsewhere contributes no run or tokens here | runs, agent minutes |
| Size during review | For one change, the lines added and removed against the observed base at opening, at each version seen and at the end. Show the difference in size between observations. Never add the snapshots | lines on one pull request |
| Use of a finished change | The use of all changes that ended in the window, given-up ones included, divided by the finished ones | mean, money |
| Billed by use, estimated | The part of the use on accounts that a provider bills by use, at list prices, and how much of it went into given-up changes | sum, money |
| Findings acted on | Of the comments raised automatically, the share answered as fixed and with a commit, and for how many an answer is known. No reviewer is named or ranked | share |
| Review comments | Count each observed opening finding once: by its thread, or for a finding in a summary by the finding's own identity. Group by first observed version and opener kind, person, automatic or unknown. A version can have several responding runs or none. Count distinct responding runs separately | findings, runs |
| Latest answer | Accepted requires the agent’s fixed answer and a commit. Answered means a reply without a change. Deferred, rejected and for a person require the corresponding explicit answers. Open needs evidence that the finding still awaits an answer. The latest answer is kept and counted by thread, or for a finding in a summary by the finding's own identity. Missing evidence is unknown. An agent’s answer is its own report | findings |
| Unsteady checks | Runs that failed and then passed on the same commit and the same base. This shows that the check gave two answers, not which one was wrong | runs |
| Came back | Merged changes that were reverted, or that a later fix names as its cause, within 28 days | share |
| Waited for people | Hours in which only a person was waited for, and how many changes needed one. [Off until it is turned on](#waiting-for-people) | hours, changes |

Money uses the mean, because a mean times the number of changes gives the sum.
Times and rounds use the median, because one change that hangs for four days
would otherwise speak for the week.

**Use is not the bill.** Use makes two changes comparable, whichever account
they ran on. Of it, *billed by use* is the part on accounts that are billed by
use, **estimated** at list prices. Another part ran *under a subscription*: what
it would have cost, not what was saved. An account of which nobody said how it
is billed is *not stated*, and never counted as under a subscription. The page never calls use "spent" or "paid", and says "estimated, at list
prices" until a provider's bill can be read. A change with a run that didn't
report its tokens shows "at least".

**A price** comes from a dated list that is shipped with Jig. It names its
source, its currency, the day from which it holds, and its
own rates for input, output, and reading and writing the cache. A run is priced
by the list of its day. An owner's own price replaces the list for the days it
names, and past figures then say that they were computed anew, as far back as
the rows go. Two currencies
are never added.

**Came back needs a sign, not a guess.** Only a revert, or a fix whose pull
request names the change that caused the bug, counts. That two changes touched
the same file proves nothing. When Jig fixes a bug, its agent looks for the
change that caused it and names it if it finds it. The page always says for how
many fixes a cause was named. A cause that is named is a report, not a proof,
and 28 days without a sign don't show that a change has no defect.

### Cases that would be counted wrongly

| Case | Rule |
| --- | --- |
| A pull request is closed and opened again | It counts once, at its last end |
| An item gets a second pull request, and that one merges | One finished change. The use of the first is added to it, and it isn't also given up |
| One pull request settles several items | One change. Its kind is "several" if the items differ |
| Jig took over a pull request that a person began | It counts in the use and in what came back. It is left out of times and comparisons |
| A run works for two changes | Its use counts for the one it was started for |
| A person merges a change of Jig's by hand | Finished like any other |
| Two agents, or an agent and a check, at the same time | The minute counts for the agent |
| Neither agent, check, place nor a red base can be shown for a minute | Not known |
| A free place was waited for before the first start | Shown beside the time on the line, not in it |

### Open, given up, unknown

- **Open** changes are never mixed into a typical value. They stand beside it,
  with their age and use so far. Otherwise the slowest ones would be missing
  exactly while they are slow.
- **Given up** changes count in the use and in the share that finished.
- **Unknown** is counted and shown: "use known for 41 of 44". When more than
  one in five changes of a group lack a value, no typical value is shown.
  What is missing isn't missing by chance: it is mostly the runs that broke.

### How many cases are enough

Small numbers are the normal case. The rule depends on how many finished
changes have the value.

| Changes | What is shown |
| --- | --- |
| None | "No finished change" |
| 1 to 5 | The changes themselves, and no typical value |
| 6 to 19 | Every change as a dot, the typical value, and between which values the middle half lies. No comparison |
| 20 or more on **both** sides | A comparison with its margin, or "no difference to be seen" |

Below six cases no 95% interval for a median exists at all. With 20 on each
side, in simulations on the hours of this repository's own pull requests, a
doubling was found about four times in five, and a difference of 1.5 times
between a third and a half of the time.

A comparison gives the typical ratio between one change of each group, with a
90% interval from ranks (Hodges–Lehmann). It covers the changes that finished,
and says for how many that is. It says "less" or "more" only if the whole interval lies on
one side. Otherwise it says what it could have seen: "No difference to be seen.
With 24 and 27 changes, only one of about 1.7 times would show."

For a share, nothing found is not nothing there: "0 of 34 came back" is shown
with "up to about 1 in 11 would still fit".

**"Above usual" needs two weeks.** Usual is the range of the eight weeks before.
By chance alone, one figure leaves it in two weeks of nine, and at least one of
four figures in about two weeks of three. So the page says "above usual" only
when this week and the last both lie outside the range of the eight weeks before
them, on the same side. By chance that happens to one figure in 2 weeks of 45,
and to at least one of four in about one week of six. Real weeks differ and real
figures move together, so the real rate isn't known.

For a month, usual is the range of the full months before it that the rows still
cover, five at most. The page draws that
range and never calls a single month "above usual".

### Matched groups, or the raw changes side by side

The earlier text weights each group to the same
[workload mix](../GLOSSARY.md#workload-mix) and withholds what can't be matched.
That is right in principle and mostly empty in practice. In this repository's own
month, one of the busiest cases to expect, the 417 groups formed by week, kind,
size and area hold one change in the middle, and 10 of them hold 20 or more.

So there is no weighting. A comparison shows both groups' changes as dots, with
the mix of kinds beside them. If the share of any kind differs by more than 20
points, no verdict is given for the whole; it is given for the largest kind
that has 20 changes on both sides, if there is one.

A before-and-after has a worse fault than an unequal mix: everything else
changed too. The same history shows it, on the hours of fixes and features from
opening the pull request to its merge:

| Method | Changes on each side | Says "different" when nothing was singled out | Finds a difference of 1.5 times |
| --- | ---: | ---: | ---: |
| One stretch of merges against the next | 20 | 34% | — |
| The same | 40 | 48% | — |
| Of each two neighbours, chance picks one | 20 | 10% | 54% |
| The same | 40 | 7% | 72% |

(1,454 merged pull requests, 28 November to 27 December 2026, of which 1,067 are
fixes or features. Each row is 400 draws.)

**What this shows, and what not.** It shows how much time alone moves such a
comparison, and that dealing within the same stretch removes most of it. It
isn't a test of the trial below:

- It is one repository in one month, with more than half of the merges in the
  last week. It pairs neighbours; the trial deals each item for itself.
- It measures from the opening to the merge. The trial measures from the first
  start of an agent, or by use, and counts what was given up.
- The difference of 1.5 times is the same for every change. A real setting helps
  some and harms others.

**That evidence is still owed:** a simulation with the trial's own way of dealing
and its own outcome, given-up items included.

A before-and-after is therefore allowed to say "different" and never "helped".
To say "helped", Jig uses what a tool that only watches can't do: it starts the
work itself, so it can deal the settings out.

### Did it help?

A [**trial**](../GLOSSARY.md#trial) gives a new setting to about every second
item of a kind.

- **What can be tried:** another runner, and with it a model or an effort, or
  the host's extra guidance. Never something that protects: a required check, an
  approval, a right. An instruction that a repository offers in two forms can
  follow later.
- **How it is dealt:** by a fixed calculation from the numbers of the trial and
  of the item, which comes out like the toss of a coin. The host does it where
  it chooses the runner today, before it claims. Several hosts come to the same
  answer without asking each other. If the runner of that side has no room, the
  item waits; it doesn't change sides. Otherwise the old setting would get the
  busy hours.
- **Who belongs to it is fixed when an item is dealt,** and recorded then, not
  when it finishes. An item keeps its side through every retry, on every host
  and for a second pull request.
- **Repairs stay on the side of their item.** The hub names the item in the
  offer of a repair, which it doesn't today.
- **What is fixed before it starts:** the one measure that decides, use or
  time on the line; the kind of work; the number of items on each side, 40
  unless a person says otherwise; and the day by which an item must have ended,
  28 days after it was dealt unless a person says otherwise. Jig says how long
  that takes: with 29 items of a kind in a month, about twelve weeks to deal
  them, and then up to four more until the last has ended.
- **An item that never started or hasn't ended by its day** counts as given up.
  **One whose report is missing** is counted once as the best and once as the
  worst. There is a verdict only if both say the same.
- **While it runs,** the page shows how many are done and gives no verdict.
  Looking after each change and stopping at a good moment turns one false
  alarm in twenty into [about one in four](https://www.evanmiller.org/how-not-to-run-an-ab-test.html).
  A person can stop a trial at any time, for instance because it does harm. It
  then says "stopped early" and gives no verdict.
- **A change counts on the side it was dealt to,** whatever happened later, and
  **a given-up one counts as worse than every finished one.** If given-up
  changes were left out, a setting that fails at the hard ones would look
  cheap: when one side of 40 loses its eight hardest changes, "less" comes out
  falsely in 4 of 10 trials. By this rule it stays below 1 in 10. Both figures
  come from invented times, drawn by one formula, not from real work. "Worst" is only a
  place in the order: no time and no amount is made up for it.
- **To be settled by the simulation before step 15 deals any work, and no trial
  starts without it:** how the effect and its interval are computed when several
  given-up items share the last place, and with other ties; and what happens
  when one side has its number before the other.
- **What else moved** stands beside the verdict without one of its own: the
  other measure, given-up changes, and what came back. A cheaper setting that
  sends work back is no gain. What came back is complete 28 days after the last
  change, and until then the page says for how many it is known.
- **What "helped" means:** for these items, by the measure chosen before, with
  the mix of work and the free places of those weeks. With the new setting on
  everything, waiting can change, and the effect with it. A trial that finds no
  difference says "no difference to be seen", not "the same".
- **At the end** a person decides. Nothing changes by itself.

A trial is an entry in the host's dispatch file, the same on each host that
takes part. **Only an owner starts one,** and none can start before the simulation
has shown that the method works. One runs at a time for a kind of work. Without a trial, the hub
offers a before-and-after for each change it can see in what was in force: a new
version of Jig, another model for a tier, changed instructions, or a day that a
person marked.

## How a person sees it

**Results** sits beside *Now* in Health. The phone keeps its existing tabs.
Open the week with a period, grouping, measure and filters in fixed places.
Changing one keeps the others where applicable. Show active restrictions
and keep the exact set behind a number when it opens. Back restores the
selection, scroll position and control.

Group by epic, repository, code area, kind of work, run purpose, model,
coding tool or change. Team opens a single team selector and groups its
current repositories. Keep this selection while regrouping. Recompute the
same visible repositories for its own earlier weeks. Suppress team figures
when the effective group is too small to report or eligibility is unknown.
The selector has no counts. No people or team comparisons are returned.

Filter by the same fields, size and result. Run filters must hold on the
same run. Count only matching runs, their own minutes and permitted use.
Count matching changes distinctly. Comment counts refer to whole matching
changes and can overlap across run groups. Show the distinct total.

The model table counts matching changes by kind. Use the reported model,
“mixed” for several and the explicitly marked chosen model when no report
names one. Show the spread of matching run minutes. Only a trial can say
a choice helped. For touched areas use one row per exact set. Filtering
by any member finds the change. Never divide its time or use among areas.

The pictures show an invented team, drawn with the frame and styles of the app.
All of them, in light and dark, are in
[prototypes/analytics/](prototypes/analytics/README.md). Where a picture and
this text differ, the text holds.

### The week

Lead with the open change that needs attention on a phone. Say when a
repair limit has stopped work. Beside it on a desk show the two latest weeks
against the previous eight. Put the named check, its measured minutes,
the total time in checks and the coverage beside the share. Count each
minute once. Overlap without a unique check goes under unknown. Keep time
waiting for checks separate from runs assigned failed checks.

Below this, group the ended work by run purpose. **Worth a look** lists
up to five unusual changes with reasons in words, using rounds and time
where permitted. Keep the rules for few cases and gaps. Open each figure’s
changes while links remain. A quiet week needs only a short sentence.

![An open change at the repair limit, recent check times and the runs by purpose](prototypes/analytics/pictures/week-desk-light.webp)

> *What a person says:* “Checks took 43% of the time after 41% last week.
> I’ll look at Double booking. The open change grew from 100 to 714 lines,
> so I’ll check whether it still belongs together.”

### The month

Show the month so far or a full month. State coverage and the estimate
at list prices before the amounts. Split billed by use, subscription and
unknown billing. Opening the billed amount for unmerged work selects only
its contributing runs. Opening the unmerged count gives every such change.
The same grouping and filters apply here.

![Estimates by account and the work behind them](prototypes/analytics/pictures/month-desk-light.webp)

> *What a person says:* “About $232 at list prices on accounts billed by
> use in November. I’ll open the $6.30 on work that ended unmerged.”

### The changes

Open the changes behind the figure in Results. Show the issue and pull
request separately beside each change, with the destination and new tab
marked. Read a title live only when permitted. When there is no pull request,
address or right, omit that link. Distinguish closing without a merge from
stopping before a pull request.

Within one change show each assignment, its tool, model and agent time.
Mark the matching runs when opening a subset. Show versions, comment
sources, latest answers and size in order. With the costs right also show
the estimate and token columns per run. A missing column remains unknown.

![One change with its run assignments, time and links](prototypes/analytics/pictures/change-desk-light.webp)

> *What a person says:* “Four of five repairs were given Double booking.
> Together they took 57 minutes.”

### One epic

One epic at a time, from its first start: how many of its parts are merged,
open, ended or not started, and the time and use so far. The use of the ended
and the open parts is in the sum. An epic older than 180 days shows a dated
window and no total for its whole life.

![One epic with its parts, its time and use so far, and what its runs were for](prototypes/analytics/pictures/epic-desk-light.webp)

### Before and after, and trials

Trials keep their own dates and measure. Page filters cannot
change either arm. Show both sides on the same scale with their values in
a list, for as long as those are kept. Give the interval for the agreed measure and the other outcomes
without a second verdict. While a trial runs give progress only. A
before-and-after also shows the mix of kinds.

![A trial that is done, with both sides as dots, and one that runs and shows no result yet](prototypes/analytics/pictures/trial-desk-light.webp)

> *What a person says:* “Linden took less time on these fixes. I’ll look
> at those that came back before deciding.”

### On a phone

On a phone keep all controls and the active selection. Give each table
value its column label. The change occupies the screen with Back in a fixed
place. Give every drawing an equivalent table or list of the same values.

| The week | The changes | The week without the right to costs |
| --- | --- | --- |
| ![The week on a phone](prototypes/analytics/pictures/week-phone-light.webp) | ![The changes on a phone](prototypes/analytics/pictures/changes-phone-light.webp) | ![The week on a phone without costs](prototypes/analytics/pictures/nocosts-phone-light.webp) |

In the app, every chart comes with a table of the same numbers for the keyboard
and a screen reader. Colour never carries a meaning alone.

## Who may see what

Rights are applied before anything is read, joined, counted or sorted.

| Who | Sees |
| --- | --- |
| May read work in a repository (`work.read`) | Its changes, times, rounds, findings, what came back, and the model |
| May also read its costs (a new right, `costs.read`, for each repository) | Tokens, money, the month, and trials that are decided by use |
| May see the whole fleet (`health.read` or `fleet.read` for the whole fleet) | Also the accounts' budget windows and limits, in Health as today. The use of a whole host is shown only when those whole-fleet grants together cover every configured repository without doubt |
| May export (`hub.export`) | The rows of what they may read, as a file |

### Costs

- **Without the right** the page has one sentence, "You don't see costs here",
  and nothing else in their place: no blurred number, no order by use, no
  trial decided by use. *Worth a look* then goes by rounds and time. Tokens
  count as costs, because anyone can multiply them by a public price.
- **It holds everywhere,** in a filter, an order, an export and the second measure
  of a trial decided by time: for the use of merged changes and the tokens of a
  host that Health shows today, and for the `usage` part of the export.
- **Who loses something:** today `health.read` or `fleet.read` opens the use of
  merged changes, where every repository behind a change is covered by one of
  these or by `work.read`. The tokens of a single host need access to the whole
  fleet. Without the new right they lose both, on the page and through the
  API. `work.read` alone is refused today and loses nothing. The release says
  so, and the owner sees beforehand whom it concerns. Seeing the whole fleet
  doesn't include costs.
- **It is asked for every repository that a run rests on,** before anything is
  sorted or added up. That a reader may see the pull request isn't enough.
- **With the right for some repositories,** a figure about use counts those and
  names them. An order by use has the others at its end, by number.
- **What the right doesn't hide.** The model and the running time of a run stay
  visible without it. Together they let a reader guess the use of a run, and so
  which work, and in a small team which person, uses more. That is accepted. The
  settings say so beside the right, in these words, and so does the release
  that brings it.

### Hidden repositories

- Every total is the sum of the lines this person can open. The older totals that
  outlive their rows are the exception, and say so. No total of a team,
  a fleet or an account stands beside it, and nothing says how many changes
  were left out. The count of withheld changes that Health's answer carries
  today goes.
- *Usual* is computed from the changes that the reader may see **now**, for its
  whole stretch. A range from the time before a change of rights would speak of
  what is hidden.
- If a run of a change rests on a repository that the reader may not see, its
  use is "not known" to them, like any other gap.
- A trial is shown only to people who may read every repository in it.
- **Teams** come from the groups of the sign-in provider and give rights to
  repositories. A team is therefore a filter over repositories, never a row in
  a table, and has no list of members here.
- **A very small team gets no total.** The hub doesn't know today how many people
  a team has. An owner may enter a team's size in the settings: a number, no
  names. A team without that number, or with a number below the smallest size
  that step 10a sets, gets no total. This keeps a figure from
  carrying the name of a team that is really a person. It hides nothing from
  somebody who may read the same repositories, and the settings say so.

### People

A kept row names nobody, and still leads to a person: the pull request has an
author, and where one person does all work of a kind, rounds and given-up changes
speak of that person's work. No minimum size of a group cures this. The design
says so openly, and does what can be done:

- Results has no filter, order or total by person. Lists that can be filtered by
  author, such as Work, show no use, time or rounds beside each other.
- Of whoever raised a comment it says only *a person* or *automatic*, and names
  neither.
- The page carries one fixed sentence: these figures are about the work, and not
  for judging people.
- Joining the export with a list of authors stays possible for whoever holds
  both. Therefore the export has a right of its own, and the hub records who
  used it and when.

<a id="waiting-for-people"></a>
**Waiting for people** speaks of people most directly, and it is also where work
often stands still. So it is separate from everything else:

- It is **off** for every hub until its owner turns it on. It is one switch for
  the whole hub: nobody can turn it on for themselves alone.
- While it is off, no measure is computed from questions, holds or approvals.
  The time on the line means the same before and after the switch, and on both
  sides of a trial.
- Off doesn't mean that nothing exists: those records stay, with who answered,
  and show in Work as today.
- When on, that time is added to one total for each repository and week. It is
  never shown or stored for one change. So a purge of one pull request can't
  take its part out, and removes the total of that week instead.
- Turning it on is dated, visible to everyone who can open Results, and starts
  on that day. It never fills in earlier weeks. Turning it off erases the
  totals.

**An organization** with a works council or a data protection officer gets a page
to hand over. It is generated from the code's own list of fields, has a version
with its changes marked, and says:

- each field, its purpose, who sees it, and when it goes;
- how a row can lead to a person, and what is technically possible, not only
  what is meant;
- every copy and its end: raw facts, rows, the recovery log, backups, exports,
  and the stored full reads of a pull request, which hold file paths, have no
  end by age today and aren't reached by a purge of measurements;
- who holds `costs.read`, `hub.export` and `fleet.admin`;
- whether waiting for people is on, since when, and which trials run.

A purge can name a repository or one pull request, so that a person's request to
delete can be carried out. The hub's code can purge a repository today, but no
command or page starts it. Step 5 builds the purge, and the command comes only
together with the new recovery log ([#5485](https://github.com/jig-harness/jig/issues/5485)). What an organization must agree with whom,
on which legal basis and for how long is for its own counsel. As a warning that
groups don't settle it: a German court has seen pressure on each member of a
[group of six to eight](https://www.bundesarbeitsgericht.de/entscheidung/1-abr-16-23/)
that was paid by its joint output.

## The same through an API

The page has no source but these reads, so an agent and a spreadsheet get the
figures that a person sees.

| Read | Answers | On the command line |
| --- | --- | --- |
| `results.summary` | Selected period or epic with one grouping, filters, measures, coverage, distinct totals and permitted history. A team is a single scope. No team rows | `jig hub results week` |
| `results.changes` | Page through the exact contributing changes. Include matching runs, known versions and links, with the same rights, filter and definition revision | `jig hub results changes` |
| `results.compare` | A trial, or one selection against its own past, never two teams: the ratio, its interval, the verdict as a code, the mix of kinds | `jig hub results compare` |

Every answer names the definition and version of each measure, the window, and
from when the hub has facts. The verdict is in the answer, so no agent has to
judge whether 12 cases are enough, and one that tries can see that the hub did
not. The tools for the Model Context Protocol (MCP) come from the same contract
and the same rights.

**One export.** The rows are one more collection, `changes`, of the
[export](hub-two-people.md#the-export)
([#5124](https://github.com/jig-harness/jig/issues/5124)), with its rights,
limits and closing line. `--format csv` writes the same rows for a spreadsheet.
A value that a spreadsheet would run as a formula is written as text.
**It gives days, not times:** the start, the end and the merge of a change are
dates in UTC, and how long something took stands beside them as a duration. An
exact time could be matched with public pages, and the hours of a day show who
works when.

## Where it is computed

In the hub's own database, on SQLite and on PostgreSQL alike. No second store:
it would need its own rights, backup and purge, and would soon disagree.

These ways were compared.

| Way | For | Against |
| --- | --- | --- |
| A. On request, from the raw records | Nothing new to store | Reaches back 28 days, and less for a long change. Slowest, and slower with each review and check |
| B. **On request, from kept rows** | A number opens its rows for as long as they are kept, and any filter and any median works on them. Small | More to write and to purge. At 500 hosts a wide window needs care, as measured below |
| C. Daily totals by kind, size, area and model | Reads are smallest | No median, no filter that wasn't foreseen, no way to the changes. With one change in most groups, it is nearly as large as the rows |

B is chosen.

### What was measured

On made-up rows of changes, 400 days of them, which is more than twice what this
design would keep, with SQLite in Bun on a shared
32-core machine at low priority, on 28 December 2026. The load was about 50 for
50 hosts and 37 for 500. The time is the middle one of seven repeats; "holds" is
the longest single step in all seven, in which the thread served nobody else.

| Hosts | Changes kept | On disk, megabytes | Window | Changes read | Time | Holds |
| ---: | ---: | ---: | --- | ---: | ---: | ---: |
| 50 | 200,000 | 229 | Four weeks | 14,000 | 19 ms | 4 ms |
| 500 | 2,000,000 | 2,307 | One week | 35,000 | 46 ms | 6 ms |
| 500 | 2,000,000 | 2,307 | Four weeks, three repositories | 1,311 | 1 ms | 2 ms |
| 500 | 2,000,000 | 2,307 | Four weeks | 140,000 | 155 ms | **19 ms** |
| 500 | 2,000,000 | 2,307 | A year | 1,825,000 | 2,006 ms | **293 ms** |

Way A took 213 ms for the four weeks at 50 hosts. It wasn't measured at 500.

**The 19 ms are over the limit of 10 ms, and their cause isn't measured.** The
rows were read in parts, and then all values were sorted for a median and grouped
in steps that weren't divided. The longest step is probably one of these, but no
step was timed by itself.

**PostgreSQL is not shown to be fast enough.** With as many rows in memory, the
query took about 7 ms at 50 hosts and 82 to 113 ms at 500. But it returned only
the number of groups, so the database was free to leave out the medians that
nobody read. So the figures may be too low. A measurement that counts returns the
values and keeps the query's plan.

**Not measured then:** the row of a run and what it adds to a report; reports,
claims and renewals at the same time; the way through rights to the finished
answer; and the disk that run rows and claim facts need. Step 1 has since
measured its row and what that adds to a report
([#5591](https://github.com/jig-harness/jig/pull/5591)). The programs
were for one use and aren't in the repository, so steps 8 and 10 bring their
own measurement with the load test.

### The present window first

- **A page first reads only the window that is asked for,** the present week or
  month, in parts with a limit in rows, and only the numbers that the totals
  need. The changes themselves come by page. To settle before step 10: the
  index, and the key by which the next part goes on.
- **The median must be exact and must not hold the thread.** It is computed in
  bounded steps or away from the serving thread. Which one, step 10 decides by
  measuring.
- **The range before comes afterwards.** The page stands with its own window,
  and the usual range is added when it is ready. For a month that is half a year
  of rows, at 500 hosts about one second on SQLite. That second is reckoned from
  the year above, not measured.
- All parts of one answer read the same state of the store.

### It must never slow the serving loop

The hub serves hosts and pages from one thread, and today's daily totals have
held it for seconds. So:

- The row of a run is one read and one write more in the decision that stores
  its report, with no flush of its own. A renewal
  can wait behind it as behind any report. Step 1 measured what it adds to a
  report, not how long a renewal waits. The limit for both isn't set yet.
- The row of a change is written by the upkeep that runs every ten minutes,
  **before** it removes old facts, one change in each step. Today's upkeep lets a
  writer pass between two steps, not within one. Measured on
  SQLite, with 200 reads of one pull request that name 300 files each and 3,000
  other merges: the longest step took 7 ms, half of them under 1 ms. The purge
  of a repository with 3,000 changes of ten runs took up to 31 ms in one step.
- A read gives way after each part. No part may hold the thread for more than
  10 ms on the load test, and the whole answer for four weeks stays under 300 ms,
  the limit for other pages. What was measured doesn't meet the first limit yet.
- Renewals, claims and webhooks go before any such read. To settle before step
  10: how many run at once, and how long an answer is kept. A change of rights
  ends it at once.
- Once the kept rows are there, the 7 and 14 days that Health shows can be read
  from them. The daily totals go only after a list of everything that reads
  them, and proof that both ways give the same. Today they also feed the monthly
  totals and the times in Health, and old facts wait for them.

## Build order

**Facts first, readers after.** Steps 1 to 4 only record. They show nothing to
anybody and change no page: each week without them is lost. Each brings its purge of
a repository and its way back to the release before. No reader comes before step 5, and none shows tokens or
money before the right to them, step 6.

Each step is one pull request. S is under 200 lines of product code, M under
600, L more.

| # | Step | Answers | Size | Needs |
| ---: | --- | --- | --- | --- |
| 1 | **The row of a run** in the decision storing its report, preserving reported model and all separate token fields with gaps | — | M | — |
| 2 | **Facts at a start** including the parent reference and whether it qualified as an epic, with the existing package and item facts | — | M | — |
| 3 | **The end of a wait** | — | S | — |
| 4 | **Review answers** by thread or, for a finding in a summary, by its own identity, with opening version, source kind and responding attempt. Add explicit rejection. Preserve compatibility and count the latest answer once | — | M | — |
| 5 | **Removal after 180 days, and purge** of one repository and of one pull request, in the hub's code: no command, route or page starts it before the hub can begin a new log ([#5485](https://github.com/jig-harness/jig/issues/5485)). It covers rows of runs, facts of starts, closed waits and answers, in the database, in answers kept in memory and after a restore. What the hub keeps elsewhere is named under [The kept row](#the-kept-row); exports already sent can also survive. Tested with a change and an epic still open on the day, and by trying to match what is left with the launches | — | M | 1, 2, 3, 4 |
| 6 | **The right to costs**, on what Health shows today too. The settings and the release say that model and running time together still let a reader without the right guess who uses more | — | M | — |
| 7 | **First reader**. Join offer and launch to the run. Show assignments, coding tool, model, checks, result and permitted links. Gate tokens on the right to costs | Which changes took most? (1, 2) | M | 1, 5, 6 |
| 8 | **The row of a change**, merged ones first. Keep touched area sets, catalogue revision, size at each observed version and the qualifying epic. Use the same removal rules for these additions | — | M | 1, 2, 5 |
| 9 | **Other ends and time in parts**. Handle replacement and reopening. Record when named check times cannot be assigned uniquely | Where did work stand still? (3) | M | 3, 8 |
| 10 | **Results on desk and phone**. First the list, one change and the return path. Open work comes by a read of its own, because an open change has no row yet. Use the same filters and grouping in the page and reads | 1, 2 | M | 6, 9 |
| 10a | **Groups and coverage**. Add the purpose table, model by kind, exact area sets, one epic with the parts that the tracker's reader knows, and the single team selector. Withhold unsafe team totals before reading or sorting | 1, 2, 4, 6 | M | 10 |
| 11 | **Use and money**. Account billing and the dated list, with the five token columns by run purpose and by model, and incomplete reports | Which kind of account? (5) | M | 6, 8 |
| 12 | **The week, full months and unfinished month**. Keep the same table and selection | 1 to 5 | M | 10a, 11 |
| 13 | **Review comments and check stability**. Show the latest answer by opener kind and observed version. Keep unsteady checks separate | Which check merits a look, and are automatic comments worth their rounds? (2) | M | 4, 8, 10a |
| 14 | **Came back**: reverts, and fixes that name their cause | — | M | 8 |
| 15 | **Dealing a trial**: first the written rule of who belongs to it and what counts, with the simulation that is owed; then the entry in the dispatch file, the side at the choice of a runner, the item in the offer of a repair | — | M | 2 |
| 16 | **The verdict**, for trials and for before and after | "Helped?", "Different?" (6, 7) | M | 9, 11, 14, 15 |
| 17 | **Waiting for people**, off until turned on | Where does work wait for us? (3) | S | 12 |
| 18 | **The export** and the spreadsheet, with days instead of times, and with the given-up, reopened and replaced changes | — | M | 5, 6, 8, 9, #5124 |
| 19 | **The page to hand over** to a works council or a data protection officer | — | S | 18 |
| 20 | **Health's 7 and 14 days from the kept rows**, then the daily totals that nothing reads any more | — | M | 9 |

Step 7 is the smallest piece that answers a real question. After step 10 the
order can change with what is missed most.

What every step's tests show, on both databases:

- **Counted once.** The same report twice, two reports of one run, a late
  report, a restart in the middle: the row is the same as from one clean pass.
  Each [case above](#cases-that-would-be-counted-wrongly) has a test.
- **Known stays known, unknown stays unknown.** A row made again after its raw
  facts are gone loses nothing. A run without a report gives "at least", never
  zero.
- **Rights.** For Alice and Bob of the
  [two-person scenarios](hub-two-people.md): no row, total, order, filter
  choice, usual range, refusal or time of an answer tells Bob of a repository
  that he may not read, or tells a reader without `costs.read` of a cost. A
  right that ends between two pages ends the answer.
- **Purge.** After a purge, neither a row nor an answer kept in memory has the
  repository or the pull request, also after a restore.
- **The 180 days.** Step 5 proves them for the four kinds of recording. Each later
  row and reader proves them again for itself: an open pull request, a change
  that closed later, a long epic, a trial, the next page of a list, a restore.
- **The way back.** The release before opens the store and works, and the next
  one goes on from there.
- **Speed.** The load test's store, with reports, claims, renewals and webhooks
  running, on both databases and with the answer's real values returned: no part
  of a read holds the thread for more than 10 ms, four weeks take under 300 ms,
  and a report and a renewal stay within the limits set for them.
- **Nothing refused.** A damaged row or a missing fact never refuses a claim or a
  report, and both stay within a fixed number of statements.
- **The rules for small numbers** at 0, 5, 6, 19 and 20 changes. Trials of two
  equal settings, drawn 2,000 times from a fixed seed with 40 changes on each
  side, say "less" or "more" in at most 12 of 100, and "less" in at most 7 of
  100, also when one side gives up its eight hardest changes. The 90% interval
  itself allows 10 and 5; the rest is room for the luck of the draw.

### What becomes of the earlier plans

| Earlier | Now |
| --- | --- |
| Rights before joins and totals; definitions, units, window and what is missing in every answer; JSON Lines; nothing secret in it; the end when a right ends; a lane of its own behind live work | Stays |
| Time split into work and waits; the use of finished changes with that of given-up ones; equal windows; the same time of observation for defects | Stays, in fewer measures |
| The 28 days of raw facts (decision of 18 December 2026) | Stays. The settled row answers it |
| `POST /feed/analytics/query` and `/export` | The reads above, and a collection of the common export |
| An export bound to one unchangeable set of revisions, cancelled when any row is corrected (it stands until a person decides) | Proposed: a cut-off time in the header, a revision on each row, and a closing line that says how many rows changed meanwhile. Holding one long read open would make the recovery log grow |
| Rates weighted to the workload mix | Goes. The mix is shown, and a trial replaces it |
| Estimates against actuals | Goes. Nobody records an estimate |
| Four aligned daily charts, a diagonal, histograms for each size | Goes. The dots and one sentence replace them |
| Confirmed charges from a provider's bill | Waits for a source that can read one |

## Left out

- **Free charts comparing arbitrary groups.** Grouping one selection can
  explain a total. It cannot say a route helped. Trials keep their own
  assignment and evidence rules.
- **Text written by a model** on the page. It would explain chance.
- **A weekly mail or message.** The page comes first. A notification can point
  to it once somebody misses it.
- **Comparison with other organizations.** Published figures disagree even on
  the direction.
- **[Delivery Units](hub-delivery-units.md)** and the
  [quality](hub-quality-assessment.md) and
  [verification](hub-verification-assessment.md) scores. They are separate
  studies. The kept row gives them facts, and no score is shown here.
- **The [outcome check](outcome-check-study.md)** of a product goal. It asks
  whether a change did its users good; this asks what the change took.

## What was decided

On 29 December 2026 the owner decided:

1. The pages of the third drawing are the ones that get built, after the
   recording.
2. A team is chosen as a filter and compared with its own past, never with
   another team. A very small team gets no total.
3. After 180 days a run no longer leads to its epic, so a long epic has no total
   for its whole life.
4. Prices come from a dated list shipped with Jig, and an owner may overrule
   them.
5. Costs get a right of their own.
6. Jig may deal out a setting by chance to every second item, only when an owner
   starts it, never for a check or an approval, and only after a simulation has
   shown that it works.
7. Time spent waiting for people is off until an owner turns it on.

He also said yes to recording now, with nothing shown to anybody:

- for each run: what it was for, the model, how long it took, how it ended, and
  its tokens, split into input, output, cache read, cache write and reasoning;
- at the start of a piece of work: its kind, size, area, priority and epic, and
  the version of Jig;
- how long it waited for a free place, a check or a red base;
- for each review comment: fixed, answered, deferred, left to a person or
  rejected, and whether a person or an automatic reviewer raised it. No text and
  no name.

When a run reaches its 180-day deadline, Results stops showing its detail or
linking it to a pull request. A repository purge hides the Results data it
covers immediately, including cached answers. Upkeep deletes the covered detail
rows, and a restored hub applies the purge before serving. What the hub keeps
for its own work (launches, offers, publications, spend for the daily caps,
tracker data and full pull-request reads), its recovery log, older backups and
exports that were already sent can still identify the work: see
[The kept row](#the-kept-row). The owner has accepted that scope for the
recording. A new recovery log, begun after a purge, replaces the log and its
independent copy together, with the hub stopped and after a backup was checked.
From then on no older backup can be restored
([the decided direction](hub-storage/log-shortening.md);
[#5485](https://github.com/jig-harness/jig/issues/5485),
[#5531](https://github.com/jig-harness/jig/issues/5531)). That and the command
that starts a purge come before the first customer uses a hub.

Each piece is a pull request of its own, which the
owner sees before it is merged.

**Still for a person to decide:** whether an export may change while it is read
and say how many rows did (step 18), in place of the earlier text's fixed set of
revisions. With it goes whether this design replaces that text as a whole.

**Still to settle in the work:** from which size on a team gets a total
(10a), how the median is computed without holding the thread (10), and the
rule and simulation of a trial (15).

## Review

On 2026-12-28 two readers with fresh context, who had not written the design,
examined a draft: one as the lead of a team, one as a data protection officer.
Settled above: a trial is dealt on the host and not at the claim, each run has a
row, given-up changes count as the worst result, and waiting for people is
separate and off.

On the same day a third reader checked the text twice against the code, last at
`f084536480`, and the measurements against their output.

On 2026-12-29 a fresh reader examined the second drawing and this design against
the code. The third drawing follows from it: what each run was for, epics, code
areas and links to the originals came in, a size is shown inside one change
only, and a reply is no longer taken for a rejection.
