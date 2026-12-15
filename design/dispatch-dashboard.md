# The dispatch dashboard, one place to watch and steer the line: design

**What problem this solves.** Jig's execution line runs work through its
[stations](../GLOSSARY.md) (pick-up, drive, follow-up), often across
machines: a headless Linux host running the [dispatcher](../GLOSSARY.md)
and Orca's server, work started from a laptop, a look from a phone. Where a
piece of work stands is spread out. Today's dispatch dashboard shows one
host's dispatcher and no pull request that host does not hold; `jig ask` answers
one [address](../GLOSSARY.md) at a time; checks, threads and whether a pull
request can merge are on the forge. Nothing shows an item, its pull request
and its follow-up as one thing, nothing shows progress before a pull
request exists, and answering a parked question means a terminal. With this
built, one page, the [dispatch dashboard](../GLOSSARY.md), opens on what
is safe to merge or else on what waits for the person, shows what runs and what is queued,
opens each one end to end
with its thread, and carries a chat with the [operator](../GLOSSARY.md)
that explains why work is stuck and drafts what to do, for the person to
confirm. A host serves the page read-only on its loopback address, a laptop
serves it to any browser, and Orca, where a person uses it, opens it in its
own browser. A dashboard that names the person's [hub](../GLOSSARY.md),
the optional shared control plane ([control-plane.md](control-plane.md),
item 49), shows every host the hub serves. The page talks to its own
server through one protocol, and a dashboard reads the hub through a
second, the source feed.

