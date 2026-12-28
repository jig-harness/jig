# Analytics, what came of the work: design

**What problem this solves.** Jig starts agents, reviews and repairs what
they make, and helps to merge it. A month later nobody can say what a finished
change took, what it cost, or whether a new rule made the next ones better.
The [hub](../GLOSSARY.md) shows what runs now, and forgets most of the rest
after 28 days. With this built, a person reads one short page a week, opens
the changes behind any number on it, and can try a new setting on every second
piece of work before making it the rule.

This is the design of [plan.md](plan.md) item 66
([#3589](https://github.com/jig-harness/jig/issues/3589)). It decides what is
built of [Seeing where the work went](hub-data.md#seeing-where-the-work-went)
and of the operation
[`OP-EXT-14`](hub-protocol/catalog-effects-and-extensions.md). Where they
differ, this design wins once it is accepted. Nothing of it is built. What
exists already is under [What the hub records today](#what-the-hub-records-today).

In this text a *change* is one pull request that Jig opened or took over, from
the first start of an agent to its merge or close. *Scaffolding* is everything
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

Left for later: *how much may merge without a person reading it?* So few merged
changes come back that one area needs a year before the figure means anything.
The facts for it are kept from the start.

Left out, because no answer would change what anyone does: lines of code,
commits, tokens as an achievement, the share of code written by agents,
"hours saved", and a total score.

### What must never be built

- **No ranking, score or profile of people.** No list, filter, sort, total or
  export by person, whoever asks. None of these decisions needs one. A
  ranking also spoils the numbers it is made from: people hand over the easy
  work and hide the failures. Where such lists were tried, they produced
  [work for the list](https://blog.pragmaticengineer.com/the-pulse-tokenmaxxing-as-a-weird-new-trend/).
- **No league of teams.** Teams have different work. The hub never puts two of
  them side by side.
- **No measure of human effort.** Nobody records it, and it can't be guessed
  from the times of comments. In a controlled trial, developers felt a fifth
  faster and [were a fifth slower](https://arxiv.org/abs/2507.09089).
- **No comparison of agents with people.** People keep the hard work, so the
  comparison is wrong before it starts. Changes that Jig had no part in are
  not measured at all.
- **No figure that acts by itself.** Nothing here changes a route, a cap, a
  rule or what may merge. A person does.

## What the hub records today

This is read from the code, field by field. The [fact matrix](hub-storage/fact-matrix.md)
says "Stored" for several facts that have a place in the database and no code
that fills it.

| Fact | State today | For decisions |
| --- | --- | --- |
| Which runner, model, effort and tier were chosen, at the launch | Kept for good | 6, 7 |
| When a run started and ended | Kept for good | 1, 3, 4 |
| Tokens by model, for each run | Kept 28 days **from the run**. A change that took five weeks loses its first and often largest run before it is merged. The daily totals after that name no change | 1, 2, 4, 5, 6 |
| Merge time | Exact for 28 days. After that the pull request's row still has it | all |
| Repair runs and their cause | Kept for good, as launches. A run that answers a review and failed checks at once counts as review only | 2, 4 |
| Reviews and threads | Older ones can go as soon as the pull request closes. No severity, no outcome | 2 |
| Checks | The state at each read, kept; start and end only for open pull requests that Jig manages | 2, 3 |
| Type, size, area and priority of the item | Only the present labels. An earlier value is overwritten | 4, 6 |
| Questions to a person, holds, approvals | Start and end, kept for good, with who answered | 3 |
| Waits for a free place or a red base | Only the start. The record is deleted when the wait ends | 3 |
| What was in force: versions of Jig on the host and on the hub | Only the present ones | 7 |
| The repository's instructions in force | Yes, through the commit that the run started from | 7 |
| Money | An estimate, only for accounts with a daily cap | 5 |
| Whether an account is billed by use | Every host reports "unknown". Only accounts marked as metered are known | 5 |
| What became of a finding: fixed, rejected, deferred | The host knows and doesn't tell the hub | 2 |
| A merged change that was reverted or caused a later bug | Nowhere | 7 |
| Charges, estimates of effort, tracker history, applied bundles | A place in the database, never filled | none |

So the choice is kept for good, and the use it must be judged by is lost after
28 days. That loss is the first thing to end.

### Record these now, before any view

These can't be had again later. The [build order](#build-order) starts with
them.

| Fact | What it costs to record |
| --- | --- |
| **One small row for each run**, written when its report arrives: tokens by model, minutes, stage, causes, and its pull request | A table, and one more insert beside a write that happens anyway |
| **What was in force at each start**: the versions on the host and the hub, and the item's type, size, area and priority | The hub copies what it knows at the claim. No change on a host |
| **The end of a wait** for a free place or a red base | One closed record in place of the deletion |
| **What became of each finding**, as counts for each automatic reviewer | One optional field in the host's result |

These can wait, because the [forge](../GLOSSARY.md) still has them: when a
pull request was opened, the check times of older pull requests, reverts.

Not worth recording: tokens split between an agent and its helpers, the effort
that a provider really applied, and a forecast for each item. No decision above
turns on them.

## The measures

### The kept row

The hub keeps one [row](../GLOSSARY.md#kept-row) for each run, and builds from
them one for each change when it ends.

- **Identity:** the pull request, the item, the repositories it rests on.
- **What it was:** kind, size and area, as they were at the first start.
- **What was in force:** tier, runner, model, effort, versions, the side of a
  [trial](#did-it-help).
- **What it took:** days and durations, runs, repair rounds by cause, tokens by
  model and stage, the paid part, and where the time went.
- **What came of it:** merged or closed, whether it came back, and for each
  check and each automatic reviewer that the repository has configured: its
  findings and their outcomes, its failures and false alarms. Reviews by
  people are one number without names.
- **What is not known,** by name. A missing value is never a zero.

It holds no title, no text, no path, no clock time, and no name or account of a
person. It is personal data all the same, because the pull request leads to its
author. [Who may see what](#who-may-see-what) treats it so.

A row is written when the change ends, and settled 28 days after the merge. A
late report is added to it for as long as the row names its pull request. **A
value that is known is never replaced by an unknown one**, even when its raw
facts are gone. This answers the open question of
[#3589](https://github.com/jig-harness/jig/issues/3589) on defects that show up
late: the raw facts keep their 28 days, and the settled row keeps the result.
What is learned after day 28 is added as *found later* and leaves the 28-day
figure alone.

**Rows are thinned before they go.** After 180 days a row loses its pull
request, its item and its day; only the month stays. From then on it is closed:
a report or a revert that comes later finds no row, is counted as "came too
late", and changes no figure. The decisions need the changes themselves for
weeks, and a year only for comparing months. After 400 days it goes, like the
daily totals.

### Definitions

Every measure counts changes by the day on which the hub learned that they
**ended**, in whole weeks from Monday or whole months, in Coordinated Universal
Time (UTC). A past week therefore never changes its count. *Typical* means the
median: half took less, half took more.

| Measure | Definition | Unit |
| --- | --- | --- |
| Finished | Changes merged in the window | changes |
| Given up | Pull requests closed without a merge, and items whose agent stopped without a pull request and had no new start for 14 days | changes |
| Time on the line | First start of an agent to the merge, less the time in which only a person was waited for | typical, hours |
| Where the time went | The time on the line in four parts: an agent works, a check runs, no free place, not known. Each minute counts once, for the first of these that holds | hours |
| Repair rounds | Repair runs after the pull request opened, by cause: review, check, both, conflict | typical, rounds |
| Use of a finished change | The use of all changes that ended in the window, given-up ones included, divided by the finished ones | mean, money |
| Paid by use | The part of the use that a provider bills, and how much of it went into given-up changes | sum, money |
| Findings acted on | Of the findings of an automatic reviewer or a check, the share that led to a change. Rejected and deferred ones are shown beside it | share |
| False alarms of a check | Runs that failed and then passed on the same commit and the same base | runs |
| Came back | Merged changes that were reverted, or that a later fix names as its cause, within 28 days | share |
| Waited for people | Hours in which only a person was waited for, and how many changes needed one. [Off until it is turned on](#waiting-for-people) | hours, changes |

Money uses the mean, because a mean times the number of changes gives the sum.
Times and rounds use the median, because one change that hangs for four days
would otherwise speak for the week.

**Use is not the bill.** Use makes two changes comparable, whichever account
they ran on. Of it, *paid by use* is the part on accounts that are billed by
use: money that left. Another part was *covered by a subscription*. An account
of which nobody said how it is billed is *not stated*, and never counted as
covered. The page never calls use "spent", and says "at list prices" until a
provider's bill can be read. A change with a run that didn't report its tokens
shows "at least".

**Came back needs a sign, not a guess.** Only a revert, or a fix whose pull
request names the change that caused the bug, counts. That two changes touched
the same file proves nothing. When Jig fixes a bug, its agent looks for the
change that caused it and names it if it finds it. The page always says for how
many fixes a cause was named.

### Cases that would be counted wrongly

| Case | Rule |
| --- | --- |
| A pull request is closed and opened again | It counts once, at its last end |
| An item gets a second pull request, and that one merges | One finished change. The use of the first is added to it, and it isn't also given up |
| One pull request settles several items | One change. Its kind is "several" if the items differ |
| Jig took over a pull request that a person began | It counts in the use and in what came back. It is left out of times and comparisons |
| A run works for two changes | Its use counts for the one it was started for |
| Somebody merges without Jig | Finished like any other |
| Two agents, or an agent and a check, at the same time | The minute counts for the agent |
| Neither agent, check, place nor person can be shown for a minute | Not known |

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
side, a doubling is found about four times in five, and a difference of a half
about every second time.

A comparison gives the ratio of the two groups with a 90% interval from ranks
(Hodges–Lehmann). It says "less" or "more" only if the whole interval lies on
one side. Otherwise it says what it could have seen: "No difference to be seen.
With 24 and 27 changes, only one of about 1.7 times would show."

For a share, nothing found is not nothing there: "0 of 34 came back" is shown
with "up to about 1 in 11 would still fit".

**"Above usual" needs two weeks.** Usual is the range of the eight weeks before.
By chance alone, one figure leaves it in two weeks of nine, and at least one of
four figures in about two weeks of three. So the page says "above usual" only
when this week and the last both lie outside the range of the eight weeks before
them, on the same side. By chance that happens to one figure in 2 weeks of 45,
and to at least one of four in about one week of six.

For a month, usual is the range of the six months before. The page draws that
range and never calls a single month "above usual".

### Matched groups, or the raw changes side by side

The earlier text weights each group to the same
[workload mix](../GLOSSARY.md#workload-mix) and withholds what can't be matched.
That is right in principle and empty in practice. In this repository's own
history, one of the busiest cases to expect, the groups formed by kind, size
and area hold one change a week in the middle.

So there is no weighting. A comparison shows both groups' changes as dots, with
the mix of kinds beside them. If the share of any kind differs by more than 20
points, no verdict is given for the whole; it is given for the largest kind
that has 20 changes on both sides, if there is one.

A before-and-after has a worse fault than an unequal mix: everything else
changed too. The same history shows it, on the hours of fixes and features:

| Method | Changes on each side | Says "different" when nothing was singled out | Finds a difference of 1.5 times |
| --- | ---: | ---: | ---: |
| The weeks before against the weeks after | 20 | 34% | — |
| The same | 40 | 48% | — |
| Chance decides which change gets the new setting | 20 | 10% | 54% |
| The same | 40 | 7% | 72% |

(1,454 merged pull requests, 28 November to 27 December 2026. Merge time less
opening time, drawn 400 times.)

A before-and-after is therefore allowed to say "different" and never "helped".
To say "helped", Jig uses what no tool that only watches can do: it starts the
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
- **Repairs stay on the side of their item.** The hub names the item in the
  offer of a repair, which it doesn't today.
- **What is fixed before it starts:** the one measure that decides, use or
  time on the line; the kind of work; and the number of changes on each side,
  40 unless a person says otherwise. Jig says how long that takes: with 29
  changes of a kind in a month, about twelve weeks.
- **While it runs,** the page shows how many are done and gives no verdict.
  Looking after each change and stopping at a good moment turns one false
  alarm in twenty into [about one in four](https://www.evanmiller.org/how-not-to-run-an-ab-test.html).
  A person can stop a trial at any time, for instance because it does harm. It
  then says "stopped early" and gives no verdict.
- **A change counts on the side it was dealt to,** whatever happened later, and
  **a given-up one counts as worse than every finished one.** If given-up
  changes were left out, a setting that fails at the hard ones would look
  cheap: when one side of 40 loses its eight hardest changes, "less" comes out
  falsely in 4 of 10 trials. By this rule it stays below 1 in 10.
- **What else moved** stands beside the verdict without one of its own: the
  other measure, given-up changes, and what came back. A cheaper setting that
  sends work back is no gain. What came back is complete 28 days after the last
  change, and until then the page says for how many it is known.
- **At the end** a person decides. Nothing changes by itself.

A trial is an entry in the host's dispatch file, the same on each host that
takes part. One runs at a time for a kind of work. Without a trial, the hub
offers a before-and-after for each change it can see in what was in force: a new
version of Jig, another model for a tier, changed instructions, or a day that a
person marked.

## How a person sees it

**Results** is a second page inside Health, which then has the parts *Now* and
*Results*. Now says whether the line runs; Results says what came of it. The
phone's bar already holds five tabs, so there is no sixth. The views of
Results are the week, the month, the changes and the trials.

The pictures show an invented team, drawn with the frame and styles of the app.
All of them, in light and dark, are in
[prototypes/analytics/](prototypes/analytics/README.md).

### The week

The page a person opens on Monday. It leads with **Worth a look**: up to five
changes that took far more than others of their kind, each with the reason in
words. Outliers can be acted on when averages can't. Beside it stand at most four
sentences, made by fixed rules from the figures and never written by a model.
Each number opens the changes it counts. **Still open** lists the changes that
took most so far, for the decision to step in or stop. If a week was as usual,
the page says so in one line.

![The week on a desk: five changes worth a look, four sentences beside their usual range, where the time went, and what is still open](prototypes/analytics/pictures/week-desk-light.webp)

> *What a person says:* "Forty-one finished, about as always. Checks take more
> of the time for the second week. Two of the expensive ones failed again and
> again at the same check, so I repair that check first. And #413 is open for
> four days and has taken more than almost any finished one: I'll split it."

### The month

For the person who pays, and for the one who decides what to hand over: what was
paid by use and what a subscription covered; and by repository and by kind of
work, how much finished, how much was given up, and how many rounds it took.

![The month on a desk: four sentences about money, then finished and given-up changes, rounds, paid and covered use by repository and by kind of work](prototypes/analytics/pictures/month-desk-light.webp)

> *What a person says:* "We paid 212 dollars, 31 of them for work that led
> nowhere. That is fine, and the subscription stays. But one feature in ten is
> given up and the others take three rounds. We'll write those issues better."

### The changes

The list behind every number, one line for each change: what it was, model,
time, rounds, use, what came of it. Above the list each change is a dot. A
filter narrows by repository, kind, size, model and result. A line opens the
change's own page in Work, which gets a section *What it took*: each run with
its use, and where the time went.

![The changes on a desk: every change as a dot by kind, the list below, and beside it what one change took](prototypes/analytics/pictures/changes-desk-light.webp)

> *What a person says:* "Seven of its nine rounds were for the check called
> storage, and they took as much as writing the change."

### Before and after, and trials

Both sides as dots, one sentence, and what else moved. A before-and-after also
shows the mix of kinds.

![A trial that is done, with both sides as dots, and one that runs and shows no result yet](prototypes/analytics/pictures/trial-desk-light.webp)

> *What a person says:* "Less, and nothing else got worse as far as one can
> see. I'll make it the rule once the last ones are settled." Or: "It can't
> tell yet, 23 of 40. I'll leave it alone."

### On a phone

Every view is complete on a phone; the dots become a list with bars.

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
| May see the whole fleet | Also accounts, fees and caps, in Health as today |
| May export (`hub.export`, planned) | The rows of what they may read, as a file |

### Costs

- **Without the right** the page has one sentence, "You don't see costs here",
  and nothing else in their place: no blurred number, no order by use, no
  trial decided by use. *Worth a look* then goes by rounds and time. Tokens
  count as costs, because anyone can multiply them by a public price.
- **It holds everywhere.** The use that Health shows for merged changes today,
  and the `usage` part of the planned export, come under the same right.
  Otherwise the right would only hide what the next page shows.
- **With the right for some repositories,** a figure about use counts those and
  names them. An order by use has the others at its end, by number.
- Model, time and rounds still allow a rough guess. That is accepted, and the
  settings say so.

### Hidden repositories

- Every total is the sum of the lines this person can open. No total of a team,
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

### People

A kept row names nobody, and still leads to a person: the pull request has an
author, and where one person does all work of a kind, rounds and given-up changes
speak of that person's work. No minimum size of a group cures this. The design
says so openly, and does what can be done:

- Results has no filter, order or total by person. Lists that can be filtered by
  author, such as Work, show no use, time or rounds beside each other.
- It names automatic reviewers only.
- The page carries one fixed sentence: these figures are about the work, and not
  for judging people.
- Joining the export with a list of authors stays possible for whoever holds
  both. Therefore the export has a right of its own, and the hub records who
  used it and when.

<a id="waiting-for-people"></a>
**Waiting for people** speaks of people most directly, and it is also where work
often stands still. So it is separate from everything else:

- It is **off** for every hub until its owner turns it on. Until then the hub
  takes this time out of the time on the line and keeps nothing of it.
- When on, it is one total for each repository and week. It is never shown or
  stored for one change.
- Turning it on is dated, visible to everyone who can open Results, and starts
  on that day. It never fills in earlier weeks. Turning it off erases the
  totals.

**An organization** with a works council or a data protection officer gets a page
to hand over. It is generated from the code's own list of fields, has a version
with its changes marked, and says:

- each field, its purpose, who sees it, and when it goes;
- how a row can lead to a person, and what is technically possible, not only
  what is meant;
- every copy and its end: raw facts, rows, the recovery log, backups, exports;
- who holds `costs.read`, `hub.export` and `fleet.admin`;
- whether waiting for people is on, since when, and which trials run.

A purge can name a repository, as today, or one pull request, so that a person's
request to delete can be carried out. What an organization must agree with whom,
on which legal basis and for how long is for its own counsel. As a warning that
groups don't settle it: a German court has seen pressure on each member of a
[group of six to eight](https://www.bundesarbeitsgericht.de/entscheidung/1-abr-16-23/)
that was paid by its joint output.

## The same through an API

The page has no source but these reads, so an agent and a spreadsheet get the
figures that a person sees.

| Read | Answers | On the command line |
| --- | --- | --- |
| `results.summary` | One week or month: each measure with its count, what is unknown, the range before, and the changes worth a look | `jig hub results week` |
| `results.changes` | The rows, filtered, by page | `jig hub results changes` |
| `results.compare` | A trial, or two groups: the ratio, its interval, the verdict as a code, the mix of kinds | `jig hub results compare` |

Every answer names the definition and version of each measure, the window, and
from when the hub has facts. The verdict is in the answer, so no agent has to
judge whether 12 cases are enough, and one that tries can see that the hub did
not. The tools for the Model Context Protocol (MCP) come from the same contract
and the same rights.

**One export.** The rows are one more collection, `changes`, of the
[export](hub-two-people.md#the-export) that is planned already
([#5124](https://github.com/jig-harness/jig/issues/5124)), with its rights,
limits and closing line. `--format csv` writes the same rows for a spreadsheet.
A value that a spreadsheet would run as a formula is written as text.

## Where it is computed

In the hub's own database, on SQLite and on PostgreSQL alike. No second store:
it would need its own rights, backup and purge, and would soon disagree.

These ways were compared.

| Way | For | Against |
| --- | --- | --- |
| A. On request, from the raw records | Nothing new to store | Reaches back 28 days, and less for a long change. Slowest, and slower with each review and check |
| B. **On request, from kept rows** | Every number opens its rows. Any filter and any median works. Small | Two tables more |
| C. Daily totals by kind, size, area and model | Reads are smallest | No median, no filter that wasn't foreseen, no way to the changes. With one change in most groups, it is nearly as large as the rows |

B is chosen. Measured on made-up changes, 400 days of them, with SQLite in Bun
on a shared 32-core machine at low priority, on 28 December 2026. "Holds" is the
longest time that one step kept the thread from serving others.

| Hosts | Changes a day | Kept rows | On disk, megabytes | A, four weeks | B, four weeks | B holds |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 12 | 4,800 | 6 | 6 ms | under 1 ms | 1 ms |
| 50 | 500 | 200,000 | 229 | 213 ms | 19 ms | 4 ms |
| 500 | 5,000 | 2,000,000 | 2,307 | not measured | 155 ms | 19 ms |

PostgreSQL 18, with the same number of rows in memory, needed about 7 ms for the
four weeks at 50 hosts and 82 to 113 ms at 500. There the database counts, and
the hub's own thread stays free.

At 500 hosts on SQLite the measurement also showed limits. Sorting 140,000
values for a median held the thread for 19 ms, so that step must be done in
parts too. And a whole year took two seconds. The usual range of a month needs
half a year, about one second, so the page shows the month first and adds the
range when it is ready. Nothing on a page reads more than that. Whoever wants
the year takes the export, which is read in pages.

**It must never slow the serving loop.** The hub serves hosts and pages from one
thread, and today's daily totals have held it for seconds. So:

- The row of a run is one more insert in the write that takes in its report. It
  carries its pull request, with an index. Today, finding the runs of a pull
  request reads every launch there ever was.
- The row of a change is written by the upkeep that runs every ten minutes,
  **before** that upkeep removes old facts, one change in each step.
- Such a step starts only when nobody waits for the writer. Today's upkeep only
  gives way between its steps, and its writes can't be passed. That is part of
  the work, not a given.
- A read takes its rows in parts and gives way after each. No part may hold the
  thread for more than 10 ms on the load test, and the whole answer for four
  weeks stays under 300 ms, the limit for other pages.
- An answer is kept for a minute for readers with the same rights. A change of
  rights ends it at once.
- One such read runs at a time for a viewer and two for the hub. Renewals,
  claims and webhooks go first.
- Once the kept rows are there, the 7 and 14 days that Health shows are read
  from them, and the daily totals that nothing else reads are removed. This
  takes away work that is done every night.

## Build order

Each step is one pull request that is useful alone. S is under 200 lines of
product code, M under 600, L more.

| # | Step | Answers | Size | Needs |
| ---: | --- | --- | --- | --- |
| 1 | **The use of each run, kept**, with its pull request, and `jig hub results changes`: runs, rounds by cause, tokens and result of each change. Tokens only for who sees the whole fleet | Which changes took most, and in what? (1, 2) | M | — |
| 2 | **What was in force at a start**, copied at the claim | — | S | — |
| 3 | **The end of a wait** for a place or a red base | — | S | — |
| 4 | **What became of each finding**, as counts in the host's result, kept with the run | — | M | — |
| 5 | **The right to costs**, on what Health shows today too, and how each account is billed | — | M | decision 3 |
| 6 | **The row of a change**: its time in parts, its end, the cases above | Where does work stand still? (3) | M | 1 to 4 |
| 7 | **The list as a page** on desk and phone, *Worth a look*, *Still open*, *What it took* | 1, 2 on a phone | M | 6 |
| 8 | **Use and money**: a dated price list, paid apart from covered | What did it take, and what is on the bill? (5) | M | 5, decision 2 |
| 9 | **The week and the month** | 1 to 5 | M | 7, 8 |
| 10 | **Findings acted on**, and the false alarms of a check | Which review or check is worth its time? (2) | M | 6 |
| 11 | **Came back**: reverts, and fixes that name their cause | — | M | 6 |
| 12 | **Dealing a trial**: the entry in the dispatch file, the side at the choice of a runner, the item in the offer of a repair | — | M | 2, decision 4 |
| 13 | **The verdict**, for trials and for before and after | "Helped?", "Different?" (6, 7) | M | 7, 11, 12 |
| 14 | **Waiting for people**, off until turned on | Where does work wait for us? (3) | S | 9, decision 5 |
| 15 | **The export** and the spreadsheet, the purge of one pull request, the page to hand over | — | M | 5, 6, #5124 |
| 16 | **Health's 7 and 14 days from the kept rows**, and the unused daily totals removed | — | M | 6 |

Step 1 is the smallest piece that answers a real question, and it ends the loss.
Steps 2 to 4 add no view, but each week without them is lost. After step 7 the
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
  repository or the pull request.
- **Speed.** The load test's store, with claims, renewals and webhooks running:
  no part of a read holds the thread for more than 10 ms, and no renewal waits
  behind a kept row.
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
| An export bound to one unchangeable set of revisions, cancelled when any row is corrected | A cut-off time in the header, a revision on each row, and a closing line that says how many rows changed meanwhile. Holding one long read open would make the recovery log grow |
| Rates weighted to the workload mix | Goes. The mix is shown, and a trial replaces it |
| Estimates against actuals | Goes. Nobody records an estimate |
| Four aligned daily charts, a diagonal, histograms for each size | Goes. The dots and one sentence replace them |
| Confirmed charges from a provider's bill | Waits for a source that can read one |

## Left out

- **A workbench** with free charts and any two groups. It finds differences that
  aren't there. An agent with the same reads covers the odd question.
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

## Open decisions

A person decides these before the steps that name them.

1. Whether this plan replaces the earlier text, with the order above.
2. Where a price comes from: a dated list shipped with Jig that an owner can
   overrule, or only prices that the owner enters.
3. Whether costs get a right of their own, which also covers what Health shows
   today, or stay with `work.read`.
4. Whether Jig may deal out settings by chance for a trial.
5. Whether waiting for people is off until an owner turns it on.

## Review

On 2026-12-28 two readers with fresh context, who had not written the design,
examined a draft before any step was built: one as the lead of a team, one as a
data protection officer. The lead read the claims against the code at
`d9f6d25b76`. What they found is settled in the text above: a trial is dealt on
the host and not at the claim, a row for each run ends the loss that a late
summary would have kept, given-up changes count as the worst result, and
waiting for people is separate and off.