**Phone access is a first-class requirement.** A person away from a
computer must be able to open the dashboard in a phone browser, see what
waits for them, read enough to decide their next act and answer a parked
decision. The phone has a deliberate subset, with visible touch controls and a supported
way in that stays available after a terminal closes. It requires neither
Orca nor a keyboard. [Phone scope and access](#phone-scope-and-access)
defines that subset and its acceptance checks; a desktop layout that
merely fits a narrow screen does not satisfy it.

This is the design of [plan.md](plan.md) item 42. The local dashboard's
initial views, card filters and Send, which posts a parked decision's answer
from the browser, are implemented. The cross-machine source feed, the hub and
the browser writes beyond Send described below remain deferred. It serves the setup the
dispatcher is built for: a host that dispatches while people start and steer
work from their own machines. Its first stage is of use wherever the dispatcher
runs; the later stages matter where work runs on more than one machine, and
whether they are built is decided once the first is in use
([Build order](#build-order)). It grows from today's
dispatch dashboard and the line it serves
([dark-factory-dispatch.md § Control](dark-factory-dispatch.md#control-observe-record-report-steer),
item 33), from [the address commands](../plugin/protocol/addresses.md) and
the [operator skill](../plugin/skills/operator/SKILL.md),
and from the Jig plugin for Orca
([orca-integration.md](orca-integration.md#the-jig-plugin-for-orca),
item 34). Most of its status per pull request is the
[dispatch board](dispatch-board.md), item 36, partly built, which
the dashboard builds first. Each of those designs says in its own text what this
one changes, and so do
[ADR-0013](../docs/adr/ADR-0013-records-not-a-daemon.md), for a resident
reader on loopback, and
[ADR-0014](../docs/adr/ADR-0014-addresses-are-derived-and-requests-are-records.md),
for the conversation record.

## How it works

### The rules it keeps

- **Jig stays whole without Orca.** Every view works in any browser, the
  machines reach each other through the hub where a person runs one, and
  nothing the dashboard needs runs in Orca. Orca adds conveniences, each with a Herdr or plain-text equivalent:
  opening the dashboard inside Orca, jumping to a workspace or a terminal, the
  panel and the status bar.
- **No host gains a route that accepts a request.** A host's dashboard listens on
  127.0.0.1 (loopback, which nothing outside the machine reaches) and
  answers reads only. Another machine reaches it only through Orca's
  paired host or a private-network front, each of which authenticates the
  person first. A host's work reaches other machines through the hub,
  which the host calls and which never calls the host.
- **Every write is the person's**, made with their own credential on the
  forge or the tracker, through `jig send`, the page's Send or, for a merge,
  the pinned merge command. No dashboard server writes for a person: the
  page's Send posts a parked decision's answer from the person's browser to
  the forge with a token kept in that browser alone, and a laptop's further
  server writes come from stage 3
  ([When the dashboard writes](#when-the-dashboard-writes)). The page's own
  acts, which the person's browser sends straight to the forge or tracker, do
  not wait for it ([ADR-0023](../docs/adr/ADR-0023-browser-actions-use-a-local-unlock.md)).
- **The dashboard stores no copy of the line.** Each read derives its views from
  the records the line keeps ([plugin/RECORDS.md](../plugin/RECORDS.md)).
  What it holds in memory, each source's last snapshot and a minute of
  forge answers, is gone when it stops. The one thing it stores is the
  person's conversation with the operator.

```mermaid
flowchart LR
  LB[any browser on the laptop,<br/>Orca's included] --> LH[jig dashboard on the laptop:<br/>loopback]
  OB[Orca's browser in a<br/>host workspace, optional] -.->|loopback, through the paired host| HH[jig dashboard on the host:<br/>loopback, read-only]
  PH[a phone's browser] -->|private-network front:<br/>HTTPS, reads; its own acts go straight to the forge| HH
  HH -.->|the host calls it:<br/>reports| HB[the hub, optional:<br/>every enrolled host]
  LH -.->|source feed over HTTPS| HB
  PH -.->|or the hub's front:<br/>every host, read-only| HD[jig dashboard on the hub's machine]
  HD -.->|source feed| HB
  HH --> HR[(host records:<br/>line, log, drives)]
  LH --> LR[(laptop records,<br/>conversations)]
  HH -->|reads| F[(forge and tracker)]
  HB -->|reads once<br/>for every host| F
  LH -->|reads; from stage 3 writes<br/>as the person| F
  PH -.->|Send: a parked decision's answer,<br/>with the person's own token| F
```

### A piece of work, and its views

The dashboard's unit is a [piece of work](../GLOSSARY.md): a tracker item, the
pull request it opens and that pull request's follow-up, joined by their
aliases (the item key, the branch, the pull request). A pull request with
no item is one, and so is an item with no pull request yet.

| View | It answers | Built from |
| --- | --- | --- |
| **Merge**, where the dashboard opens while merge now holds a pull request | What can I merge now: merge now, approve first, update next, in order | item 36's [merge-ready predicate](dispatch-board.md#ready-exactly) |
| **Needs you**, where it opens otherwise | What waits on me: parks with their framed decisions, approve-first pull requests, a follow-up's question, stalled pickups, double claims, a host that stopped answering, each opening with its act | the line's needs, the Ready to merge lanes, each source's state |
| **Running** | What is being worked on, and where: Driven and Picking up, under the host's load, every gauge against its own line | item 36's board read and placement, with pickup progress |
| **Queue** | What starts next, and why not yet: Coming, the served people's ranked queue and each held item's reason | item 36's placement and item 44's ranking |
| **Work**, an opened card | In stage 1, one pull request or one item: its rounds with their times, checks, the CI hold, answered parks and the follow-up. From stage 2, one piece of work end to end: its stations, each round with its unresolved threads, and one thread | stage 1: the line and the [drive ledger](../GLOSSARY.md); from stage 2, `jig ask` and the fold by aliases |
| **History** | What ended and why, filterable, by piece of work too | the outcome log |
| **Hosts** | Each source's last tick and how overdue, accounts and walls, failed reads, protocol version | each host's line and `hello` |

Merge, Needs you, Running, Queue and History are the views in the
[dispatcher](../plugin/README.md#the-dispatcher), each a tab with its count and each one
column of full-width cards, with the merge flash above every other view
while merge now holds a pull request, and the keys and the ⌘K palette
[dispatch-board.md § Five views](dispatch-board.md#five-views-one-column-of-cards)
lists. The dashboard's design round starts from them. Each question gets a page
of its own; the counts on every tab and the flash provide the morning
glance across views. A card shows the act, the ask and the recommended option with
its cost, never a full framed decision in place, with the other options,
the steps and the evidence folded.

**A card and how it opens.** Every card on every view, and every row of
History and of the tick strip, is a [card with gutter](../GLOSSARY.md):
its first column is a gutter of one width holding a bare chevron, so the
chevron sits at the same place on every card of a view whatever text
follows it. The chevron is a real button with its open state, which Enter
and `o` reach on the focused card; the tick strip's rows, which the
keyboard's card order leaves out, open by their chevron or a tap. A click
or tap anywhere else on the card opens and closes it too, unless it lands on a link, a button or a field, or
inside what the card opened; a press that moved on its way (a scroll or a
drag) or that ends a text selection does not count as one. A double-click
that selects a word leaves the card open or closed as it was: its second
click undoes what its first one did, so a single tap still toggles at once,
with no wait for a second. An open card draws a line down its gutter beside
what it opened. The load's holds and
reservations, the accounts list and the list of repositories on Running, and
the folds of the Help view, are headings on the same gutter, opened by their
chevron or a tap on the heading. The accounts list starts open. On Needs you,
each act heading uses the same disclosure. It shows the act icon, matching
count and oldest wait. It opens on the first ten cards, with a control to show
the rest. Investigate starts folded when Decide or Authorize cards are
present. The cards a person's answer hid fold into one muted line above the
list (`6 cards hidden by answers · show`), a full touch target at every width,
that opens to one note per hidden card and closes again; with none hidden,
nothing shows.

**Filters.** On desktop, the text filter comes first. A **dashboard filter
facet** is one independent card property, such as repository or act, that a
person can select to narrow a view; it is unrelated to a [label
facet](../GLOSSARY.md). Filters below it show each value with its icon,
name and matching count. Selected values within a dashboard filter facet match
any of those values, and the dashboard filter facets combine with one another.
A dashboard filter facet with more than six values uses a select. An active filter shows
“Showing N of M” and a Clear control. Sharing the address preserves the view
and its filters. Needs you shows the oldest wait alongside its act and
repository filters, with additional facets for who is waiting, stage and
age when they have multiple values. Merge and Running offer a repository
facet when the view contains multiple repositories.

**Running's load.** Running opens with the host's load as the tick read it
(the line's `load`). The headline gives the [load factor](../GLOSSARY.md)
and names the gauge that binds ("Load 150%, processors binds"), and one
fixed sentence under it says what the figure is: "The fullest gauge
against its own line, not a sum." Below it each gauge has a row of its
own, always open on every viewport, so every gauge's fill shows without
opening anything: the gauge's icon and name, a bar, its percent, and what
it read with its line ("load 21.6 on 16 cores · line: 0.9 per core"). The
bar runs from 0 to 150%, and the gauge's line is a vertical tick two
thirds along it, at 100%. A gauge at or past its line draws the part of
its fill past the tick in the alarm colour with a hatch, and an "over its
line" tag with its warning icon, so the state does not rest on colour
alone. The gauge that binds has a bold name and a "binds" tag. A gauge the
host did not read has an empty dashed bar, "not read" in place of its
percent, and the reason it read nothing where the reading goes. Each bar
names itself to a screen reader ("Processors at 150% of its line, over
it"). On a wide row the name, bar, percent and reading sit on one line, in
columns the gauge rows share; on a phone the name and percent lead, the
bar runs the row's width, and what it read moves under the bar. Under
[forced colours](../GLOSSARY.md) (the operating system's high-contrast
mode) the bar's edge, the tick and the dashed edge are borders in the
system's text colour and the fill is drawn in it. The launches the factor
held or would have held and each kind's memory reservation sit under the
gauges in one fold titled with its count: "Would have held 2 launches ·
reservations" while the dispatcher only reports, "Held 2 launches ·
reservations" once it enforces the load, and "no launch" when none was;
the fold is left out when nothing was held and no reservation is known. A
percent under 100% never rounds up to it, so "100%" always means a gauge
at or past its line (a fill just past it, such as 100.4%, still reads "100%"). A
stacked bar is not used (it reads as a sum), nor a dial per gauge (a row of
dials does not fit a phone), and the gauges are not folded away. The gauge row is
Running's own, not a shared part of the card system.

**What is coming.** Queue lists every target in the dispatcher's order, by
what will happen to it. "Starts next" always leads and has no fold; held,
reported and "Will not start" follow, each a folding heading with its count.
"Will not start" starts folded when it holds more than five cards as the view
opens, and a later refresh leaves it as it is. Its heading says why in counts, the commonest reasons first ("68 assigned by
someone who cannot write, 2 who assigned it cannot be read again"), counting
only the cards a filter leaves. Each card's meta line shows its repository and
its source. Beside the text filter, Queue offers repository, source, kind
(pull request or item) and group, each with its counts, in an order that does
not move when the cards are regrouped. A **Group by** switch lays the same
cards out by what happens (the default), repository, source or not at all; a
card outside the default says what will happen to it. Every grouping keeps the
dispatcher's order within it, so going back to what happens restores that
order exactly. A grouping other than the default travels in the address as
`group-by`.

**One identity for a pull request and an issue.** Wherever a card names a
pull request or an issue it draws its [work identity](../GLOSSARY.md): an
icon, the number or key as its link, and a Copy of the number or key. The
icon opens a popover, by a tap, a click, focus or a resting mouse: the
kind with its product ("Linear issue", "GitHub pull request, open"), the
quoted title or that the read holds none, where the dispatcher holds a pull
request, the repository, the standing and number or key, the linked work,
and one link out ("Open in Linear", "Open on GitHub"). A pull request's
icon shows only its standing on the forge (open, draft, merged, closed, or
dashed while not read); where the dispatcher holds it stays with the card's
status mark and stage chip. An issue's icon is the same for GitHub Issues,
Linear and Jira, since the page reads no live state of an issue. The
identity is a card's one link to its pull request or issue; a link that
goes elsewhere stays on the card and says where.

**Linked work.** From the line's `links` field, a card shows its
[linked work](../GLOSSARY.md) inline after its identity, behind a link
icon, as smaller identities with their Copy in their popover: up to two,
then "+N more". The popover and the opened card list all of it, or say
which case holds: "none found" when the tick found none (for an issue,
"none found among this repository's open pull requests"), and "not known
for this read" when the line has no `links` for the row. The face says
nothing in either case.

**Naming a repository's tracker.** The page names a repository's tracker
by the product its configuration's adapter (`tracker.adapter` on the line)
names: GitHub Issues, Linear or Jira, an unknown adapter by its own word.
Where the line does not say, it speaks of the repository's issues; no
string the page shows says "tracker".

**Decision cards in Needs you.** The closed card shows each decision's
position, class, question, recommended option and any different pick. Tap a
question to open the card and read the remaining options, steps and evidence.
Option buttons pick an answer directly. On a touch device the card offers
picking and copying. Notes and answers in your own words are available on
the expanded desktop card.

The copy controls gather the active answers into one comment. Guarded picks
first show a check panel with the option's effects and costs and the reason
for confirmation. Changing an answer, updating its framing or moving focus
away clears confirmation. The “Paste in a pull request comment” link and the `p` key open the
same place to paste the comment; the card’s pull-request identity link
opens the pull request itself. The For everyone filter uses the line's
answer state. Counts marked “here” reflect answers kept by this browser, and the decision totals count every card, so they are hidden while a filter is on.

**One card for an identical question.** Needs whose decisions are identical
apart from their own target are one card, a [question group](../GLOSSARY.md)
([need-classes.md § Identical questions fold](need-classes.md#identical-questions-fold)).
The card asks the question once, with the target replaced by "each item" or
"each pull request", says how many it covers ("8 items"), and lists every
target with its repository, link, age and what became of its answer; the
opened card shows each target's own evidence, what was already done and the
reason. A box beside each target leaves it out ("all but these"); the ones
left out stay open. A pick on the card is kept under the group's identity
and the framing it was made for; the group's count and list change
on the next read, and a change of membership changes the framing, which
drops the pick. An answer covers exactly the targets listed when it
was sent, which the confirmation names. Send posts one answer per target
listed, each that target's own station answer with its own key and digest,
as the person ([ADR-0019](../docs/adr/ADR-0019-the-dashboard-page-answers-as-the-person.md)),
so every station checks its answer on its own; a listed target with no Send
holds the card's Send back until it is left out. A guarded option shows its
check panel once, naming every target it covers. Copy takes one
`jig send` command per target listed, since no one comment answers several
pull requests or issues. A target whose comment GitHub refused, or may have
posted, is left out of the next send until the person lists it again. One
that may have posted is kept in the target's own record, the one its own
card's Send keeps, so either card holds that answer back, says "Still
unchecked" and offers "I checked the linked target; allow Send again"; a
send that posted only some of a target's comments is kept as only those, and
the target's row says "Sent here" only for the answer the card would send it
now. A pick is kept for the targets and framings it was made for: a target
joining or leaving, or one framed or parked again, drops it and says so, and
a send that reached every target forgets it. A target whose answer the tick
refused, or whose facts changed so it no longer matches, leaves the group and
is a card of its own. The tab, the answer and
each act's heading count needs, one per target, as `jig ask --waiting`
lists one entry per target address. The filter shows a group's card when
any of its targets' repositories, stages or people matches; the card still
lists, counts and answers every target, so leave out the ones the filter
would hide before sending.

**Where the facts come from.** Merge, Needs you, Running, Queue and
Hosts are drawn from the line each tick writes, with the forge facts its
board read gathered, so drawing them makes no forge or tracker call, and
they are as fresh as the tick the page's strip names. The dashboard reads the
forge itself only for what no tick holds: an opened Work card's thread,
through `jig ask --thread`, whose forge reads are conditional, so an
unchanged pull request costs nothing against the forge's limit; a piece of
work no line holds, such as a drive a person started on a laptop with no
dispatcher, through `jig ask` in the same way; and, from stage 3, the
operator's reads and the dry run. Every page the dashboard serves shares those
answers, which it keeps for a minute per pull request and head. Each
budget is read on its own: the forge's [GraphQL](../GLOSSARY.md) points
from `rateLimit`, its [REST](../GLOSSARY.md) (Representational State
Transfer) requests from the rate-limit headers, and the tracker's own
limit. A thread's forge reads are REST requests, so they spend none of the
GraphQL points the board read uses. The dashboard keeps to a share of its own, a
tenth of each hour's budget (on GitHub, 500 requests or points), and stops
at that share or when a budget shows less than two fifths of its hour left,
above the fifth at which the tick skips its board read; its cards then say
"not read: the forge budget is kept for the drives". However many pages are
open, the dashboard adds at most a tenth to what the line spends, which with the
board read's eighth at the size it is built for leaves about three quarters
of each hour to the drives and `jig send`, whose own spend the tick's floor
guards as it does with no dashboard. A Work card reads, for its pull request, the
pull request and its comments, and its timeline when a label request is on
it: two or three forge requests for a pull request whose comments and
timeline each number fewer than 100 entries, which its follow-up shares. A
listing ends at the first page of fewer than 100, so each further 100
comments or timeline entries is one more request, up to the 30 pages `jig
ask` reads of each, and a count that is an exact multiple of 100 costs one
more, empty request to show the end: a pull request with 201 comments costs
three comment requests beside the pull request's own read, and one with
exactly 100 comments and 100 timeline entries five forge requests. Each item costs
one tracker read, its issue links among them. So a pull request of that
size with its item and follow-up costs two or three forge requests and one
tracker read, and a five-item batch the same forge requests and five
tracker reads. An unchanged conditional read costs nothing, so a person who
opens 30 Work cards of that size in an hour spends about 90 forge requests
and 30 tracker reads, the first time each card is read, and a card with
long threads costs more by its pages. `jig dashboard status` reports what the dashboard spent
against each budget, and `jig doctor dashboard` fails when a tick skipped its
board read in an hour the dashboard read.

Needs you is read again at each request: nothing is queued in it, and
acting on an entry writes the record its station reads. Every card ends
with the tick and the host it was read at.

**Settled recently.** What left Needs you does not vanish without a trace.
Below the open cards, a section folded to one line with its count ("12
settled in the last 24 hours · show") lists each need that left the line in
the window, newest first: its target, repository and link, the question or
act it carried, when it left, by whom and how, and a link to its History
rows. *By whom* is the person (their login, and the comment they answered
in), the tick (naming the rule), the steward (naming its record), or no one
because the need's facts changed (its pull request is no longer open).
An answer a station took and did not carry out shows with its outcome, held
or refused, and its reason, while its card stays open above; one answer that
settled several targets is one entry listing them. The tick writes one
`need_leaves` row for every need that the line it writes no longer holds
that the line before held, whatever its notify stage did, so a need that
leaves and returns is two entries, and the line's `settled` list is the last
day of those rows with the unsettled answers. The section adds no forge or
tracker call. `jig ask --settled --json` answers the same list for the
panel's inbox and for an agent.

**Marks on every pull request card.** To item 36's status row (conflicts,
checks, threads, merge;
[dispatch-board.md](dispatch-board.md#the-status-row-on-every-pull-request-card))
the dashboard adds:

- **Round**: "round 4 · 18 min", from the ledger's `rounds[]`, so any
  machine shows it, not only the one that launched the drive.
- **Threads, by bot and not a bot.** An unattended drive works only the
  threads an app opened (on GitHub, a GitHub App: `--bots-only`) and leaves
  the rest to a person, so the unresolved count is split the same way, to
  show which wait on one. An author is a bot when the forge types it as one
  (`__typename` `Bot`), the test the drive applies; any other author is "not
  a bot", never called a person, since an account the forge types as a user
  may be a script's. An author costs more to read than a thread's
  resolution, so the split covers the board read's detail set only (about
  20 pull requests per repository), and the board read reads authors under
  a cap of its own per repository and tick, once the board keeps each
  card's history (stage 1's step 8) only for a thread it has not seen
  before
  ([dispatch-board.md § The board read](dispatch-board.md#the-board-read)).
  A card outside the detail set, or with a thread whose author the cap or
  the budget floor left unread, shows the total, and the receipt records
  the split's cost.
- **CI hold.** Under the [CI hold](../GLOSSARY.md) label, required checks
  fail on purpose, so a held card says "held", never "failing", and is
  never in merge now. Once the board keeps each card's history (stage 1's
  step 8), the mark names the last head a tick saw built, "held: not built
  since `a1b2c3d`"; before that, and wherever no tick saw one, it says
  "held: not built at this head". A failing check that is not required
  still reads failing.

A Picking up card shows the pickup's last phase, when it was reported and
whether its session lives: "validating · 6 min ago · session alive".

**Opening the workspace.** Where the session runs on the machine whose dashboard
serves the page, a card opens its workspace and terminal: in Orca through
`orca terminal switch`, in Herdr through its attach command. Anywhere else
the card shows the path and the command as text.

### Words and their icons

The page draws each word the records give a closed set with one icon, so a
reader learns a drawing once and finds it on every view. One map in the
page's source (`dashboard/src/icons.ts`) ties each word to its icon from
the pinned `lucide-react` package, as the design round's icon table gives
it ([round 2's handoff](prototypes/dispatch-dashboard/generated/round-2-handoff.html),
with round 2b's rows for the answer states): what a
card is about and a pull request's standing, the acts, the stages, where a
coming item came from and what will happen to it, the Ready to merge lanes,
the load gauges, an account's state, why a need waits, the answer states
and the page's own controls. Every view and the Help view draw from that
map, and a test reads each recorded set where the code declares it, so a
word added to a set with no icon in the map fails the gates. A word the map
does not hold, such as a cause, stage, source or answer state a newer
dispatcher records, is drawn as its word alone. An act or queue group the
views do not enumerate is not drawn at all: the grouping lists only the known
ones. The map also holds the icons the card system's work identity and
decision rows draw (an issue, linked work, a person's own words, a note)
and a retry control's, which no view draws today.

- **Every icon keeps its word.** The word stands beside the icon, or names
  the control the icon is on; the icon itself is hidden from a screen
  reader. A need's cause keeps its own words beside its icon, and the
  status roles keep their key caps (`~`, `…`, `=` and the rest), which
  already read in greyscale (with every colour shown as a shade of grey) and
  in [forced colours](../GLOSSARY.md) (the operating system's high-contrast
  mode, which replaces the page's colours with its own). Where the design keeps a
  word alone (an answer still waiting, a draft that does not count), the
  map holds the word with no icon.
- **A family is told apart by its container.** An act is a filled pill on
  a card, a stage an outlined chip, a source a dashed chip; a cause, a
  standing, an account's state and an answer's state are a bare icon beside
  its word; an act's group, a coming group, a lane and a gauge lead their
  heading or row. The shapes carry the difference, so it holds in
  greyscale, and under forced colours the pill is filled with the system's
  text colour and the chips keep their solid or dashed borders.
- **A shared word shares its icon** where the meaning is the same: a
  re-armable source and the rearm stage, a held source and the held group,
  a merged source and the merged standing. The act Merge asks a person to
  merge, so it has an icon of its own.
- **The Help view lists every icon with its word**, set by set, each in its
  family's container, from the same map.

A pull request is drawn by its forge standing alone (open, draft, merged,
closed, or dashed while the forge is not read), and an issue by one icon
whatever its tracker. Where the dispatcher holds a pull request is the
card's status mark and stage chip, and its popover says it beside the same
icons: queued, held, reported and refused take the queue groups' icons,
needs a person the cause's and following up the followup stage's, and
driving and waiting have interim icons the design's table does not name.

### Progress before a pull request

`do-item` and `work-batch` write a `pickup-progress` record on the machine
that runs the session, through a script called at each phase boundary
(`plugin/skills/do-item/scripts/progress.ts`, best-effort, exit 0). Its
phases follow the skill's steps: claimed, scouting, implementing, gate
review, validating, pre-PR review, PR opened, armed. Its waits are a
person's input, a suggested batch, a pattern stop and "cannot tell". The
claim and arm scripts write their own phases, so those cannot be skipped;
the session writes the rest, so a card shows the last phase, its age and
"reported by the session", and nothing launches or stops because of it. A
work-batch mints a batch key at its anchor, and members join and leave with
when and why. Once the pull request exists, its branch name and the
record's pull request number link the item to it. `jig gc` removes a record
7 days after its last report, whether the pickup reached its pull request,
which the drive ledger then follows, or its session is gone.

On the machine, the record costs no tracker call per tick and works the
same for every tracker adapter. A hidden tracker comment edited in place
would reach every machine, but every tick would read each in-progress
item's comments, and every adapter would need to edit comments. The cost:
until stage 2, a host's page sees only the pickups that host runs.

### Threads

A **thread** is one piece of work's correspondence: the entries
`jig ask --thread` derives for each of its addresses, in one list
([thread design](addresses.md#what-the-thread-gains-for-the-dashboard)). The
dashboard stores none of it. Its entries grow under `ask`'s version 1:

- **Each entry gets a stable id.** A question gets its key, its class and a
  status (open, answered, acted on, expired); an answer gets `inReplyTo`,
  who answered and the permission evidence recorded when it counted. A legacy
  receipt without that evidence reports the historical permission as unknown.
- **An answered park stays.** The ledger keeps recent resolved parks
  (`resolvedParks[]`), so a park stays in the thread after the re-arm clears
  it. Count-based retention can evict older receipts, and byte-limit trimming
  can retain only part of a batch or none of it; either eviction marks that
  history incomplete. It reads source text only from the configured forge after
  validating the receipt URL's repository and pull request, compares it with
  the retained body hash, and shows later edits as later than the retained
  verdict. A legacy receipt without a hash leaves fetched source text marked
  unverified; an absent source, or a read that expires or is cancelled, leaves
  the retained metadata visible and the source text unavailable. That lookup
  shares the thread read's deadline and cancellation signal.
- **One thread per piece of work.** Its addresses fold by the aliases the
  source feed joins, and a work-batch's batch key is its members' thread.

The thread list holds a thread only while it holds something for a person:
an unanswered question, an act a merge waits on, a follow-up's question. A
click hides it in that browser alone, as the dashboard keeps a reader's
theme; the dashboard stores nothing for it.

### When the dashboard writes

**Answering a decision: Send, from the browser, as the person.** A card
whose station reads answer comments on a GitHub issue or pull request (a
parked drive's pull request, or the issue or pull request a pickup,
follow-up or recovery decision names, in the tracker's repository when that
differs from the code's) has Send beside Copy. For each decision the card
answers it posts one comment, the
`drive-answer` record `jig send` writes, built by the module `jig send`
builds it with (`shared/decisions/answer-record.ts`): the
`answer <key>: approve [<digest>]` or `answer <key>: choose <option> [<digest>]`
line Copy takes for that decision, any `note <key>:` line, and the hidden
record carrying the decision's digest, the choice and the writer, whose
host is `dashboard (browser)` since a browser has no machine name to
digest. One comment per decision, as `jig send` answers one key per
comment, since a comment carries one record. The page posts each through
GitHub's REST API (`POST /repos/{owner}/{repo}/issues/{n}/comments`) itself,
from the browser, with the fine-grained token the person pasted in that
browser for the target repository's owner
([ADR-0019](../docs/adr/ADR-0019-the-dashboard-page-answers-as-the-person.md)). So:

- **Who writes, and with what.** The person, with their own tokens, one per
  GitHub account they answer as. The page's settings panel tests each
  pasted token by asking GitHub who it signs in as (`GET /user`), names
  that login, keeps the token in the browser's local storage alone (for the
  page's own origin; a browser that refuses storage keeps it while the page
  stays open) with the repository owners it answers for, and forgets each
  on request, leaving the others kept. A card names the login it sends as
  where the park names another person; the drive counts any author its rule
  for answers trusts, so this informs and never blocks.
- **Which token a card sends with.** The token that names the card's target
  repository's owner (`example-org` covers every `example-org/*`
  repository, compared without case), or else the one token that names no
  owner, which answers for every owner no other token names. A card whose
  owner no token answers for has no Send, names that owner and points at
  the settings; Copy still works. One owner maps to one token, one token at
  most names no owner, and one account keeps one token: the panel refuses a
  token or a mapping that would break these, naming the token that holds
  the owner, rather than choosing. The panel also names the owners of the
  cards that can send that no token answers for. A browser that kept the
  single token of the earlier storage shape keeps it as the token that
  names no owner. Tokens are chosen by owner, not by repository, because an
  owner's repositories are reached by one account
  ([ADR-0019](../docs/adr/ADR-0019-the-dashboard-page-answers-as-the-person.md#which-token-a-card-sends-with)).
- **What the host never does.** The dashboard's server has no route that
  writes and never receives the token, the comment or GitHub's answer. The
  dispatcher never relays an answer, and no pass sees one before the forge
  does: the re-arm reads the comment from the pull request as it reads a
  pasted one.
- **Trust is `jig send`'s from a terminal.** A comment the page posts is the
  person's login's comment, counted by the drive's rule for an author
  (`shared/trusted-authors.ts`); under a shared login, separating a pass's
  comments from the person's remains an accepted risk in
  [MECHANISMS.md](../plugin/MECHANISMS.md#where-the-boundary-rests-on-instructions)
  until passes run under a separate identity. A pass that holds the person's
  login can already post an answer, so
  Send opens no hole such a process does not have. The record names the
  person's login and `dashboard (browser)` as its writer, which tells a
  reader where the answer came from and adds no authority.
- **Only a pick sends.** Send is held back until an option is picked on
  the card, and then sends every decision's answer the card holds, a pick
  or the person's own words beside it. With nothing picked, Copy still
  takes the approval of a lone Decide decision's recommendation to paste,
  but Send never posts an approval nobody picked.
- **Every send is confirmed.** Send first shows the target, the login it
  sends as and the exact answer, and Confirm send posts. The confirmation
  holds for what it showed alone: a change to the target, the decision's
  framing, the answer's text or the token the card sends with (replaced,
  forgotten, or another token now answering for its owner) asks for a new
  one, and a change to another token leaves it standing. A guarded pick
  (under a class the acts table does not list as Decide, or of an option
  that cannot be undone) also takes this second step to copy.
- **Only where an answer comment is read.** Send is offered where the
  card's station reads its answer from a comment on a GitHub issue or pull
  request, and the card's link names that same repository and number; any
  other card keeps Copy and says why it has no Send. Without a token the
  card says how to paste one. An issue or pull request on a forge other
  than github.com has no Send, since the page's content security policy
  lets it reach `api.github.com` alone.
- **Only over a path that protects the token.** Send is offered only when
  the page came over HTTPS, from the machine's loopback (`localhost`,
  127.0.0.0/8, `::1`). A hostname proves no encrypted path, so none
  is trusted. On any other plain-HTTP address
  every card says why it has no Send and the settings panel takes no
  token, since someone on the path who can change the page could read it.
- **What comes back.** After GitHub answers 201 for each comment, the card
  links them with the login that sent them, in this browser alone, and the page reads the line every 3
  seconds for up to 90 seconds, stopping sooner once the tick records the
  answer's outcome. The card then shows whether the step was carried out,
  refused with its reason, or held: an answered hold leaves the list and is
  noted in the folded line above it, which says the work remains undone until
  its facts change. A refusal part-way names the decisions not
  posted. A refusal shows GitHub's own message with what it means (401: the
  token is wrong or revoked; 403: it lacks write access to Issues and Pull
  requests on that repository, or an organization has not approved it; 404:
  it was not granted the repository; 422: GitHub would not take the text).
  A call with no answer says the comment may or may not be posted and to
  check the linked issue or pull request before sending again.

**The tokens' scope.** Each a fine-grained personal access token, limited to
the repositories the dashboard shows of the owners it answers for, with
Issues and Pull requests set to read and write, and a short expiry. The
settings panel says so and lists the repositories whose cards can send. A token with wider rights works but
risks more if it leaks.

**Threat model.** The token is as safe as the page's origin and the browser
that keeps it.

- **Script injection on the page** is the main risk: a script that runs on
  the page can read local storage. The page renders every text a pull
  request or a record holds as data (`DecisionText`, HTML off), and its
  content security policy runs only the page's own script, pinned by hash,
  with no `eval`, connects only to its own server and `https://api.github.com`,
  and may not be framed ([What the page trusts](#what-the-page-trusts-and-what-reaches-it)).
  A script that did run could post as the person on the token's
  repositories only, which is why the token's scope is narrow.
- **The network path.** Over plain HTTP a person on the path who can change
  the page's response could add a script, so Send is offered only over
  HTTPS or loopback; the private HTTPS front
  ([Phone scope and access](#phone-scope-and-access)) is the setup a phone
  uses.
- **Processes on the person's device.** Any process of the person's account
  on the device whose browser keeps the token can read the browser's
  profile, as it can read a terminal's `gh` credential. A browser on the
  host that runs passes is such a device: keep the token in a browser
  elsewhere, as on a phone or a laptop.
- **Other pages.** Local storage belongs to the page's origin (scheme, host
  and port), so another site cannot read it, and a dashboard served at
  another address asks for the token again.

**Other writes.** Merging and every other act stay with `jig send`, the
pinned merge command and the Orca panel until stage 3. On a host, drive
passes run with the person's forge login, so a commit button the host
serves could be pressed by any process running as the person, a pass
included (an accepted shared-login risk in
[MECHANISMS.md](../plugin/MECHANISMS.md#where-the-boundary-rests-on-instructions)).
So a commit route the server serves gains no place until a separate pass
identity or attested proof can tell a person's write from a pass's; stage 3
then settles which proof that a person is present each of its commits asks
for. The opt-in act route already in place
([ADR-0019](../docs/adr/ADR-0019-the-dashboard-page-answers-as-the-person.md#the-act-route))
is a different path: off by default and on the private socket alone, it
accepts a listed login's confirmed act on a granted device and hands it to
`jig send` to write, never merges, and proves no person to the drive — a
same-user pass can open the socket too. Answers to parked decisions are
not among them: they go by Send.

**The Orca panel's writes.** The panel's answer box and merge button run
`jig send` and the pinned merge command as the person, reached by a click in
Orca's window. Nothing Jig knows of drives a plugin's panel from outside
that window: Orca's command line drives workspaces, terminals and Orca's
browser. That is not tried yet, so the panel's own build step tries Orca's
command line and a paired host's connection against it. The panel acts only
on an event the browser marks as the user's own (`isTrusted`). That stops a
script sending it made-up events, not input that a process running as the
person injects through the operating system, which the browser marks as
the user's own too. If the try finds a way to drive the panel from outside
Orca's window, the answer box and the merge button are held back until a
separate pass identity or attested proof separates a person's action from a
pass's, and the panel offers the answer line to copy. A pass or any
process that holds the person's login can already post a comment or run a
merge command under it (an accepted shared-login risk in
[MECHANISMS.md](../plugin/MECHANISMS.md#where-the-boundary-rests-on-instructions)),
so it needs no panel to answer its own park or to
merge, and under that shared login the panel opens no hole such a process
does not already have. The panel's answers carry `jig send`'s record, which
names the writer and its host, with no plan and no proof. Once a separate
identity or attested proof tells a person's answer from a pass's, the
panel's and the page's answers are held to the same rule as every other
answer.

**The page's own acts are a different path.** Under [ADR-0019](../docs/adr/ADR-0019-the-dashboard-page-answers-as-the-person.md) and
[ADR-0023](../docs/adr/ADR-0023-browser-actions-use-a-local-unlock.md), the person's browser sends an act straight to the
forge or tracker with the person's own token, never through the host, and an
act is trusted as `jig send` from the person's terminal is. Separate pass
identity is no prerequisite of them; the overview's physical-device probes
must pass before any action code beyond Send is built, and only a class
that needs proof waits on a mechanism that supplies that proof.

**Without a separate pass identity or attested proof**, the server serves no
commit route of its own. Stage 3 still builds its
steps 2 and 3, not step 1: the runner, `plan` and the chat, which explains
and drafts without writing. Its plan cards offer the command to copy, and a
person answers with Send, `jig send` or the panel. Stages 1 and 2 stand on their
own, since the status of each pull request and every piece of work across
machines are what a person asks to see.

### The operator chat

The chat explains and drafts, and never sends. The operator reads the
thread, the diff, the review threads and a failing check's log, answers
"why is this stuck" or "what would you answer, and why", and proposes a
plan the person confirms with a click. An answer's words are always the
person's. These rules keep every write theirs:

- **Read-only tools.** `/jig:operator`'s `allowed-tools` pre-approves
  `jig send` rather than limiting the agent to it, so the dashboard's operator
  has its own: `ask`, `line`, read-only forge reads (a diff, one review
  thread, one check's log), and `propose`, which plans one of `jig send`'s
  closed verbs on this thread's own work, never another target and never
  `answer`. Thread text is quoted data: anyone can comment on a pull
  request, so text written to steer the operator only reaches a plan the
  person still reads.
- **The server renders every plan card from its own dry run**
  (`jig send --dry-run --json`), never from the model's words: the full
  repository and its visibility, the target and its head, the join that
  makes the target this thread's work with its evidence, the verb, the
  exact text with invisible characters shown, the login it writes as and
  whether that login's answer counts, and "proposed by the assistant" with
  the entries it read.
- **Answers come from the decision card only.** It shows the whole
  [framed decision](../GLOSSARY.md)
  ([ADR-0010](../docs/adr/ADR-0010-parking-is-reserved-for-registry-classes.md)):
  the question, each option with what it changes and costs, the
  recommendation and why, the class, the steps a person must take, and what
  the run already did. The person picks there and answers with the card's
  Copy or Send ([When the dashboard writes](#when-the-dashboard-writes)),
  never through a plan: a pick is written as `approve` or `choose <option>`
  with the framing's digest, and typed text goes as typed.
- **The commit checks, then writes.** It runs the dry run again with
  `--expect <digest>` and refuses if anything changed, then checks the
  proof that a person is present, and only then writes, with the person's
  login, and reads the write back to check its author. A plan is used
  once and expires after 5 minutes. It moves through durable states in its
  file (reserved, sent, settled), each written before or after its step,
  and a commit that finds it settled returns its result instead of
  writing. A commit that finds a plan reserved or sent but not settled, as
  a crash leaves it, first reads the target: whether it already holds the
  label, the assignment, the merge or the directive the plan sets. Found,
  the plan settles with it. Every verb a plan carries sets state a second
  write leaves the same (a label, an assignment, a directive) or one the
  forge refuses to repeat (a merge), so, not found and not expired, it
  writes once; expired, it is refused and the page plans again. So a crash
  never doubles a write. A verb's audit lives in the forge's own event (who
  set the label or the assignment, who merged) and the plan's file, which
  `jig gc` removes 90 days after it settles. Under a shared login, either
  is the word of the person's login, which a pass holding that login could
  also write (an accepted risk in
  [MECHANISMS.md](../plugin/MECHANISMS.md#where-the-boundary-rests-on-instructions));
  a protected mark or separate identity is what would make it evidence.
- **The runner is one implementation behind an interface, locked down.**
  The dashboard hands a runner the system prompt, the replayed turns and its tool
  server (a Model Context Protocol server started for the turn) and reads
  back its events, and the runner proves its lockdown before each turn. For
  Claude Code that is `claude -p --tools "" --strict-mcp-config` with only
  the dashboard's tool server, no setting sources, no slash commands, the dashboard's
  own system prompt, a configuration directory of its own and an empty
  working directory, and before each turn the dashboard checks the `system/init`
  event's tool list against its allowlist. A runner whose check fails, such
  as a flag its command line no longer takes or a tool list that differs,
  runs no turn, and the chat says which check failed, so a change in the
  agent's command line closes the chat rather than opening it. A turn is
  one process with `--no-session-persistence`, so no agent stays resident
  and the runner keeps no transcript for another session to edit. A second
  runner is added beside the first without touching the dashboard. Codex is
  unsupported until it has a mode with no shell: its read-only sandbox can
  still read tokens.
- **What a turn reads, and what is kept.** The conversation record holds
  the person's turns and the operator's answers, never a tool's output, so
  a thread's context grows with what was said, not with what was read; each
  turn reads again what it needs. Before anything reaches the model, a
  check's log is cut to its failed step's last 200 lines, a diff to the
  files and hunks the thread names, and strings shaped like tokens or keys
  are masked. The record keeps each turn's tokens in and out, and the chat
  shows a thread's total, the day's total across threads and each turn's
  time, the runner's cold start included. A turn, a thread and a day's
  turns each stop at a token ceiling the user file sets, and a turn the
  account's own limit refuses says so while the rest of the dashboard works. The
  day's ceiling is shared by every thread, so a turn reserves its own
  ceiling from the day's allowance, in a file of its own that no thread's
  deletion removes, before it starts, and settles to the tokens it used when
  it ends, fails or is killed at its deadline; a turn whose reservation does
  not fit is refused with the allowance left. The file is rewritten under
  its own lock, held only for that read and write, and a new day starts a
  new allowance. Each reservation records its dashboard process and that
  process's start time, and the dashboard settles an orphan, a reservation whose
  process is gone with no settlement, when it starts and again under the
  lock before it refuses a turn for want of allowance. A turn's record
  ends with a final-usage mark, written only once every model call of the
  turn has been counted. The dashboard settles an orphan to the recorded tokens
  only when the record carries that mark, and to the whole reserved ceiling
  otherwise, a partial count included, since a crash between two model
  calls leaves the later consumption unrecorded. So a crash costs at most
  the one ceiling it held, never the rest of the day, and never lets later
  turns pass the day's ceiling.
- **Where the context goes.** A turn sends what it read to the model
  provider of the account the runner signs in with: the person's own,
  named in the user file (`dashboard.operator_account`), never an account the
  dispatch file lists. The repositories it reads are ones the line already
  drives, whose diffs and threads the line's sessions already send to a
  provider. A repository whose configuration turns `dashboard.operator_reads`
  off gets no operator reads of its diff, threads or logs, and the chat
  says so. The chat runs on the laptop alone, so nothing a front's viewer
  does reaches a provider.
- **The conversation stays on one machine.** It runs as the person, on the
  laptop, and is kept as an `operator-conversation` record under the machine's
  state folder (`~/.local/state/jig/dashboard/`), one file per thread at mode
  `0600` in a folder at `0700`. No station and not `ask` reads it, and the
  page shows it apart from the thread's records. A thread settles when its
  follow-up is done, or when its item and pull request close without a
  merge; a `jig gc` kind removes the record 30 days after that, or 90 days
  after its last turn, whichever comes first, and a person deletes a
  conversation from the chat at any time. It holds no thread facts, only
  what the person and the operator said and the commits made from the
  thread, for when the person comes back.

**The chat's parts come from assistant-ui**: its unstyled primitives
(`@assistant-ui/react`, MIT licensed) on its `ExternalStoreRuntime`, with
the thread list through its external-store adapter. Jig's styles and the
renderer every card uses ([What the page trusts](#what-the-page-trusts-and-what-reaches-it))
sit on top, and the plan card is its approval part. It is bundled into the
built page from a pinned version and updated in batches. It adds about
145 KiB gzipped, in a bundle loaded only when a chat opens, which the read
views never fetch, and it must need nothing the page's content security
policy refuses, such as `eval` or workers.

### The views API, from a page to its server

The page talks only to its own server, through the [views API](../GLOSSARY.md),
each answer in [ADR-0012](../docs/adr/ADR-0012-failures-as-values.md)'s
envelope: the value, or a coded failure with a reason.

- **Calls**: `hello`, `work.list(filter)`, `work.get(key)` with its thread,
  `host.list`, `inbox`, `log.rows`, `receipt.get(host, run)`, and `changes`
  over server-sent events (a stream the browser holds open), which the dashboard
  ends 5 minutes after it opened when it comes through a front
  ([Closing a way in](#closing-a-way-in)). Stage 3 adds
  `plan` (from its step 2), `commit` and `operator.turn`. There is no
  `wake`: a commit says how its effect will arrive (`notice {how: wake |
  push | next-tick, expectedBy}`), a wake being the one `jig send` makes.
- **`hello`** returns `{protocol {major, minor}, instance, jig {version,
  channel}, now, viewer {login per forge, proof}, front {kind, login,
  capabilities}?, sources[] {host, name, state, since, protocol, jig,
  clockOffsetMs, capabilities[]}, scope {laptop {instance, revision, expiresAt}, hub {instance, revision, expiresAt}?}}`.
  A source is fresh, overdue,
  unreachable, refused or incompatible. A different major version is
  refused, naming the side to update; minor versions only add, and unknown
  fields are ignored. Version 1's scope is what the person's machine
  reads, narrowed, for a viewer a front names, by that viewer's grant
  ([A front on a private network](#a-front-on-a-private-network)). Every
  protected response and stream event also carries the viewer and the laptop
  binding that authorized its delivery; hub-backed data carries its hub binding
  too. Before display or caching, the page checks every applicable binding
  against its current `hello` scope and the earlier expiry; an older request
  that finishes after either grant narrows or either issuing authority instance
  changes is discarded. The page binds each `hello` to the request and
  connection generation that issued it. The page serializes handshakes per
  binding: starting one supersedes every earlier outstanding handshake for that
  binding. A response is usable only by that live handshake and generation. A
  combined `hello` response that updates more than one binding is usable only
  when the handshake for every binding it updates is still live; a separately
  renewed hub scope is bound again to the current viewer and laptop
  authorization before it can be installed;
  accepting a replacement authority instance retires every prior
  instance for that binding before it installs the new grant. Either instance
  change clears the affected cache and requires a fresh `hello` handshake
  before another protected result is shown. A delayed response from a retired
  instance therefore cannot restore its grant, whether it is the laptop or hub
  grant.
- **Changes**: an opaque cursor that combines one per source. One watch per
  dashboard, shared by every open stream, produces the notices: it checks the
  records' versions (the database's data version, the drive and pickup
  files' change times) every 5 seconds, and the hub's changes arrive on
  the one connection the dashboard holds to it. Nothing polls the forge for a notice: forge facts
  change at the tick that reads them, and a Work card's own reads say when
  they were made. With no page open the dashboard watches nothing and closes its
  sources after a minute, and opens them again at the next request. A
  notice names the work or host keys that changed, and the page reads again
  only those. Delivery is at least once, notices merge, and `reset` is sent
  when a cursor can no longer be served. The event id is the cursor, so a
  reconnect resumes.
- **Plans** carry `{planId, as {login, medium}, via, basis, expiresAt}`.
  The plan id is the idempotency key
  ([The operator chat](#the-operator-chat)). Actors are typed (person,
  station, host, service). A person's act is made with that person's
  credential, never by a host or a service under its own login.

### What the page trusts, and what reaches it

The dashboard's answers name private repositories, threads, accounts and paths,
read with the person's forge login. So the server answers only its own
pages, and the page treats every text it shows as data. The content
security policy and the renderer's rules below hold from stage 1: today's
dashboard already pins its one script by hash and refuses framing, and the
Running, Queue and Work views stage 1 adds render text anyone can write through the
same renderer, HTML off, a remote image shown as its link. Stage 2's server
adds the checks of `Host` and `Origin`, and ships with each of these from
its first version:

- **Only its own address.** A request must name the dashboard's own address in
  its `Host` header (its loopback address and port, or the front's name),
  so a site that points its own name at 127.0.0.1 to reach the dashboard is
  refused. A request that carries another site's `Origin` is refused, and
  the dashboard sends no header that lets another site read an answer or the
  stream.
- **A strict content security policy.** The page loads scripts, styles and
  images only from the dashboard, runs only its own script, pinned by hash,
  connects only to the dashboard and to `https://api.github.com` (where Send
  posts), may not be framed by another page (`frame-ancestors 'none'`), and
  runs no `eval` and no workers. A page that runs no script, such as the
  refusal of a wrong token, connects to the dashboard alone.
- **Text anyone can write stays text.** Pull request titles, review
  threads, check logs, a source's records and the operator's replies all go
  through one renderer, the dashboard's markdown renderer with HTML off. It
  shows a remote image as its link text and never fetches it, so no image
  can carry the page's data to another server, and it shows a link with its
  full address, followed only on a click.
- **From stage 3, a write the server makes is a `POST`** with a JSON body from the dashboard's own
  origin and a proof that a person is present, so a form on another site
  cannot commit. Send is not one: it goes from the browser to GitHub with
  the person's token, and a form on another site can neither read that
  token nor reach the page's script.
- **Local processes.** Any process running as the person already holds
  what the dashboard shows, the person's forge login included, so the dashboard hides
  nothing from it. A process of another account on the same machine holds
  none of it and could still reach loopback, so the dashboard suits a machine
  whose accounts with a login shell are all the person's; `jig doctor dashboard`
  warns on one that is not. A service under another account, even with no
  login shell, could reach loopback too, which is accepted, since a host's
  dashboard only reads and such a service would already be a compromised
  account.

### The source feed, from a host to a dashboard

A dashboard reads other machines through the [source feed](../GLOSSARY.md),
which the hub serves from what its hosts report
([control-plane.md](control-plane.md)). With no hub, a dashboard reads its
own machine only.

- **`snapshot()` and `changes(since)`** return records in their
  [envelope](../GLOSSARY.md), each with `{host, incarnation, kind, key,
  generation, at, visibility}`. A settlement record also carries the source
  authority's attestation of its [occurrence identity](../GLOSSARY.md#occurrence-identity),
  observation time, [coverage revision](../GLOSSARY.md#coverage-revision) and
  [authority epoch](../GLOSSARY.md#authority-epoch), plus the hub-recorded
  acceptance time and epoch fence, all bound to the exact repository, occurrence
  and settlement facts; the hub checks the applicable authority record and
  persists that exact accepted settlement and fence in the same transaction,
  serialized with handoff. Acceptance rejects a report whose observation time
  is ahead of the hub's monotonic acceptance clock or whose coverage revision
  exceeds the current coverage revision, and handoff never moves an epoch's
  closing clock backward, so delayed replay of every accepted settlement stays
  valid across later handoffs. An epoch mismatch rejects the report without
  replacing an existing accepted settlement; the fold verifies both bindings
  against the authority record before it settles anything. With no hub, the local source authority
  records and verifies the same evidence; the hub fence applies only to
  hub-backed replay. The incarnation is an id the dispatcher's
  state database gets when it is created, so records from a recreated
  database are told apart. A snapshot holds the live work the newest line
  names: the line, each live drive's ledger (at most 64 KiB, about 2 KiB on
  a working host) and each pickup's progress record. At the size it is
  built for, 50 cards a repository on the board, that is at most 500
  ledgers a host, about 1 MiB, and 32 MiB only if every ledger were at
  its cap. History is read when the page asks, never sent in a snapshot.
  `changes(since)` derives what changed from the records the hub holds of
  each host: each record written after the cursor, and the newest line. A
  drive or pickup is sent as `gone` only after a complete authoritative read
  identifies its occurrence, proves the source's coverage and establishes
  settlement; an incomplete read or ordinary record removal reports
  incompleteness and never emits `gone`, while scope removal emits a distinct
  scope invalidation that removes the row without settling its occurrence. Any
  cursor that can no longer be served gets `reset` and a replacement snapshot that
  either includes authoritative settlement evidence for each previously open
  omitted occurrence or leaves it internally unresolved for the bounded
  `settlement.get(occurrence)` read; the hub retains the evidence for that
  lookup window. The page displays an omitted unresolved row only when its
  current grant and visibility class still permit it. A cursor
  names a point in those records, not a connection, so it stays servable
  across reconnects. One fold library turns records and forge and tracker reads
  into the work and host views, and every dashboard and a shared control plane
  run it.
- **Bounded reads besides.** The hub also answers `settlement.get(occurrence)`,
  which returns retained authoritative settlement evidence, `history-pending`
  when the source can still reconcile it, or `history-exhausted` with a reason
  when that recovery window is over. A client keeps the occurrence unresolved
  for either non-evidence result; `history-pending` is retryable, while
  `history-exhausted` is terminal for the lookup rather than evidence of
  settlement. The hub places the reconciliation obligation on the affected
  current authorized host's authenticated poll path, with the occurrence,
  deadline and required completion result. On authority handoff the hub moves
  an unfinished observation obligation to the successor while retaining any
  exact original accepted record for replay. That host recovers that record and
  republishes it when it remains available; otherwise its current authority
  takes a fresh authoritative observation. A successor never attests to its
  predecessor's observation under a new epoch. The hub admits every completion,
  including a no-evidence completion, only in the transaction that still names
  the current obligation assignment; a delayed former host therefore cannot
  settle its successor's obligation. The hub records the outcome on
  that host-facing path before it reports `history-exhausted`. If no admissible
  completion arrives by the deadline, the hub itself records the terminal
  timeout outcome rather than continuing to return `history-pending`. The
  deadline belongs durably to the occurrence, so reassignment, repeated lookups,
  and hub restart do not start a new recovery window; a dashboard only
  reads that result through the viewer feed. Other bounded reads are `log.rows` (one page
  through a host's reported outcome rows), `receipt.get(run)` and
  `thread.get(address)`, the thread derived with the same fold as
  `jig ask --thread`, each with the views API's envelope and the feed
  call's deadline.
- **Its transport is HTTPS to the hub**, a connection the dashboard opens
  through the hub's private-network front, which names the person, on the
  front's `/feed` path ([control-plane.md § One view of every
  host](control-plane.md#one-view-of-every-host)); the hub answers within
  that person's grant. A record's identity in the feed is the host, its
  incarnation, the repository, the kind and the key. A dashboard reconnects with its
  cursor.
- **Every record a source sends is untrusted.** The laptop checks it
  against the feed's schema, drops one that fails and counts it on the
  Hosts view, renders its text as text, hands it to the operator as quoted
  data, and takes a source's `work.merged` only for keys that source holds.
  A host's records show as that host's, never as the laptop's own, and the
  laptop acts on none of them.
- **Every fact is stamped** with the host's stable id, the dispatcher's
  incarnation and a display name, and a visibility class: *public* facts
  are safe on the forge, *fleet* facts belong to one person's machines (an
  account, a workspace id, a terminal handle), *machine* facts are paths.
  The page writes "this machine" itself, from a fact's host and `hello`'s.
  Every reader in version 1 is the host's owner, or a person a front names
  within that grant's scope, who gets public facts only.
- **What version 1 carries is each for a reader it has now**: the host
  stamp, since a laptop reads several hosts; the incarnation, since a
  recreated database's cursors must reset; the visibility class, since a
  front's viewer gets public facts only and the page writes "this machine"
  from it; `capabilities[]`, since an isolated host or an older Jig answers
  less, and the page greys what a source cannot answer; `minReader`, since
  the Jig plugin for Orca reads the line; and, from stage 3, the plans'
  typed actors. No field is there for the shared control plane alone.
- **A piece of work is a set of aliases** (item keys, pull request
  references), joined on every read from the tracker's issue links, the
  branch name and the pickup records, each join with its evidence. The
  Running, Queue and Needs you views join on the branch names and pickup records the line
  holds, with no tracker call, and an opened Work card adds its items'
  issue links from its tracker reads, so a pull request linked to its item
  only on the tracker is joined on its Work page, not on Running or Queue. A join
  counts only on evidence the repository's own people wrote: a pickup
  record, a tracker link, or a branch in the repository itself, never a
  fork's, on a pull request whose author is the repository's own
  (association `OWNER`, `MEMBER` or `COLLABORATOR`). A pull request that
  matches only by name, from a fork or an outside author, stays a piece of
  work of its own, so it never widens what `propose` may target. A
  `work.merged {from, to}` change keeps the thread when a pull request is
  linked to its item later.
- **The line stays at version 1** and grows optional fields: the board,
  pickups, rounds, the CI hold, and a `runId` and `readAt` per repository.
  `minReader` says which readers it still suits; the Jig plugin for Orca,
  which reads version 1 exactly today, reads by it before the first new
  field ships. A tick for one repository, such as one `jig send` wakes,
  replaces that repository's part of the line, while the line's own times
  and the receipt stay with full ticks, so a woken tick cannot hide a
  stopped timer.

### Where it runs

| Machine | What runs | Reached from | Writes |
| --- | --- | --- | --- |
| Host | `jig dashboard` resident only where Orca's browser or a front reaches the host's page; every database opened read-only; with a hub, the tick's calls to it | Orca's browser in a workspace on the host; a phone through a front | none by the server; the page's Send posts from the person's browser |
| Hub, optional | `jig hub serve` ([control-plane.md](control-plane.md)), serving the source feed of every enrolled host | the hosts' calls; a dashboard's source feed; a phone through the hub's front | none for a person |
| Laptop | `jig dashboard`, on demand or installed, reading its own records and, where the person runs one, the hub's source feed | any browser on the laptop, Orca's included | from stage 3, commits as the person |
| Orca, optional | the plugin's inbox panel and status bar, and an "Open the dashboard" command | the person's Orca app | the panel's answer box and merge button, as the person |
| Phone | any browser through a private-network front; private HTTP fallback during stage 1; Orca's paired-host path only once verified | the printed address, with a QR code when sharing is built | Send of a parked decision's answer, with the person's token in that browser; the page's further acts from the person's own browser over the HTTPS front under [ADR-0023](../docs/adr/ADR-0023-browser-actions-use-a-local-unlock.md) (no merge), never through the host |

**A host's dashboard** puts no token in its page's address: every way in from
another machine (Orca's paired host, a front) authenticates the person
first, so no token sits in a URL a browser's history or a screenshot can
leak. Orca's browser
in a workspace on a paired host reaches that host's loopback, as Orca
documents for remote workspaces.

**A laptop's dashboard** reads its own machine's records and, when the
user file names a hub (`dashboard.hub`), the hub's source feed, and the
forge and the tracker as the person. Its Needs you view says "host silent
since 09:12" when the hub reports a host silent. Without a hub, a host
that is off tells nobody, and a phone's page through the host's own front
fails to open with the host; the hub is the watcher outside the host that
tells a person
([control-plane.md § A stopped host, noticed](control-plane.md#a-stopped-host-noticed)).

**In Orca**, the plugin keeps its inbox panel, with the merge button that
runs a merge-now card's pinned command as the person, and its status bar,
and adds "Open the dashboard", which opens the board and each piece of work in
Orca's browser. The panel's inbox follows Needs you's rules rather than
rules of its own: the fold library derives Needs you, and the panel's
worker reads it through `jig ask --waiting --json`, which runs the same
fold, so a rule is changed and tested in one place. Notifications stay
Orca's notices, each linking to its Needs you card.

**What a team runs, stage by stage.** Stage 1 uses
`jig dispatch dashboard`; today a person starts it in a terminal. Phone
access needs the setup and availability work below, independent of whether
the later dashboard stages are built. From stage 2 a laptop runs `jig dashboard` by
hand when the person wants the page, or installs it, and reads other
hosts through the person's hub, which needs nothing on a host beyond the
tick's calls to it. Only a host whose page Orca's
browser or a front reaches keeps `jig dashboard` resident, through
`jig install dashboard`; a front adds the socket's install and the serve
command, both run by a person with root. A dashboard that fails costs only the
page: the line does not depend on it, its job restarts it, and
`jig dashboard status` and `jig doctor dashboard` say what is wrong.

### Phone scope and access

This is the phone contract for stage 1 and the later dashboard. A view becomes
available when its underlying stage ships; phone support is part of that
view's acceptance, not a later polish step. The same records, readiness
rules, timestamps and failure states serve desktop and phone.

| On the phone | Scope and reason |
| --- | --- |
| Merge, Needs you, Running, Queue and History | Read the next act, progress and recent outcomes while away. Repository selection and History's time window are the basic filters; pagination keeps long lists bounded. |
| An opened Work card and its decisions | Read the status, ask, recommended option, costs, alternatives and evidence. Stage 1 shows one item or pull request; stage 2 adds the joined thread. Expand details with a visible control. |
| Copy the pinned merge command or an answer line | Carry the proposed act to the person's terminal without executing it. Copy success must be confirmed; when browser clipboard access fails, select the complete text for manual copying. |
| Send a parked decision's answer | Once an option is picked, post each decision's answer as the comment `jig send` writes, from the phone's browser to GitHub with a token kept in that browser, over the HTTPS front ([When the dashboard writes](#when-the-dashboard-writes)); a guarded pick sends on the second step, by tap. |
| Open the pull request or issue | Follow an explicit link to the forge or tracker, which owns its login and any action there. The dashboard's server stays read-only; the page's own writes are described below the table. |
| A failed or stale read | Show the last successful read and its age while the page is open; after a reconnect, read again before displaying readiness as current. A failed connection never means the queue is empty. |

The phone excludes operator chat, command palettes and advanced filter
composition. On the card views, repository is the editable filter. A link
with text or other facets still narrows the view and shows those selections
as read-only, with a Clear control. Queue's groups fold as they do on a
computer. Each has its own Show all past its first two cards, except a group
that starts folded, which shows all of its cards once opened; a filter shows
every match. Queue's grouping stays on the default, whatever a shared link
names. It excludes session chat and steering,
which need the workspace and its context. Its one write today is Send, which
answers a parked decision as the person from the phone's own browser, over the
HTTPS front, as the comment `jig send` writes, record included ([ADR-0019](../docs/adr/ADR-0019-the-dashboard-page-answers-as-the-person.md)). The
[priorities and overview design](priorities-and-overview.md#phone-unlock-and-browser-evidence)
and [ADR-0023](../docs/adr/ADR-0023-browser-actions-use-a-local-unlock.md) are the phone's design and its proof of presence. On top of
Send, they widen the phone's writes to every act the desktop page gets except
merging, after the physical-device probes pass, each with a confirmation of
exactly what will be sent. The phone keeps its token encrypted at rest under an
optional local unlock, on for a phone by default; with the unlock off, the token
is kept as Send's record keeps it. On the plain HTTP fallback the phone stays
read-only. The unlock shows the page that the person is at the device; it
proves nothing to the forge or the line. Every write is made by the person's
browser, never by the host. Copying text is not sending it. All supported acts
have visible buttons or links; no hover or keyboard shortcut is required.

**First run, using today's dashboard.** On the host, start
`jig dispatch dashboard` with `dashboard.listen` set to its private address
literal in the dispatch file, and leave token checking on. Join the same
private network on the phone, transfer the printed token-bearing URL by a
private channel, and open it in any browser. Treat that address as a
credential: it can remain in browser history, synced history and
screenshots; restarting the dashboard invalidates it. It exposes every
repository in that dashboard's state root, as
[the board's reader boundary](dispatch-board.md#who-reads-it) describes.
The foreground command stops with its terminal. For availability across
logout and reboot on Linux, install the dashboard's independent retry timer
with `jig dispatch dashboard --install --yes` and inspect it with `--status`;
`--access` explicitly prints its private URL. The
[dashboard availability contract](../plugin/README.md#the-dispatcher) names
the service-manager prerequisites and recovery checks. This private HTTP
fallback does not complete the phone's secure-context requirement.

**Recommended setup to build: private HTTPS.** A private-network front
provides an HTTPS (HTTP with transport encryption) address and authenticates
the reader before the dashboard sees the request. Tailscale Serve is the first
implementation; a reverse proxy with an identity provider is the browser
path without Tailscale or Orca. The
[phone-access guide](../plugin/phone-access.md) is the setup, with its
verification record. Setup must:

1. Install the Stage 1 dashboard retry timer before installing the front,
   using `jig dispatch dashboard --install --yes` on a supported Linux
   service manager. Check `--status` after a failure, logout, host reboot
   and installed-copy update. This uses the existing job machinery,
   independent of Stage 2, and leaves the dispatch timer unchanged.
   Stage 2's `jig install dashboard` later takes over the same availability
   contract rather than installing a second reader.
2. Establish the private route and certificate, then check from another
   device that authentication is required, the intended repositories alone
   are visible, and a forged identity header cannot widen that scope.
   Before the dashboard's scoped socket front exists, a dashboard front is
   owner-only and authenticates the owner itself; its loopback upstream
   may use `dashboard.require_token: false`. It must not trust viewer
   headers on that port or promise per-repository grants. When the front
   preserves its public `Host` header, add that hostname to
   `dashboard.allowed_hosts` as
   [the dashboard configuration](../plugin/CONFIGURATION.md#dashboard) requires;
   alternatively configure the upstream to send an allowed host. Do not
   widen the allowlist beyond the front names in use.
3. Print the token-free HTTPS address and a QR (quick response) code for
   that same address, with the address as text when scanning is unavailable.
   The code transfers an address, never grants access; no credential is
   embedded in it. A new share flag is not required by this design.
4. Open it on the phone in an ordinary browser, verify the host and read
   time, open a decision, copy its answer line and follow its issue link.
   Bookmark the address. Home-screen installation, where the browser
   supports it, is a convenience, not the access path.

The HTTPS page is a [secure context](../GLOSSARY.md), enabling the browser's
clipboard API where permission allows. It is also a prerequisite for a
service worker and later web push, neither of which this design ships.
A plain HTTP private-network address still supports reading, links and
manual copying; it loses secure-context APIs and cannot promise app
installation or push. An encrypted private network alone does not give
the browser a secure context. SSH forwarding to a browser's own loopback
address remains an alternative for a person with an SSH client; phone
access must work without one.

A resident reader cannot make an off host reachable. A phone connected to
that host's front gets a connection error; an already open page marks its
facts stale and offers Retry. It cannot notify while closed. A watcher
outside the host remains ADR-0013's reopening condition, not a hidden
requirement of the install.

**Phone acceptance.** At 390 × 844 and 320 × 568 CSS pixels, every supported
view and an opened decision work without horizontal page scrolling. Touch
targets are at least 44 × 44 CSS pixels; long commands wrap or scroll within
their copy field. Browser suites use touch input with hover absent and
cover navigation, folded alternatives, links, successful and refused
clipboard access, stale reads, a failed host and reconnecting after the
phone resumes. The key bar is absent and no action depends on it. A phone
opens a card by a tap on its chevron or its own space, where every link
and Copy inside keeps its 44-pixel target and so wins the tap; a scroll
over a card never opens it, and a work identity's popover opens by a tap
on its icon.

The page's size in bytes is not a phone constraint; how soon the phone
shows the page is. Before the first Stage 1 view implementation, measure
first paint at phone width, with a cold cache and a named network profile.
Record the measurement and set the first-paint ceiling in an acceptance
fixture before that implementation begins; every view implementation must
fail its browser checks above it. No phone chat bundle is loaded.
Data is budgeted separately:
History reads at most 100 rows per page and decision details load on open.
An unset first-paint ceiling is an unmet acceptance check, not an unlimited
budget.

**Access probes, before stage 2 is planned.** A throwaway loopback page
must open in Orca's phone app through a paired host, with its origin and
copy behavior recorded; `orca terminal switch` must also be checked from
the host to the paired laptop. Separately, Serve must reach the protected
Unix socket and supply the identity and capability headers while removing
client-supplied copies. Record denied readers as well as the owner case.
Neither path is needed to use the ordinary browser fallback.

Probe status on 2026-11-09: the installed Serve CLI advertises Unix socket
upstreams and `--accept-app-caps`; this establishes CLI support only. The
host already has active Serve routes, so no route was changed for this
check. End-to-end socket/header behavior and the paired-phone and terminal
checks remain unverified. Stage 2 planning waits on those results under
[the phone-access issue](https://github.com/jig-harness/jig/issues/688).
A failed paired-phone probe leaves the ordinary browser path required; a
failed socket probe requires a revised front design before stage 2, rather
than silently making phone support optional.

### A front on a private network

A *front* ([private-network front](../GLOSSARY.md)) is the recommended layer
that publishes the loopback dashboard to a private network, with a certificate
and the viewer's identity. Tailscale Serve is its first implementation; a
reverse proxy with an identity provider, or an SSH tunnel, does the job
without Tailscale. Local browser readers need no front; phone
access has the explicit fallback above. This is checked
against
[Tailscale's Serve documentation](https://tailscale.com/kb/1312/serve) and
its 1.104 command line, not yet with the dashboard.

- **A real HTTPS address for the phone.**
  `sudo tailscale serve --bg --https=443 unix:/run/jig-dashboard/front.sock`
  publishes the host's dashboard at `https://<host>.<tailnet>.ts.net`, on the
  tailnet (the private network Tailscale runs), with a certificate
  Tailscale obtains.
  The page is then a secure context, one a browser trusts with passkeys,
  the clipboard and, with the required browser support and page assets,
  installing the page on a phone and later web push, which
  a plain tailnet address over HTTP is not. The tailnet decides who
  reaches the dashboard, so no Jig token is needed. The machine's name lands in
  public certificate logs.
- **A socket only the front reaches.** The machine's service manager
  creates the socket at install, owned by root at mode `0600` in a folder
  only root writes, and hands it to the dashboard's service, which runs as the
  person. Tailscale's daemon, running as root, reaches it; no process of
  the person's does, which is why installing it needs root. The dashboard trusts
  the identity headers on that socket alone. On its loopback port it
  ignores them: every request there is the machine's own person and sees
  the owner's view, which a header neither narrows nor widens. A serve that
  targets the loopback port would show every viewer the owner's view, so
  `jig doctor dashboard` fails on it.
- **Who is looking.** Serve adds `Tailscale-User-Login` to each request and
  strips any copy a client sent; `hello` names that viewer, with
  `tailscale-serve` as its proof. The host's owner is the login that owns
  the host's node in `tailscale status --json`. A tagged device, which the
  tailnet's policy names by a tag (as servers usually are) rather than by a
  person's login, sends no login, so a request from one sees nothing. A
  host that is itself tagged has no owner, so there every viewer needs a
  grant.
- **What each person may see.** A grant in the tailnet's policy carries an
  app capability under `jig-harness.dev/cap/dashboard`, such as
  `{owners: ["org-a"]}`. Serve with `--accept-app-caps` forwards it as
  `Tailscale-App-Capabilities` (Tailscale 1.92 or later), and it becomes
  the viewer's scope per repository. Without a grant only the host's owner
  sees anything. Scope ships with the first front because a front exists
  to let a person other than the owner read, and the grant carries scope
  with no account in Jig. An owner-only front would leave out the filter
  and its tests, `--accept-app-caps`, doctor's listing of the logins grants
  name, the 5-minute end of a stream through a front and the risk of a
  wrong grant, and no reader other than the owner is named yet.
- **Scope is applied in one place.** The server filters every answer and
  every notice by the viewer's scope before it leaves: `work.list`,
  `work.get`, `inbox`, `log.rows`, `host.list`, `receipt.get` and the keys
  `changes` names alike. A viewer other than the owner gets the public
  facts of the repositories the scope names, never a fleet or machine fact
  (an account, a wall, a workspace, a terminal, a path) and never a
  receipt, which are the owner's. A test of each call and of the stream
  holds it, and another that the stream ends at its 5 minutes.
- **A grant shows what the owner can read.** A host's dashboard reads every
  repository with the owner's forge login, or the read-only token the user
  file names, so a grant shows its viewer what the owner reads in the
  repositories it names. The grant is the tailnet's
  policy, written by whoever administers the tailnet; `jig doctor dashboard`
  lists each login the grants name with the repositories it would see, so
  a wrong grant can be seen. Jig cannot check a viewer's own forge access,
  since tying a tailnet login to a forge login would need accounts Jig
  declines to keep, so a wrongly written grant shows its viewer what the
  owner reads in the repositories it names until someone reads doctor's
  listing; that risk is accepted, since the grant is the tailnet
  administrator's act and doctor shows it. A front's viewer only reads: the
  chat runs on the laptop alone.
- **Laptop to hub.** A laptop's dashboard reaches the hub through the
  hub's front, named by the person's tailnet login like any viewer
  ([The source feed](#the-source-feed-from-a-host-to-a-dashboard)). A hub
  on a tagged server has no owner, so a person who runs the fleet is
  named by a grant carrying `{fleet: true}` beside the scope, under the
  same app capability. `fleet` is the hub's owner view: receipts,
  accounts, walls, workspaces, terminals and paths of every host whose
  repositories the scope names, so `receipt.get` and the paths the
  workspace opening needs reach a laptop through the front. A host
  enrolled for more repositories than the viewer's scope names is shown
  whole to a `fleet` viewer only when the scope covers every repository the
  host enrolled with; otherwise the host's combined receipts, workspaces
  and paths are withheld and only the facts of the repositories in the
  scope are returned. Without `fleet` a viewer gets public facts only, as
  above.
- **It does not unblock writes.** Tailscale says who is looking, not whose
  forge login writes. Every write is the person's browser acting with the
  person's own token (Send, [When the dashboard writes](#when-the-dashboard-writes),
  and the acts [ADR-0023](../docs/adr/ADR-0023-browser-actions-use-a-local-unlock.md) adds); no write goes through the host.
- **Derived, not declared.** `jig doctor dashboard` reads `tailscale serve status
  --json` and fails on Tailscale Funnel, which publishes to the open
  internet; on `--tcp` mode, which passes the encrypted connection through
  with no identity; and on a serve that targets the dashboard's loopback port.
  Serving a Unix socket needs root, so the serve command runs with root,
  and `jig install dashboard --front tailscale` prints both commands, the
  socket's install and the serve command, for a person with root.

### The size it is built for, and its deadlines

Per hub that a dashboard reads, 5 hosts. Per host, the size the board is built for
([dispatch-board.md § The size it is built for](dispatch-board.md#the-size-it-is-built-for)):
10 repositories, with 100 open pull requests in each. Per dashboard, 10 pages
open at once, on the person's own devices and those of the people a front
names. The outcome log grows by one row per ended launch, and nothing
removes a row. The fixtures of the dashboard's tests are built at that size, and
a test fails a view that answers slower than its target:

- **A view drawn from the line** (Merge, Needs you, Running, Queue,
  Hosts) answers within 1 second, since it folds records read on its own
  machine or already held from the hub, and makes no forge or hub call.
- **An opened Work card** shows what the line holds at once and its thread
  within 5 seconds. It reads one thread per address of the piece of work,
  4 at a time, each read conditional. A thread read that misses the target
  shows what the line holds and "still reading" with the time it started.
- **History** reads one page of 100 rows within a time window, the
  dashboard's default one, through the log's indexes by time and by
  repository and target, so a filtered read stays under a second at a year
  of rows.
- **The page a phone loads** is the read views alone, with no chat bundle.
  Its first paint must meet the measured ceiling in
  [Phone acceptance](#phone-scope-and-access), at both phone widths.

The outcome log's row count at a year is set from what stage 1 measures.
The phone page's first-paint ceiling is fixed by stage 1's measurement and
acceptance fixture before its view implementation lands.
The unhealthy
values for memory, streams, reconnects and the write-ahead log are set by
stage 2 from its server's own figures, and from then `jig doctor dashboard`
fails past each. The operator's cost per turn and per day, and the
ceilings' defaults, are set by stage 3 from the turns its tests measure.

Its deadlines keep one slow call or source from holding the rest, and its
own figures say when it is slow:

- **Every call ends at its deadline.** The connection to the hub opens
  within 10 seconds and its stream carries a heartbeat every 15, so a hub
  that stops answering shows unreachable within about 45 seconds. Each
  feed call ends within 10 seconds, each forge read within
  15, `jig send --dry-run` within 30 and an operator turn within 2 minutes.
  A source that fails is tried again after 5 seconds, then after twice the
  last wait, up to 5 minutes, each wait lengthened by up to a fifth at
  random.
- **One source never holds the page.** A request answers at once from what
  the dashboard holds of each source. A source that stopped answering shows its
  work as of its last answer, marked stale with that time, and every other
  source's work is unchanged. A test hangs one source and finds every view
  still within its target.
- **The dashboard's own figures.** `jig dashboard status` prints each view's last and
  slowest answer time of the last 100, what the dashboard spent against each
  forge and tracker budget in the last hour, the operator's tokens of the
  day, its open streams, its reconnects to the hub and its resident
  memory. `jig doctor dashboard` fails when
  a view's slowest answer is past twice its target, or when a tick skipped
  its board read in an hour the dashboard read.

### Install and upgrade

- **`dashboard` is a component** of the `jig` command beside `dispatch` and `gc`
  ([plugin/README.md](../plugin/README.md#the-jig-command)), with
  `install`, `uninstall`, `status` and `doctor`. Its job is of a new
  `resident` kind: on systemd a simple service restarted on failure but not
  on exit `2`, with a start limit, and lingering (so it runs with nobody
  logged in) checked at install; on launchd `KeepAlive` with a throttle.
  Cron is refused with "run `jig dashboard` by hand"; Windows is out of scope, as
  for every installed job.
- **The dashboard never upgrades itself.** The launcher's resident mode has no
  deadline, resolves the installed copy every minute and restarts the dashboard
  when it is new, so the timers stay the only upgraders. A restart drops
  every stream and source: pages reconnect and get `reset`, since their
  cursors lived in the dashboard's memory, and each source is opened again after
  a random wait of up to 30 seconds, so a laptop reading several hosts that
  upgraded together does not reopen them all at once. A snapshot is the
  newest line plus each live drive's ledger and each pickup's progress
  record, so a reset costs one snapshot per host, about 1 MiB at the size
  it is built for.
- **It runs with what the dispatcher resolves**: the dispatcher job's
  `PATH` and the forge command line's configuration, so both resolve the
  same Jig, and none of the rest of the dispatcher's environment. A host's
  dashboard, whose server never writes, reads the forge with a read-only token for the
  repositories its dispatch file lists (on GitHub, a fine-grained token)
  when the user file names one (`dashboard.forge_read_token`, a path), and
  otherwise with the dispatcher's login, which `jig doctor dashboard` reports as
  a warning. `doctor` flags a mismatch, and any variable the dashboard was given
  and does not read.
- **It never migrates a database.** Every read opens read-only, the Hosts
  view shows `source-too-new` or `source-too-old`, and a test fails if the
  dashboard imports an open that migrates.
- **An isolated host stays supported.** A dashboard run as a service user with no
  network and a copy of the database shows the views from the line alone,
  and threads as not read. That copy is the dashboard's snapshot
  (`jig dispatch dashboard --snapshot`), holding the rows of the tables the
  page reads and of the two an opener checks, and the dashboard reads it in place, read-only, so its
  memory does not grow with the database. It is written owner-only, and the
  deployment grants its dashboard's user access to it on the file.
- **The Orca plugin installs from released copies**: on laptops from a
  Jig-owned Orca catalog of pinned releases, which Orca keeps current (Orca
  has no command-line install verb); on a host as an immutable folder per
  version, staged by `jig` and dev-loaded. The catalog is how the plugin's
  own releases reach Orca, not a channel for the dashboard: the plugin already
  ships from its own repository, and its release step adds each release to
  the catalog, while the dashboard's page ships with Jig alone, at one version.
  Dev-loading on laptops too would leave each one on the version a person
  last loaded. A version asking for new access is reported as "Orca plugin
  update needs review", never approved by `jig`; `doctor` fails when a
  dev-loaded and a catalog copy run at once. Jig's maintainers keep the
  catalog in the plugin's release step, and it lists only tagged releases a
  person merged; Jig adds no signing beyond what Orca checks when it
  installs, a risk accepted for that reason. The plugin stays worth
  keeping for the launch guard, the wake-up and the status bar, which the
  dashboard does not replace.

### Closing a way in

Each way in is closed where it is granted, and the dashboard mints no credential
of its own (its read-only token is one the person issues and revokes on
the forge), so it notices at its next read:

- **A laptop**: remove its person's grant at the hub's front, as for any
  front's viewer below. Its next request is refused, and its Hosts view
  says refused.
- **A front's viewer**: remove the grant from the tailnet's policy, or the
  login or device from the tailnet. Serve sends the capability with each
  request, so the next request sees the narrower scope. The dashboard ends a
  `changes` stream through a front 5 minutes after it opened, and the page
  reconnects with a new request, which carries the viewer's current grant,
  so a narrowed grant takes effect within 5 minutes.
- **The forge login a dashboard reads with**: revoke it on the forge and replace
  it in the file `dashboard.forge_read_token` names or, without one, in the forge
  command line's configuration, which the dashboard's job copies from the
  dispatcher's with its `PATH` and nothing else. The dashboard's next read fails,
  its cards say not read, and `jig doctor dashboard` names the failure.
- **The operator's account**: sign it out of the runner's configuration
  directory, or revoke its key. The next turn fails with its reason, and
  the rest of the dashboard is unchanged.
- **A host that may be compromised**: revoke it at the hub
  (`jig hub revoke <host>`), which drops its reports from the feed. Until
  then its records show as that host's and are acted on by nothing on the
  laptop.

### A reader, not a daemon

[ADR-0013](../docs/adr/ADR-0013-records-not-a-daemon.md) keeps Jig's
components on records with no resident coordinator. The dashboard coordinates
nothing: it holds no request, no component reads from it, and the line
never waits on it, so stopping it changes nothing the line does. Where it
is resident, it is the dispatcher's own dashboard with more views, so Jig
still has one kind of listening server, on loopback or on a socket only a front reaches. This
design adds a condition for reopening ADR-0013: a second person who acts
through a host's dashboard, or who needs a scope Jig itself keeps rather than one
a front's grant carries.

[ADR-0012](../docs/adr/ADR-0012-failures-as-values.md) reopens its choice
of programming model when Jig holds a resident process with real
concurrency, and the dashboard stays below that line. A request reads its
records in one short read transaction and closes it before it folds them
with forge facts, so no forge, tracker or hub call is awaited inside one,
and a `changes` stream holds its cursor between notices, not a
transaction. A test serves the page through a tick and finds the tick's
checkpoint of the write-ahead log completes, and `jig doctor dashboard` reports
that log's size. The hub is one HTTPS connection whose answers the
dashboard parses; an operator turn is a child process it only pipes; each
call and child ends at its deadline. Its only shared state is the cursors and, from stage 3, the plans
it issued and each thread's conversation, both settled on the file system,
not in the dashboard's memory. One turn or commit runs at a time per thread,
under a lock file per thread: a turn or commit from a second page waits
for the lock within its own deadline, and is refused with "a turn is
running" if the lock is not free by then. The thread's token count is
updated inside that lock. The day's allowance is the one state threads
share: it is reserved and settled under a lock of its own
([The operator chat](#the-operator-chat)), so two turns on different threads
cannot each admit what only one fits. A plan's states sit in its file
([The operator chat](#the-operator-chat)), so a commit that finds one
reserved or sent after a crash reconciles it with the target before it
writes. No request cancels another's work, and no two requests
write the same state at once, each file being written under its own lock. A step that needs either, such as a turn
that outlives its request, crosses the line, and ADR-0012 is reopened
before that step is built.

### Where it lives

`jig dashboard` is `plugin/dashboard/`, registered in `plugin/jig.ts`: `jig dashboard` serves
the page on loopback and prints its address. The page grows from today's
(`plugin/dispatch/dashboard-page/`), and from stage 2
`jig dispatch dashboard` starts the same server, read-only, on loopback.
The fold library is in `plugin/shared/`, for the dispatcher, `ask` and the
dashboard alike. `pickup-progress` and `operator-conversation` are registered records
on the machine medium.

The configuration it adds, each documented in `plugin/CONFIGURATION.md` by
the step that adds it: `dashboard.hub`, `dashboard.operator_account` and
`dashboard.forge_read_token`, the hub a laptop's dashboard reads, the runner's
configuration directory and the path of a host dashboard's read-only forge
token, in the user file (`$JIG_HOME/jig.yaml`) only;
`dashboard.operator_turn_tokens`, `dashboard.operator_thread_tokens` and
`dashboard.operator_day_tokens`, the token ceilings of a turn, of a thread and of
a day's turns, in the same file, with defaults stage 3 sets from the turns
its tests measure; and `dashboard.operator_reads` in a
repository's `.config/jig.yaml`, on unless set to `false`. The capability
`jig-harness.dev/cap/dashboard` lives in the tailnet's policy, not in Jig.

### Toward a shared control plane

The [hub](../GLOSSARY.md), the [shared control plane](../GLOSSARY.md) for
many dispatchers, has a design of its own
([control-plane.md](control-plane.md), item 49). For this page it is one
more source: it serves the source feed of every enrolled host, so a
dashboard that names it shows every host with no change to the page or to
a host's records. Nothing in this design is built for it alone.

## Build order

One pull request per step, each shippable alone, so a stage's size is its
list of steps.

**What decides stages 2 and 3.** This design commits to stage 1. Stages 2
and 3 are planned in detail, and built or not, by the person who asked for
the dashboard, after stage 1 has been in use for four weeks. That person decides
from the waiting loss measured since stage 1 shipped (its step 3 records it)
against item 36's baseline, and from a list of what they still
pieced together outside the page in those weeks, from terminals and the
forge. The call and its reason are recorded in the plan item, and the parts
of this design for a stage not built are dropped. No figure of the loss
decides it, because the later stages answer more than the waiting loss:
where a piece of work stands across machines, and what a person still
pieces together. Jig's own maintainers are the first team in the setup the
dashboard serves, a host that dispatches while people work from their own
machines; no second team is named yet, which is why the gate exists, and
whether that first team's need alone is reason enough to build a stage is
part of the call and its reason. Item 36's measurement of the waiting loss
is a baseline for stage 1, not a gate: the board is what a person asked
for, so its placement, the design round and the Running and Queue views are built
whatever the counts show.

**Stage 1: the per-pull-request status, on the dashboard that exists.** It
is most of what a person asks to see, every later stage needs it, and using
it shows what the later stages must add. It adds no server, no write route
and no chat. Steps 1, 2, 6 and 7 can start at once; 3 needs 1 and 2; the
phone measurement and acceptance fixture follows 3 and precedes 5; 5 needs
that fixture; 8 needs 3, 6 and 7; 9 needs 8's fixtures; 10 needs 9.

1. **Rounds and resolved parks in the drive ledger**, under its current
   version, with the oldest receipts cut first as the ledger nears its
   65,536-byte cap; count-based retention keeps a fresh receipt batch whole,
   while byte-limit trimming can retain only part of it or none of it. A reader
   takes a missing field as unknown, never as zero rounds, and the previous
   release's takeover keeps the drive running.
2. **The Orca plugin reads any line whose `minReader` it meets**, ignoring
   fields it does not know, and otherwise says to update the plugin.
3. **The board read, with the marks**: item 36's step 2
   ([its build order](dispatch-board.md#build-order)) with the round, the
   threads by bot and not a bot, and the CI hold, which reads "held: not
   built at this head" until step 8 keeps each card's history.
4. **Phone measurement and acceptance fixture**: before any Stage 1 view
   implementation, measure first paint at both phone widths with a cold
   cache and named network profile. Record the resulting first-paint
   ceiling; an unset ceiling fails acceptance.
5. **Ready to merge on today's dashboard**: item 36's step 3 with the marks,
   its server opening every database read-only, so serving the page leaves
   a database one schema behind unchanged byte for byte.
6. **The line refreshed from one repository's tick**, with `runId`,
   `readAt` and `minReader`, a stopped timer still shown overdue.
7. **A pickup's progress before its pull request**: the record, its script
   and calls, its `jig gc` kind, and the tick's and `jig ask pickup@`'s
   reads of it.
8. **Every card on the board**: item 36's step 4, with Picking up fed by
   step 7 and the CI hold naming the last head a tick saw built.
9. **The dashboard's design round**, in place of item 36's step 5: one brief from
   [`design-brief-builder`](../plugin/skills/design-brief-builder/SKILL.md),
   from the fixtures of steps 3 to 8, for the whole dashboard with the chat,
   starting from item 44's five views and their keys
   ([§ A piece of work, and its views](#a-piece-of-work-and-its-views)): Merge,
   Needs you, Running, Queue and History, the Work page with its thread,
   and the plan and decision cards, at desktop, Orca's browser pane and phone
   width, light and dark. It keeps item 36's scenarios and adds a park with
   three decisions, a thread from pickup to follow-up, a CI hold beside a
   broken build, a batch of five items mid-pickup, a silent host and a
   laptop reading two hosts through a hub. It draws stage 3's cards and the chat now,
   because one round is one person's session and the layout (where the
   cards sit at phone width and chat sits on desktop) is what a second
   round would redo; if a later proof mechanism changes what a write asks for,
   a card is redrawn inside that layout. The earlier round forbade any control that looks like a
   write, so the cards that write are drawn as stage 3. The round itself is
   a person's; it lands under [`prototypes/`](prototypes/rubric.md) with
   its scorecard.
10. **The Running, Queue and Work views** as the round designed them, item 36's step
   6 among them, with the Help view explaining the columns, the Ready
   conditions, the marks and what `only_labeled` leaves out. This Work view
   is one pull request or one item: its rounds with their times, checks,
   the CI hold, answered parks and the follow-up, from the line and the
   ledger. The fold of a piece of work's addresses into one page and one
   thread arrives with stage 2's step 1.

**Phone access alongside stage 1.** The supported view subset is part of
steps 5, 9 and 10; its phone budgets are set by step 4 before implementation.
Once this design and its access probes
settle the contracts, file separate implementation items under the dashboard epic
for URL/QR sharing, the resident dashboard install and secure-context front
guidance. They must not wait on the decision to build stages 2 and 3; the
existing owner-only dashboard can support them without the later stages' protocols.

**Stage 2: each piece of work across machines.** Before it is planned, the
[access probes](#phone-scope-and-access) have recorded results. The paired
Orca path is an added convenience; the ordinary phone browser path remains
a requirement whatever that result.

1. `jig ask`'s thread additions, the fold by aliases with its rule for
   joins, and the thread list.
2. `jig send --json` with `--expect`.
3. The `jig dashboard` server: the views API with its checks of the address, the
   origin and the content security policy, the source feed over
   the hub's source feed where the user file names a hub, and the fold
   library. Showing several hosts waits for the hub's stage 3
   ([control-plane.md § Build order](control-plane.md#build-order)).
4. The views the server adds to stage 1's: Needs you across every source,
   derived by `jig ask --waiting`, Hosts, and History by piece of work.
5. The `resident` job kind and `jig install dashboard`, with
   `jig dispatch dashboard` starting the dashboard's server on loopback.
6. The private-network front: the socket the service manager hands the
   dashboard, the scope filter on every call and notice, and `jig doctor dashboard`'s
   checks of Tailscale Serve. With it, `jig dispatch dashboard` drops the
   private-address bind (`dashboard.listen`) and the token in its URL, and
   a dispatch file that still sets `dashboard.listen` gets a warning naming
   the front.
7. The Orca plugin's "Open the dashboard", and opening a workspace from a card,
   for Orca and for Herdr; the panel's inbox read through
   `jig ask --waiting --json`.
8. The Orca catalog and the host's staged install.
9. A link from each notice to its Needs you card.

**Stage 3: the chat, and host writes once a separate identity or attested
proof separates a person's write from a pass's.** Steps 2 and 3 need none of
that. Step 1 waits for that separation (recorded as an accepted shared-login
risk in
[MECHANISMS.md](../plugin/MECHANISMS.md#where-the-boundary-rests-on-instructions))
and commits the plans step 2 renders; until it is built, a plan card offers
its command to copy.

1. Proof that a person is present, `commit` with the plan's durable states,
   its file's `jig gc` kind and the plan id beside its record,
   and the merge button with the pinned command. An answer to a parked
   decision is not a commit: it goes by the page's Send.
2. The runner interface, Claude Code's runner and the dashboard's tool server,
   with its token ceilings and its lock per thread, and `plan`: read-only,
   rendered by the server from `jig send --dry-run --json`, offering the
   command to copy.
3. The assistant-ui chat, the `operator-conversation` record and its `jig gc`
   kind.

**The hub, apart**: the shared control plane follows its own build order
([control-plane.md § Build order](control-plane.md#build-order)), which
starts with seams in the dispatcher that these stages do not need.

## Left out

- **A merge button outside the Orca panel, until stage 3's proof of
  presence.** The page gives the link and the
  [pinned merge command](dispatch-board.md#the-merge-command); the panel's
  button runs that command as the person, with no route into a host.
- **A forwarded dashboard per host, or the forge's own views, in place of
  stages 2 and 3.** Forwarding a host's dashboard over SSH (`ssh -L`) is
  how a laptop reads stage 1's page; it shows one host per tab and joins
  nothing across machines. The
  forge's pull request and notification views show no pickup, no framed
  decision and nothing the dispatcher read. Whether that is enough is what
  stage 1 in use shows, and stages 2 and 3 are built only if it is not.
- **A watcher for a host that stopped.** Telling a person that a host
  stopped, when nothing of theirs is running, needs a watcher outside the
  host, which is one of ADR-0013's conditions for reopening. Until then a
  laptop's Needs you view says so while its dashboard runs.
- **Free text to a running session.** The dashboard composes no prompt for a
  session, as `jig send` does not; a person who wants to talk to one opens
  its workspace.
- **A mailbox directive to a driver on another machine.** The mailbox
  belongs to one working tree; stopping a drive elsewhere stays that
  machine's act.
- **A wake on the page.** A page that starts a tick is a route into the
  host; a commit's notice says how its effect arrives instead.
- **A thread store held by the dashboard.** Threads are derived from records at
  each read; the conversation record is all the dashboard keeps, and nothing
  reads it as a thread.
- **The dashboard inside the Orca plugin.** A panel has no network, so it would
  mean bundling Jig's page into the plugin's repository: a second release
  channel for the page, version skew, and the dashboard's main surface tied to
  Orca.
- **A tailnet address with a token per device as the way in.** It needs
  pairing, rotation and revocation, and every token holder sees every
  repository the host dispatches, across organizations.
- **Funnel.** A front publishes the dashboard to a private network only.
- **The shared control plane itself.** It has a design of its own
  ([control-plane.md](control-plane.md)).

## Review

Critiqued on 2026-11-06 by reviewers with fresh context: the red-team
skill's personas (a critical chief technology officer, a security auditor,
a performance engineer and a cost optimizer), each in a new session that
saw only its brief and this design, read as an architecture document; and
a consistency review that read it beside the designs and decision records
it amends. Each read the draft in the working tree on commit `2b5b8991`,
written before the design's first commit, which no commit holds; the
red-team's report names the SHA-256 of the draft it read, which begins
`3de973889674`. Each finding was then checked against `6ac1ec5c`, the
design's first commit. The reports are in the pull request that adds this
design.
