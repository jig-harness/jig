# The plan

Jig's open work in priority order, in the detail the people building it
need: what each item builds, what it waits on, and when it is done. The
public [roadmap](../ROADMAP.md) carries the same items under the same
numbers, a few sentences each, for teams that use Jig; an item only Jig's
maintainers need (an internal refactor, Jig's own tooling) is on this page
alone. `bun run gates` checks that every roadmap item is here, in the same
group and order. A session picking up Jig work starts here.

This page lists open work only. When an item is finished it leaves this page,
and the roadmap when it is listed there, in the same pull request: what changed is recorded in
[CHANGELOG.md](../CHANGELOG.md), and how things work now is documented where
they live (module READMEs, the [plugin](../plugin/README.md),
[CONFIGURATION.md](../plugin/CONFIGURATION.md)). Items too large to describe
here have a design in this folder ([README.md](README.md)).

## Now

Now is the line that runs with nobody watching: a team's pull requests
driven to merge-ready while a person keeps every decision that is theirs.
First what keeps the line from stranding work, then one place to see and
steer it with the related work and its correspondence together,
then Orca, the dispatcher's first session runtime, then the accounts and agent
programs a dispatched run may use.

### 33. The dispatcher: a tick that starts the execution line's stages

Every stage of the execution line starts only when a person types it: an
assigned item waits for someone to open a `do-item` session, a drive
stopped by a usage limit or an answered park waits for someone to re-arm
it, a converged pull request that its base later conflicts waits for
someone to notice, a merge waits for someone to run its follow-up. Nothing watches the
tracker or the pull requests for the next thing to start, so with nobody at
the keyboard the line stops at the first stage boundary.
[design/dark-factory-dispatch.md](dark-factory-dispatch.md) has how it
works on `main`'s release: `jig dispatch` in `plugin/dispatch/`, a tick on a timer
`jig dispatch install` writes, which keeps what it did in one SQLite
database and nothing in memory between runs, reads the items assigned to the repository's
factory identity in a dispatch state (through a new tracker-interface read,
`assignedIssues(identity, states)`, and `assignedBy(key)` for who made the assignment, beside the unchanged pool query), the drive ledger on each
pull request and the session runtime's list of running sessions; it
reports every stage it would start with its evidence, and with `--apply`
starts each one through a session runtime interface whose first
implementation is Orca
([ADR-0011](../docs/adr/ADR-0011-the-dispatcher-targets-orca-first.md)),
within a cap per account, round-robin among the accounts without a usage
wall, binding a headless pass to its account through the Orca profile's
configuration directory. Each launch leaves a launch record that brings the
stage's answer back to the next tick, and a merged pull request's
follow-up is guarded by a marker comment on it. A stop only a person can
settle (a park, a drive stopped on a failure, a stalled pickup) is notified
once. It never merges, answers a park, re-arms a drive a person stopped,
stops a driver that is making progress or passes a flag reserved for a
person, and writes a receipt per tick. It takes over only a silent driver:
one a launch started, on this machine or another host; one no launch
started that ran on this host and whose run the host's drive database shows
ended; or one no launch started whose holder the clone's drive doctor reads
dead or wedged. Machine values in `~/.jig/dispatch.yaml`, a repository's
in a `dispatch` section of `.config/jig.yaml`. Built in the design's order:
the report, then re-arms within account caps with the timer, then pickups,
then follow-ups and notifications, then control: a permanent outcome
log, one row per ended launch with an outcome class from a
closed list, a dashboard that filters it (`main`'s release `jig dispatch dashboard`, no
report files, which grows into item 42's dashboard and keeps its command),
drift from each stage's expectation reported and notified
but never acted on, each recurring class recorded once a week as a
reflection finding about the dispatcher, and one
mechanical nudge (`steer`, "continue" after a usage limit resets) with no
open-ended prompt, then the re-drive of a converged pull request the
forge reports conflicting or whose head moved after the drive verified
it, then Codex accounts admitted beside Claude Code's, the account's
vendor choosing the agent a session runs in, then the pull requests that
touch a change area the catalog marks `serialize: true` driven one at a
time, the one closest to merge first and the rest held, with the conflict
history report proposing which areas to mark; the re-arm step waits on the drive
running in a session of its own, and the pickups start as headless
`do-item` passes for the [people the host serves](../plugin/README.md#the-dispatcher).
A park's notification carries the park's framed
decision.

What is open is checking it on a live host. Done when, on a host running
Orca, an item assigned to the factory
identity gets one workspace and one `do-item` session within one interval,
a drive stopped on one account's usage limit is re-armed on another account
by the next tick, a merged pull request gets one follow-up session, a park
reaches a person's phone and its answer on the pull request re-arms the
drive, every launch, refusal and notification is in the tick's
receipts, every ended launch has a row with its outcome class in the
outcome log, `main`'s release `jig dispatch dashboard` filtered to yesterday shows only
yesterday's rows, a drive whose open threads rise across rounds is
reported as drifting and notified once, a session waiting after its
account's wall reopened gets exactly one "continue" nudge, a converged pull
request that now conflicts with its base or whose head moved past the one
the drive verified is re-armed once, one still at the verified head and
mergeable is left alone, and one whose mergeability the forge is still
computing is reported unplaced with no launch, a drive stopped on a Claude
account's wall is re-armed on a Codex account with `CODEX_HOME` bound and
the Claude variables absent, on a host that set `drive.codex_bypass`, and an
account of a vendor with no documented
pass command is reported and never launched, a Codex pass that outruns a
positive `DRIVE_PR_PASS_TIMEOUT` is terminated, and a Codex account is
reported and never launched while that deadline is `0` or on a host without
that setting, and on a
consumer repository three pull requests that touch one serialized area
over a night are re-driven one at a time, the held ones carrying the
`held` label until each leads.

Also open: the plan for the refresh's [cadences](dark-factory-dispatch.md#refresh-cadences)
(a local loop, a change probe for each service, the timer sweep as the
reconcile), steps 13, 14 and 17 to 20 of the design's build order, which
wait for a person's review before any step is filed.

### 56. The epic planner: every epic planned, and its plan kept current

An epic's children run in parallel only when the epic carries an
execution plan, the block the pickup and the dispatcher read. `/jig:plan-epic`
writes it, through the tracker interface, each dependency recorded as a
native relation first
([ADR-0015](../docs/adr/ADR-0015-relationships-live-in-the-tracker.md)) and
plans parallel by default.
[design/epic-planner.md](epic-planner.md) has the design and the build
order. What is still to build, one pull request per step:

- **Filing hands its epic to the planner**: `/jig:file-issue`'s split ends
  with a plan run on the epic.
- **Relation statements**: the holds and order a view renders, computed by
  the planner.
- **Footprints**: each step's expected paths, written where overlap-aware
  admission keeps them.
- **The doctrine**: M6 states an acceptance stage, a plan's claims checked
  against the code before building, and the execution plan as an
  invariant, with templates, the block's schema and audit criteria.

Done when one real epic is planned and then picked up on the plugin on
GitHub Issues and on Linear, the Jira adapter's recorded answers pass the
same tests, every dependency is a native relation, and
its children start in parallel where nothing orders them; a child added
after the plan is either added by the next run or reported, never left
waiting unseen; the consumer's copy is gone; and a re-audit of Jig scores
M6's new criteria.

### 61. Epic delivery: acceptance review, finished-but-open trigger, and line-steering

An epic can be planned (`/jig:plan-epic`) and its children delivered through
the line, but nothing verifies the finished epic against its designed scope or
steers one epic from planning to closure. [design/epic-delivery.md](epic-delivery.md)
has the design and build order. Wave 1 ships the acceptance stage:
write-permission-checked and `editedAt`-safe verdict reads with a deterministic
child watermark (`epic-acceptance-meta`), where an invalid newest verdict
blocks reliance on every older one; `/jig:accept-epic`; verdict-backed
`epic-sweep.ts --settle-followups` (tail extraction for
`ACCEPT-WITH-FOLLOWUPS`, never closing) and `--close-accepted` (closing only a
clean `ACCEPT`); tightening `reconcile_parent_status.ts` and `/jig:do-item`
Step 5a so child counts alone or `ACCEPT-WITH-FOLLOWUPS` never close an epic
and `ACCEPT` closures route through `epic-sweep.ts --close-accepted`; and
teaching `jig dispatch` (owner host) to detect finished-but-open and tail-only
epics across all open/parked states, launch `epic-accept` under `ADR-0021`
bounds and a shared tracker claim with exit settlement, crash lease expiry and
request consumption recorded in the claim before launch, and surface framed
needs for human-confirmed closure, follow-up settlement or `REJECT` gap
approval (plus `jig send ... accept` for explicit re-runs). Wave 2 adds
bounded read-only `jig ask --epic <KEY>`, extracts `plugin/shared/notebook.ts`,
widens `/jig:operator`'s standing grant with mutually exclusive epic
ownership, and ships line-steering `/jig:do-epic` with clean local degradation
when no dispatcher runs. Opt-in deterministic `epic-close` waits for
separate pass credentials or attested human confirmation (the shared-login
risk recorded in
[MECHANISMS.md](../plugin/MECHANISMS.md#where-the-boundary-rests-on-instructions)).

Done when a finished-but-open or tail-only epic on an owner dispatch host
triggers one `/jig:accept-epic` pass per watermark, a clean `ACCEPT` surfaces
a framed human close need (closing via `epic-sweep.ts --close-accepted`),
`ACCEPT-WITH-FOLLOWUPS` surfaces a framed need to settle its tails and
status-page cleanup and closes only on a fresh clean `ACCEPT`, an invalid
newest verdict blocks closure, `REJECT` blocks closure and proposes gap
sub-issues without looping until the watermark moves or a person runs
`jig send ... accept`, `jig ask --epic <KEY>` joins bounded tracker state with
`LineSnapshot` (and degrades cleanly without one), and `/jig:do-epic` steers a
real epic from planning through acceptance closure without bypassing
`jig dispatch`.

### 50. What the line hands a person: each class of need settled at its source

Most of what the dispatcher hands a person is not a decision: a flaky
check that spent both CI-repair passes, a check that fails by design under
the CI hold, a stage that ended without recording a result, work that
landed in a pull request its item was not linked to, one host fault raised
once per repository or per pull request. The registry's decisions wait
behind them. [design/need-classes.md](need-classes.md) has how it works:
every need belongs to a class, and each class is settled at the first place
that applies: at its source, by the tick's own rule, by a steward record,
by a person's answer to a framed decision, or by a person alone. It builds
on [framed decisions and structured answers](../plugin/protocol/needs-and-answers.md). What it will build, one pull request
per issue in the design's order:

- **Host faults.** One host need per cause (`failures.group`); a
  follow-up's run again also covers a failed result write and waits for the
  host's health check (`failures.rerun_died`); a tracker credential probe
  per account with one host need (`preflight`); missing dispatch labels
  created by the tick; a repository's CI checking what the tick reads from
  it.
- **Pickups.** An epic never taken as a pickup.
- **The steward.** First its digest's missing facts and its no-result rate;
  then, under
  [ADR-0018](../docs/adr/ADR-0018-the-steward-proposes-within-a-remit-the-host-widens.md),
  the `settle`, `redrive` and `rerun-checks` records, each an opt-in of the
  host (`steward.remit`) that the tick applies only on its own reads.
- **Releases.** A releasing commit's failed gates re-run once and every
  untagged release reported (`changelog.release.rerun_failed_gates`).
- **Re-drives.** The re-drives per head as configuration
  (`dispatch.redrive`, capped by the host's `redrive_max`); a pass that
  stands down recording why; the conflict round recognising a squash-merged
  stacked base; a pass that ended with a background task pending restarted;
  a re-arm or takeover refused as a usage error not launched again.
- **Follow-ups.** The routine question classes as configuration
  (`dispatch.followup_routine`).
- **The Protocol.** The causes of a need, the act each asks for and the
  classes they group into, added to the
  [needs and structured answers chapter](../plugin/protocol/needs-and-answers.md)
  once their table settles.

Done when each build-order issue's acceptance holds, staged in tests where
the case is rare, and on a dispatch host over a week: a drive whose only
failing check is a held-head check converges, and one whose only failing
checks are advisory parks once with no repair pass spent; a follow-up whose
result write failed is run again once after the health check passes and no
person is asked; one session-runtime failure across every repository shows
as one host need; a pull request on a pickup's branch moves its item to
`pr_open` and raises no stall; a stalled pickup with unpushed commits is
relaunched once in its tree and records its result; a held-then-released
item is picked up again; fewer than one steward pass in twenty ends without
submitting, and its digest names each target's tree state, pass output,
linked pull requests and check history; on a host that opts in, a `settle`
record links a stalled item to its pull request with a comment naming the
reversal, and in a repository at `attended` the same record becomes a framed
need; an untagged release raises one need, not one per merge; a credential
failure on one account raises one host need and holds that account's
tracker stages; and every need that reached a person that week was framed,
or, where only a person can act, raised once for its cause.

### 55. Outbound calls: one governed transport for every system Jig calls

Jig's code calls a forge, the issue trackers and the reflection stores,
and each integration handles their limits on its own. The tracker adapters
feed a shared budget, and the cost ledger records what each operation
spends. On a dispatch host the separate limits showed as a
tracker credential held at its hourly allowance by one unbounded nested
list, a repository the forge could not answer a full page of and so was
never read, and ticks that exited 1 for refusals that clear by waiting.
[ADR-0021](../docs/adr/ADR-0021-outbound-calls-are-governed.md) sets the
rule, and [design/outbound-calls.md](outbound-calls.md) has each system's
limits, the shared library (`plugin/shared/outbound/`), the failure classes
with their policies and the build order. What it will build, one pull
request per step:

- **Gates and a review lens**: no call leaves by another door than a
  transport, no query selects a list without a page size or passes its
  declared cost ceiling, and a change to an integration is reviewed
  against the obligations.

Done when, on a dispatch host over a week: no tick exits 1 and no person
is asked for a refusal that clears by waiting; `jig budget` names the
operations that spent each quota, and their totals match the budget
record's spending once its refills and window resets are set aside, with
spending by other users of the credential shown apart; a repository whose pull requests the forge cannot answer
fifty at a time is read on every tick; a steady tick with nothing changed
sends one tracker request per team; and both gates run in
`bun run gates`, their counts of calls that predate the rule only falling.

### 57. Overlap-aware admission: each item's footprint weighed against all work in flight

The dispatcher uses [overlap-aware admission](overlap-aware-admission.md)
to order ready pickups by the files they share with active pickups and
open pull requests. Validation capacity limits starts when the host
enforces its load factor. The planner's footprint writer is part of #1180.

Live verification remains open. Observe a dispatch host for a week with
`load.enforce` on. Check that no pass times out waiting for the test lock,
that waiting items name their hold or capacity limit, and that the share
of merged pull requests that met a conflict, from M11's metric, is no
higher than in the week before overlap admission.

### 36. The dispatch board: what is driven and what is ready to merge

The merge is the one stage of the execution line that stays a person's, and
it sets the pace of the rest: each merge lets the dispatcher re-drive the
pull requests that now conflict and start the next one in a serialized
area. Yet the dispatch dashboard shows no merge queue: a converged,
mergeable pull request is a class the tick reports and leaves alone, a
drive a person or another machine runs is not on the page either, and
nothing tells work that settles by itself from work that waits on a
person. [design/dispatch-board.md](dispatch-board.md) has how it works:
one predicate, `packages/harness/src/skills/drive-pr/lib/merge-ready.ts`, which
the tick, `announce-merge-ready.ts` and `jig ask` all call, places a converged pull
request in a lane of Ready to merge (merge now, with a merge command pinned
to the verified head and built only from values of a strict form; approve
first, naming requested reviewers or that nobody was asked and saying other
protection rules remain unread; update next, one
per repository) or says why not, and merge now never rests on the ledger
alone: the forge must witness a review of the head (the reviewer app's
check, or a person's approval), and an outside author's pull request needs
a person's approval. A board read per repository, its own query in the tick's observe phase
and kept apart from the planning's, under a deadline and a floor on the forge budget it
shares with the drives, reads the facts the predicate and each pull
request's status row need (conflicts, checks with the failing ones named,
unresolved threads, the derived merge state); every card says whether it
settles by waiting or waits on a person, and which act; a pull request that
becomes ready is notified once per head; and the outcome log records when
work became ready and why it left. The dashboard (item 42) adds marks to every
status row: the drive's round and its time, from the ledger; the
unresolved threads split by bot and not a bot, on the board read's detail
set only and under a cap of its own, its cost in the receipt; and the CI
hold, under which required checks fail on purpose, so a held card reads held, never failing, and is
never in merge now. Later, a board view places every piece
of work in one column (coming, picking up, driven, needs you, ready to
merge, merged), each card moving in any direction and saying where it came
from when it moved back. Built in the design's order, as the first stage
of the dashboard (item 42): the waiting loss measured from the existing log
first, then Ready to merge in the tick and on the page, then the board's
placement, a design round and the board view. The measurement is a
baseline, not a gate: the board's placement, the design round and the
board view are built whatever its counts show, since the board is what a
person asked for. The design round covers the whole dashboard, its views, cards and chat, so
the layout holds when the dashboard's writes arrive, and the board view comes
with the dashboard's Work page.

Built: the baseline (step 1) and, of step 2, the predicate the tick, the
announcement and `jig ask` share, the board read in the tick's observe
phase, the merge command's strict forms, the `ready` notification and the
line's lanes; open in step 2: the status row's marks, the merge station,
the overflow follow-up reads, the event rows, the receipt's figures and the
report's merge queue.

The baseline, measured on the dispatch host on 2026-11-08 over the six
days its outcome log held (from 2026-11-02): in jig-harness/jig, 50 pull
requests had a converged drive and all 50 merged, a median 1.3 hours after
the first converged row and at most 12.3 hours. In that time 14 re-drives
of a stale converged pull request ran on 11 pull requests: 12 because the
branch then conflicted with its base, 2 because its head had moved past the
verified head. A second repository waited a median 4.4 hours, at most
11.3, with 5 conflict re-drives across 10 converged pull requests.

Done when, on a host running Orca, a converged pull request whose review the
forge witnesses and that the forge lets merge is in merge now with its
pinned command within one interval and reaches a person's phone once, one
blocked on a required review is in approve first naming requested reviewers
or saying nobody was asked, with unread protection rules explicit and no
claim that approval alone permits merging,
one whose ledger claims a head its reviewer never checked is in Needs you,
one whose base then conflicts leaves Ready to merge with its cause, a
failing board read leaves the tick's launches as they were, a drive a
person armed by hand shows on the board as claimed, every pull request
card shows its conflicts, checks, threads and merge state with the failing
checks named, a pull request under the CI hold reads held and is never in
merge now, and the history view filtered to yesterday shows how many
pull requests became ready, were merged, are still waiting, and were lost
to waiting.

### 58. Declared priorities and a progress review

A person can see each failure on its own, but not whether the team's goals
are moving. With this item, a team writes its goals down once, and Jig
ranks the open work against them. Urgent issues always come first, and
high-priority bugs come next. The team's core goals, tactical goals,
peripheral goals and other bugs share the remaining starts by weight; work
outside those lanes stays visible but unallocated. A small weekly floor keeps
the peripheral goals moving. The
same inputs always give the same ranked list. A person picks from that
list, and Jig reports the list before it lets the list decide what starts.

A scheduled review reads what the dispatcher and its sessions did, and
proposes fixes for problems that repeat. It never acts on its own.

[The design](priorities-and-overview.md) says how it works. The goals file and the ranking
come first, as a report. Then a host can opt in to let the ranking decide
what starts. The review runs as a trial on Jig and one other repository.
Done when the same inputs always give the same list, and every review lists
every Urgent issue.

Its build steps are issues under epic #1177, in the design's order.

### 42. The dispatch dashboard: one place to watch and steer the line

Where a piece of work stands is spread over machines and tools: the
dispatch dashboard shows one host's dispatcher and no pull request that
host does not hold, `jig ask` answers one address at a time, and checks,
threads and whether a pull request can merge are on the forge. Nothing
shows a tracker item, its pull request and its follow-up as one piece of
work, nothing shows a pickup's progress before its pull request exists,
and answering a parked question takes a terminal.
[design/dispatch-dashboard.md](dispatch-dashboard.md) has how it works, with the
approved Relay prototype in
[`design/prototypes/relay-dashboard/`](prototypes/relay-dashboard/README.md)
([scorecard](prototypes/relay-dashboard.scorecard.md)) as the visual and
interaction reference for both standalone Dispatch and Hub. What it will build:
the dispatch dashboard (item 33) grown into one page, `jig dashboard` in
`plugin/dashboard/`, with the Relay views (**Work**, combining dispatchers by
default with priority, multiple change areas, per-round review history,
freshness and gaps, activity intervals and each piece of work's detail and
thread; **Merge**, with heavier-first ranking, local `Move first` and
`Preview first` recheck impact, fresh head and base verification and explicit
dependency-hold evidence; **Inbox**, separating decisions and receipts from
work with durable question identifiers, option versions, authenticated actors
and separate send versus station receipt; and **Health**, with deduplicated
merges, pooled cycle-time samples, slot occupancy, capacity excluding stale
hosts and owner-scoped machine and fleet resources), System, Light and Dark
themes, Jig's mark, desktop and 390 and 320 CSS pixel phone bottom navigation, and a shared
host display filter, each derived from the line's records at every read with
viewer grants enforced server-side before sending records or aggregate counts
and none of them stored; marks on item 36's status row (the
drive's round and its time, the unresolved threads by bot and not a bot,
and the CI hold, which reads held and never failing); a `pickup-progress`
record that `do-item` and `work-batch` write at each phase, so a Picking
up card shows the last phase and its age; [a thread per piece of
work](addresses.md) in `jig ask` and on the dashboard, extending version 1
of the answer. Each entry has a stable ID. Questions carry a key, a
registry class and a status (open, answered, acted or expired); answers
name the question they reply to, the author and the permission evidence
recorded when they counted. Resolved parks keep their questions and answer
metadata available from the drive ledger; source text is shown only when a
bounded, cancellable read of the configured forge validates the receipt's
repository and pull request, compares it with the retained body hash, and
identifies later edits; a legacy receipt without a hash is unverified, and
older or unavailable receipts say what is unavailable. The item key, branch and pull request join
addresses on evidence from the repository's own people, and a batch key
joins its member items. Each join names its evidence. `jig ask` lists
threads while they hold an open question, a merge action or a follow-up
question, with any hiding kept by the reader. The dashboard also builds
the views API from a
page to its own server and the source feed, which the hub (item 49)
serves for every host it serves, every fact stamped with its host and a
visibility class; a host's dashboard read-only on loopback, answering only
its own pages, a laptop's dashboard that serves any browser and reads
every host through the person's hub, and Orca, where a
person uses it, opening the dashboard in its own browser; required read-only phone access, with
visible copy controls, forge and tracker links, continuous availability and
phone acceptance budgets; a private-network front, Tailscale Serve first,
that gives a phone an HTTPS
name and the viewer's login, scopes what each person sees by the grants of
the tailnet (Tailscale's private network), trusts that login only on a
Unix socket only Tailscale's daemon reaches, and refuses Tailscale Funnel,
which publishes to the open internet; `dashboard` as a component of the `jig`
command beside `dispatch` and `gc`, installed as a new `resident` job kind
only where Orca's browser or a front reaches a host's page, which never
upgrades itself and never migrates a database; and an operator chat that
explains and drafts and never sends, its plan cards rendered from
`jig send`'s own dry run and its conversation kept on the person's laptop
as an `operator-conversation` record that `jig gc` removes 30 days after the
thread settles. The dashboard's views read the forge facts the tick already
read, and its own forge reads keep to a tenth of each hour's budget and
stop when less than two fifths of it is left, above the fifth at which the
tick skips its board read, so an open page adds at most a tenth to what the
line spends. Jig stays whole without Orca:
every view works in any browser, the machines reach each other through
the hub where a person runs one, and each
thing Orca adds has a Herdr or plain-text equivalent. Every write is the
person's, made with their own credential. A card's Send answers a parked
decision from the person's browser with a token kept there, the host
writing nothing itself (its act route, where turned on, hands a confirmed
act to `jig send`) and the dispatcher relaying nothing; every other
act the page makes goes from the person's browser straight to the forge or
tracker with the person's own token, after the physical-device probes pass
([ADR-0019](../docs/adr/ADR-0019-the-dashboard-page-answers-as-the-person.md),
[ADR-0023](../docs/adr/ADR-0023-browser-actions-use-a-local-unlock.md)),
needing only the proof its class asks for. Under a shared login, a pass's
comments cannot be separated from the person's (an accepted risk in
[MECHANISMS.md](../plugin/MECHANISMS.md#where-the-boundary-rests-on-instructions)),
so a commit the host makes waits until a separate pass identity or
attested proof can tell them apart, and each such commit then asks for
proof that a person is present. Only the card's Send is built; the rest is built in stages, one pull request per
step: the per-pull-request status on the dashboard that exists (rounds and
resolved parks in the drive ledger, item 36's board read, the phone
measurement fixture, Ready to merge and placement with the marks, a line one
repository's tick refreshes, pickup progress, then the approved Relay design
prototype and the Work, Merge, Inbox and Health views), with phone support part of
each view's acceptance and the resident dashboard install, URL sharing and
private-network front guidance filed as items that do not wait on the later
stages ([dispatch-dashboard.md § Phone scope and access](dispatch-dashboard.md#phone-scope-and-access)); then each piece of work across machines (the shared thread and the list
of threads waiting on a person, `jig send --json` with `--expect`, the `jig dashboard` server, its
multi-host Work, Merge, Inbox and Health views behind the shared host display
filter and its install,
the private-network front, the Orca plugin's "Open the dashboard" command and its install from a catalog);
then the chat, and host writes only if a separate pass identity or
attested proof separates a person's writes from a pass's. Stages 2 and 3 are
planned in detail once stage 1 has been in use for four weeks, and the
person who asked for the dashboard decides whether each is built, from the
waiting loss measured since stage 1 shipped and what they still pieced
together outside the page; the call is recorded here with its reason
([dispatch-dashboard.md § Build order](dispatch-dashboard.md#build-order)). The shared control plane
is item 49.

Done when, for stage 1, on a headless host running the dispatcher, every
pull request card shows its round and its unresolved threads, split by bot
and not a bot on the board read's detail set within its author cap and as
a total on the others, and, under the CI hold, "held" in place of failing,
never in merge now; a pickup shows its last phase and its age before its
pull request exists; a tick that reads one repository refreshes that
repository's part of the page while a stopped timer still reads overdue;
and serving the page leaves a database one schema behind unchanged byte
for byte. For a stage a person decides to build, stage 2 is done when a
laptop's dashboard shows each host's work, read through the hub, beside its own in any
browser, with the host's dashboard listening on loopback only, and says since
when a host stopped answering; one piece of work opens as one Work page,
its item, pull request and follow-up under the same thread that `jig ask`
prints. Entries keep stable IDs across reads, questions report their
keys, classes and statuses, and answers identify their questions,
authors and recorded permission evidence; a legacy receipt remains visible
with its historical permission marked unknown. When an unanswered park ends,
the drive ledger makes one locked, idempotent transition that writes its
expired-park receipt (key, class, question, question time, expiry and the ledger
occurrence id) and clears the active park, so the thread keeps that question and
distinguishes expiry from absent history; the receipt preserves the original
question time across expiry, and a retry leaves one receipt for that occurrence.
Resolved parks
remain in the thread while their bounded receipts remain; the view marks
history incomplete when count eviction or byte trimming removed any receipt,
including a trim with no survivors, but not for an intact known-empty history.
The Work page initially shows the newest 20 retained thread entries, names the
omitted count, and lets the reader reveal the older retained entries. Source
text is rendered only after the configured forge scope validates the receipt
URL's repository and pull request and, when a retained hash exists, the body
matches it; a mismatch is labelled as a later edit while the retained verdict
stays unchanged. A legacy receipt without a hash renders successfully fetched
source text as unverified. An absent, unauthorized, expired or cancelled source
read leaves its retained author and time visible and source text unavailable;
a scope-validated receipt URL remains plain text, not an actionable link. Joins
expose evidence from the repository's own people, and a batch key joins its
members into one thread. The waiting list contains every
eligible thread once, and removes it when its final need for a person's answer
or action settles. Each source row and each settlement receipt carries the
same source-independent occurrence identifier for that need, so evidence can
settle or supersede only that occurrence and only when its source is entitled
to do so; a newer occurrence with the same key remains open. Settlement evidence
is an attestation by the source's then-current authority, binding the [occurrence
identity](../GLOSSARY.md#occurrence-identity), source, observation time, [coverage
revision](../GLOSSARY.md#coverage-revision) and [authority epoch](../GLOSSARY.md#authority-epoch);
replay verifies the attestation against the authority record for that epoch. The
hub independently records acceptance time and the epoch fence for each report;
replay accepts it after a later handoff only when both the observation and that
acceptance happened while the recorded revision and epoch covered the repository.
A delayed delivery of such an attestation remains valid, but a former owner
cannot create a new report after handoff with an old observation time or revision.
A source input
without one occurrence identifier stays unresolved unless authoritative
evidence identifies it, including a legacy park whose timestamp is absent. A
mixed read keeps each current repository's entries while
identifying every unread repository as incomplete, so an unread repository's
missing row or `gone` event never proves its final need settled; a source emits
`gone` only after a complete read that identifies the occurrence and proves the
source's coverage, and otherwise reports the repository as incomplete. A
consumer distinguishes a complete authoritative settlement from an incomplete
read, a scope invalidation, or a legacy row whose occurrence cannot be
established; the latter cases remain unresolved. A scope invalidation tells the
consumer to discard the row without recording settlement, whereas an incomplete
read retains an authorized stale row. A source can settle an occurrence only
while its coverage still includes that occurrence. On a cursor reset, the
replacement snapshot either carries authoritative settlement evidence for every
previously open omitted occurrence or leaves that occurrence internally unresolved
until a bounded `settlement.get(occurrence)` read returns that evidence; the
source retains the evidence for that lookup window. The page keeps an omitted
occurrence visible only while its current grant and visibility class allow it;
otherwise it retains the unresolved state without displaying the row. A
wholly unavailable host is shown as unavailable rather than treated as an empty
list. Fresh evidence for
the same need supersedes a stale copy from another source, while staleness alone
leaves an otherwise unread need unresolved. A source that was previously read
successfully keeps its last rows visible with that timestamp marked stale while
healthy sources continue to refresh, but only after the server reapplies the
viewer’s current grant and visibility class. Every authoritative scope
confirmation carries its [grant revision](../GLOSSARY.md#grant-revision) and expiry and starts a bounded
authorization lifetime, whether or not the grant changed. The browser accepts a
confirmation only when its revision is at least the one already applied; a late
broader confirmation cannot renew or restore content after a narrower grant. At
the documented revocation bound the browser hides every cached protected view —
lists, an open Work thread and an open receipt — unless a current renewal
succeeds; this holds when the front is unreachable and the page stays open.
Renewal with a narrower grant may retain only rows that pass that grant and their
visibility check. Hub-backed rows expire at the earliest of the laptop and hub
grants, and only a current hub confirmation renews the hub-backed portion. Every
protected response and stream delivery binds the viewer, issuing authority instance,
grant revision and expiry
that authorized it; hub-backed delivery carries both the laptop and hub bindings,
and the browser compares every applicable binding with its current grant before
displaying or caching it. A change to either issuing authority instance clears
the affected cache and requires a fresh handshake before another protected result
is shown. The page serializes each binding's handshakes, so a new request
supersedes every outstanding earlier request before it can install a grant;
it retires prior instances before installing a replacement grant, and accepts a
response only for the live handshake and generation. An old instance's delayed response cannot
restore either laptop or hub access. Acceptance covers that ordering for both
grants as well as an offline phone resuming with
its existing page after expiry, an open Work page whose thread is revoked, and
late confirmations or protected responses from an earlier grant; the first visible
render keeps expired content hidden. It retains in-scope rows only after the
current confirmation. Removed grants hide stale rows too. An interrupted forge-ledger
publication first writes a pending expiry record, keyed by the park occurrence,
to a non-evictable authoritative shared ledger location and reads back the
complete recovery record before local state clears the active park. That record
contains the occurrence id, key, class, original question, question time and
expiry and survives a lost disk, so a successor can distinguish a published expiry, a
pending publication and an active park that never expired. If that first shared
write fails, local state leaves the park active and retryable. Publication uses
one atomic compare-and-set fence shared by answer acceptance and terminal expiry,
or a durable pending reconciliation state with the same ordering: the writer
records the pending occurrence, closes answer admission or atomically chooses its
winner at that final boundary, and records the occurrence-bound terminal decision
durably before it publishes a terminal receipt. An answer admitted before that
fence is the decision and is recorded as an answered receipt; if expiry wins the
fence, the decision is the explicit `expired` result rather than a missing winner.
An answer after the reader snapshot is recorded only when it was admitted before
the fence; one after an expiry fence remains visible without changing the expired
decision. A later forge comment remains visible but does not alter either receipt. Readers
treat expiry as terminal only after that decision is read back. Pending expiry is
enabled only after a compatibility fence rejects an older writer that cannot
preserve its separate record before it mutates anything; acceptance exercises that
rejection, then an ordinary rewrite and takeover by a compatible successor after a
pending record exists and requires both to preserve the complete record and produce
exactly one terminal outcome. The compatibility transition drains or fences every
legacy write admitted before it takes effect; acceptance exercises that in-flight
legacy write alongside the rewrite and takeover cases. If it crashes after the patch, a
successor resumes that pending state and repeats the reconciliation before any
reader treats it as terminal. An answer written after the reader's snapshot but
admitted before the fence is never overwritten, and the resulting terminal receipt
records that answer; an answer after an expiry fence does not replace its expired receipt.
Until a successor recovers and publishes a pending
receipt, it leaves the old active park unsettled rather than treating its
absence as settlement. A successor whose original host and disk are unavailable
reconstructs that pending expiry from the authoritative ledger before replay;
replay preserves an already-recorded answer, does not reopen a settled
occurrence from an older observation, and leaves a newer occurrence with the
same key open. It records exactly one terminal outcome for the expired
occurrence: an unanswered recovery yields one expired receipt, while recovery
with a racing accepted answer yields one answered terminal receipt and no
expired duplicate. Acceptance replays settlement observations on both sides of
a coverage change, exercises a ledger-at-capacity recovery, receives a retryable
`history-pending` result that later reconciles, and exhausts a recovery window
without evidence while keeping the occurrence unresolved and recording the
host-facing outcome. It pauses a legacy writer after its final read, attempts
the compatibility transition, then releases that writer and proves verified
drainage or no effect before checking the complete recovery record and sole
terminal outcome through a fresh read. Answer admission binds a comment to the
exact park occurrence the person saw; an ambiguous legacy `answer <key>:`
line never settles a later occurrence with the same key. It forces an answer
admitted after the snapshot but before the fence to produce one answered
receipt, then forces expiry to win and leaves the later answer visible only as
correspondence beside one expired receipt. It also keeps an assigned host
silent through the deadline and proves that the hub records the timeout,
returns `history-exhausted` on later reads, and leaves the occurrence
unresolved. It covers a crash after a patch before reconciliation, to prove
those rules. After recovery, another host sees
the terminal status appropriate to each case — one expired occurrence when
unanswered or one answered receipt when an accepted answer raced — and no active
copy. Hiding a thread writes nothing to
Jig.
Orca's browser opens
the same page; and a phone through the front sees only the repositories
its grant names. For a stage a person decides to build, stage 3 is done
when the operator chat proposes and never sends and, where a separate pass
identity or attested proof separates a person's write from a pass's, a
commit from the dashboard writes only as the person, after proof that they
are present and a dry run that still matches.

### 34. Jig in the Orca ecosystem

Jig's tooling reaches [Orca](https://www.onorca.dev) in the workspace tool
behind the launcher, `do-item`'s board updates and workspace names, the
dispatcher's session runtime, and a plugin Orca loads: it wakes the
dispatcher when an agent's status changes, refuses a launch into a worktree
`jig gc` is removing, shows the dispatch line in Orca's status bar, and
opens a panel on the person's inbox, where a park is answered.
[design/orca-integration.md](orca-integration.md) has how it works, in
classes built in order. Still open, one pull request per step, in
parallel where nothing orders them: the
dispatcher's account cap reading each account's usage from
`orca account usage --json`, once Orca offers it
([#1307](https://github.com/jig-harness/jig/issues/1307)); and, in the
panel, picking a parked decision's answer as the dashboard does
([jig-harness/orca-plugin#21](https://github.com/jig-harness/orca-plugin/issues/21))
and a merge button on a merge-now entry that runs the pinned merge command
as the person
([#1308](https://github.com/jig-harness/jig/issues/1308)). The board and
each piece of work open in the dashboard (item 42), which item 42's
"Open the dashboard" command for the plugin will open in Orca's own
browser. Orca stays
optional: every view of the dashboard works in any browser, and each thing
the plugin adds has a Herdr or plain-text equivalent. Also open: what Jig
asks of Orca, filed by a person, each with its pull request offered: usage
per account from the command line, an account named for each agent
launch, a phone
push only when an agent needs input, and a hook before a workspace's
removal.

Done when the dispatcher's account cap reads `orca account
usage --json` where Orca has it, an `unavailable` row holding its account;
the panel shows a parked decision's options and choice as `jig ask` and
the dashboard do, and a Send settles it; and a merge-now entry in the
panel runs its pinned merge command on a person's click and on nothing
else, a command that fails the strict forms runs nothing and says why, and
an entry in another lane shows no button.

### 59. Provider accounts and an agent-harness interface

Provider accounts and the agent-harness interface
(`plugin/shared/agent-harness/`) are in place. What is open, one pull request
per step: the provider cost and failure handling; the open model vocabulary;
the remaining call sites that name a harness, moving behind the interface as
the `harness-type` ratchet counter falls; an offline measurement of a fast
model against the steward's recorded decisions; the trial of OpenCode, the
opt-in third harness, on one stage (pi the alternative), with an OpenCode
pass's cost read, and the usage windows of a flat-rate plan other than
OpenCode Go; per-stage profiles;
and the default-harness ruling from the trial.

Done when, on a dispatch host over a week: drive-pr passes run on a
provider account with the day's spend inside its cap and every pass's cost
in the ledger; a 429 from the provider is retried without a person and a
402 parks the account as _too costly_ with one need; a model ID outside the
family list is routed by configuration alone; the two-value agent type
appears only inside the harness implementations; the steward measurement's
report states its verdict; and the default-harness ruling is recorded.

## Next

Next starts with delegated merge. Then come what lets a
second team adopt Jig, including a reference reviewer and the hub for a
team on several hosts. The hub brings the line to a team's chat. Then come
work that arrives complete, reviews that catch what gates cannot, doctrine,
measurement and tooling for the developer machine.

### 9. Delegated merge (`pull_requests.merge: auto-on-converged`)

The [pass trust boundary](../GLOSSARY.md#pass-trust-boundary) enforces
direct push and merge refusal through the pre-tool hook and POSIX
[pass-guard shim directories](../GLOSSARY.md#pass-guard-shim-directory),
with residual same-user, shared-credential and native-Windows gaps
recorded as accepted risks in
[MECHANISMS.md](../plugin/MECHANISMS.md#where-the-boundary-rests-on-instructions).
Bind the delegation and the merge method to sources the pull request cannot
change, enforce the holds and protection rules at the forge, and settle the
role of merge labels.

### 60. A reference reviewer for pull requests

A team that requires automated code review needs evidence the pull
request drive can read. The local `review` skill checks a change
before push and never posts. The dispatcher has no review stage.
[Draft ADR-0027](../docs/adr/ADR-0027-jig-ships-a-reference-reviewer.md)
proposes an independently released reference reviewer. Any reviewer
that meets the evidence contract works with the drive.
[M7's mappings](../modules/M7-pr-lifecycle-review/mappings.md) list
available reviewers and what each posts.

The planned `jig-harness/ai-review` repository would ship a GitHub Action
first as a 0.x prerelease under Apache-2.0. It would run a read-only
analysis in the team's continuous integration environment, use a
repository secret for the model key and publish an updated summary,
inline comments and a check run as `github-actions[bot]`.
Separate organization settings from the core and check that
boundary. Support configurable OpenAI-compatible and Anthropic endpoints
behind one interface, a spend cap and cost record per run, and a comparison
of cost and review quality against the Codex engine. A service that
watches multiple repositories would follow.

For teams that opt into [managed review](hub-managed-review.md), the
hosted hub would schedule the work instead of the service's poller.
The reviewer would remain independently usable. First reconcile the
[evidence required at cutover](hosted-hub.md#evidence-before-generating-validators).
Evaluate scheduling separately before enabling paid requests.

Done when a repository with no reviewer of its own adds the published
Action with its own model key and a drive converges on its reviews.
Publish the cost per pull request and the accepted and rejected rates
against the Codex engine. Retiring the source repository's copy requires
two weeks of the published build reviewing with no regression and
[explicit human approval](../AGENTS.md).

### 49. The hub: a shared control plane for many dispatchers

The [hosted hub proposal](hosted-hub.md) connects this item with the
dispatcher (33) and dashboard (42). At a coordinated cutover it would
replace independent dispatch and the dashboard and outage rules below.
The program lands on the `hub-1.0`
[program branch](../GLOSSARY.md#program-branch) while `main` stays
frozen, and [replaces the old code in place](../GLOSSARY.md#replace-in-place)
([ADR-0033](../docs/adr/ADR-0033-the-hosted-hub-replaces-code-in-place-on-a-program-branch.md)).
The [design reviews](hosted-hub.md#what-to-review-before-planning-delivery)
consider both database engines before implementation planning. Use
SQLite at cutover. Production PostgreSQL is the first infrastructure
priority afterwards. Serverless deployment requires a separate design.

Before generating the shared validators, exercise the
[capture boundaries](hub-storage/evidence.md#capture-boundaries) with
producer and consumer examples. Preserve available evidence under the
current grants and mark missing history. Use it later to evaluate
[delivery estimates](hub-delivery-units.md), how well the checks
[verify each change](hub-verification-assessment.md) and whether
[quality judgments](hub-quality-assessment.md) agree with independent
review and outcomes in use. Trial each measure separately. None
authorizes a merge or determines whether a check must run.

Every host that dispatches reads the forge and the tracker by itself, so
hosts that dispatch for one team or one person spend one credential's
limits several times over. One repository's pickups are dispatched from
one host only, nobody outside a host learns that it stopped, and a person
with several machines has a dashboard per machine.
[design/control-plane.md](control-plane.md) has how it works and
[ADR-0016](../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md)
the decision. What it will build: the hub, a portable core that reaches
storage, request serving, scheduling, outbound calls and observability only
through small ports, with no subprocess, no Bun- or Node-only module and no
local file in it, which a gate holds. The existing target is about
50 hosts, 30 repositories, 500 open items and 10,000 deliveries a day.
The process adapter (`jig hub serve` in `plugin/hub/`) runs Bun with
Drizzle and SQLite in a container under its own operating system user.
Errors are `Outcome` values with a defect boundary per unit of work
(ADR-0012 kept). The observability port has M11's typed events, wired
metrics, a health answer and the dashboard. The OTLP collector and
external heartbeat are optional settings checked when set (an exception to M11's external-monitor invariant that the hosts' own need on an unreachable hub stands in for). Enrolled hosts call it
over HTTPS and it calls no host; enrollment is by device grant, with a
credential per host; a host protocol of `hello`, `changes`, `read` with a
`notOlderThan` bound, `report`, `health`, claims with leases and, last,
`offers`, versioned by named capabilities. The forge's and the tracker's
signed webhooks are its main feed (through a GitHub App of its own and
a Linear OAuth application acting as itself), with only `/webhooks/`
public, through a tunnel on the process adapter; deliveries for one target
coalesced into one read; open pull requests with a drive re-validated
every 10 minutes and the rest by an hourly reconciliation sweep with
conditional requests, which counts drift; enrolled dispatchers read its
world view and nothing else but a fence's read-back and the forge check,
at use, of a fact that gates a write, and read for themselves when it does
not answer; a change feed (a version per target and the kinds that moved)
that dispatchers and drive passes wait on instead of polling; hosts pin
the hub's identity at enrollment, keep their own credentials, and the hub
hands out none. Then claims with leases in front of
the forge and tracker claims, which stay the fences, so a silent host's
work is granted to another host and a pickup is claimed before its session
opens; a silent host noticed; the owner of each repository named by the
hub, under a lease of its own; the source feed of every host served to the
dispatch dashboard, its only way to show several hosts; and offers to a host
with free slots, ordered by an offer policy declared as data (an ordered
list of named rankers, a `command` ranker for a team's own strategy on the
process adapter, and named policies a repository chooses among). No level
of use requires it: the skills never call it (bar an enrolled drive's optional watch call), and a host whose hub does not
answer reads and claims by itself. Built in waves, one pull request per
step: the first wave (portable core and portability gate, Drizzle SQLite
storage, process adapter and container image, host enrollment and
reporting, signed GitHub and Linear webhooks with redrive, world view and
reconciliation sweep, change feed for dispatchers and waiting drive passes,
observability, and one dashboard across hosts) is built in `plugin/hub/`
with its live acceptance week
([#1471](https://github.com/jig-harness/jig/issues/1471)) and correctness
and scope tails ([#3090](https://github.com/jig-harness/jig/issues/3090),
[#1899](https://github.com/jig-harness/jig/issues/1899),
[#2438](https://github.com/jig-harness/jig/issues/2438),
[#2460](https://github.com/jig-harness/jig/issues/2460)) open. Next is the
claims and owner-leases wave on the process adapter
([ADR-0016 v1.9](../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md#2026-12-14--reorder-claims-and-owner-leases-ahead-of-the-cloudflare-adapter-v19)),
proceeding in parallel with first-wave acceptance: the `records.shared`
factory and pickup work keys (seams 1 and 3), partitioned hub claims and
renewable leases with 6-minute startup/restore quarantine, hub-fronted
`SharedRecords` with batched renewal, silent-host detection
and notice, and the 50-host load test. Later work includes work offers
and the chat bridge inside the hub. See [database design](hub-data.md#database-design)
for adapter choices and timing.

Done when, for the first wave, on about 5 hosts dispatching the same
repositories through one hub, the hub's GitHub spend over 7 days, per
repository per day and REST and GraphQL apart, is at most 1.2 times what
one host spends reading them alone (0.3 to 0.5 expected), the hosts' own
dispatcher reads that spend a forge limit are about zero, a dropped
webhook delivery is found within its freshness bound and counted as
drift, and stopping the hub during a tick costs that tick only a note on
its receipt. For the claims and owner-leases wave, done when no two hosts
execute a non-repeatable owner duty (notices, labels, board writes,
steward, reflection findings or `epic-accept`) at once across a partition,
restore or restart, multi-host pickups coordinate through hub claims while
the forge and tracker fences hold, a silent host is noticed with its
unfinished follow-ups, the portability gate passes, and the 50-host load
test passes on the process adapter. From the claims wave a stopped hub
also suspends the non-repeatable owner duties a host cannot do without its
lease, the one exception to a host working as it does today.

### 54. The line in a team's chat

The dispatcher tells a person what needs them on an Orca workspace card,
and the dashboard shows it to whoever opens it, so a team that works in a
chat tool learns that a pull request is ready to merge, or that a decision
waits on it, only when someone looks; answering, asking where work stands
or starting an item needs a terminal. [design/chat.md](chat.md) has how it
works and
[ADR-0022](../docs/adr/ADR-0022-a-chat-bridge-turns-a-click-into-one-request.md)
the decision. What it will build, Slack first, other chat tools behind the
same seams: notification channels, a port the tick sends each cause
through, with today's Orca card as one channel and a suppression record
per channel, notices staying an owner duty of the host; a Slack channel
that posts ready to merge with its link and merge command, each framed
decision with its options and copy lines, each stop only a person settles
and the host's faults, in one thread per piece of work whose top message
shows the board's column and whose replies are edited when their cause is
settled anywhere, with channels, mentions, direct messages, quiet hours
that hold mentions, and a daily digest; a chat bridge over Socket Mode
that checks the chat user's workspace, mapping and write permission and
turns a click on an option, an Answer in words form or a `/jig` command
(`ask`, `needs`, `status`, `pickup`, `drive`, `hold`, `release`, and on a
host `pause`, `resume`, `stop`) into one request through `jig send`'s
writers, run as `jig chat serve` on a host that is not enrolled, posting
under the host's credential, or inside the hub, posting under the bridge's
own forge app identity that a repository lists and naming the person each
chat user linked with `/jig link`; buttons under structured answers'
guarded pick, none for the attested classes until the hub's bridge on a
machine that runs no pass is accepted as proof that a person answered; and
the Slack app's manifest, `jig chat setup` and
`jig chat doctor`. Merging from the chat and a drive's mailbox through the
hub are left out. One pull request per step, in the design's order; the
hub's placement waits on the hub's first stage and the cross-host commands
on its third (item 49).

Done when, on a host with Slack configured, a parked drive posts its
decision into its pull request's thread, a click on an option re-arms the
drive with that choice and edits the reply to answered, an answer typed on
the pull request instead edits the reply the same way, the pull request
becoming ready posts one reply and moves the thread's top message to ready
to merge, and `/jig ask` on the pull request answers with `jig ask`'s card;
and, through a hub, an answer clicked in the chat is read by the host's
re-arm as the linked person's.

### 62. Event-driven reactive remediation: [watched workflow](../GLOSSARY.md#watched-workflow) failures to draft fix or framed runbook

Periodic verification workflows, runtime canaries and branch-health CI builds
fail silently or create duplicate noise on every recurrence, waiting on a
person to read raw logs, distinguish code regressions from flakes or
environment faults, and open a fix or write a manual runbook.
[design/reactive-remediation.md](reactive-remediation.md) has how it works,
sequenced after Hub Wave 2 ([#3216](https://github.com/jig-harness/jig/issues/3216)
to [#3220](https://github.com/jig-harness/jig/issues/3220), of which `#3216` is
merged) and preserving
[ADR-0016](../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md),
[ADR-0011](../docs/adr/ADR-0011-the-dispatcher-targets-orca-first.md) and
[ADR-0003](../docs/adr/ADR-0003-a-person-merges.md). What it will build, one
pull request per step:

- **Hub `workflow` world-view target**: parse signed non-PR `workflow_run`
  deliveries using the App's existing read-only `Actions` permission, store
  references-only run facts (`workflow:<workflowId>:<branch>`, never raw logs)
  in the repository partition, emit `workflows` on `changes`, and run
  conditional `GET /actions/workflows/{workflow_id}/runs` sweeps within
  `scripts/check-portability.ts` and single-partition Drizzle SQLite.
- **Shared cause fingerprint and fail-closed sanitizer**: versioned
  normalization (`plugin/shared/remediation-fingerprint.ts`) stripping run IDs,
  SHAs, timestamps and transient IDs, plus a required consumer-defined
  sanitizer (`plugin/shared/remediation-sanitizer.ts`; redaction patterns or a
  default-branch script) that can miss secrets and fails visibly when missing,
  unreadable on the default branch or failing, so output that has not passed
  through it never reaches durable state, model prompts or tracker text.
  Stored observations record consumer-selected expiry; the outcome log is
  never redacted and so never carries evidence-derived text (rules in
  [scheduled-failure-reconciliation.md § Evidence handling](scheduled-failure-reconciliation.md#evidence-handling)).
- **Owner-leased M11 canonical-issue reconciler and expiry jobs** (after
  `#3219`): read `ci.watch_workflows` strictly from the repository's default
  branch, confirm failed runs on the forge at use, run
  `plugin/shared/ci-infra.ts` with at most one capped rerun on verified
  infrastructure faults, keep one creator-verified canonical tracker issue per
  cause with flood-breaker suppression after `N` consecutive failures, close
  it through [recovery closure](../GLOSSARY.md#recovery-closure) on a
  complete passing run that covers the failing job, and
  suspend on hub outage or lapsed owner lease. Add each host's own scheduled
  expiry job, which removes or redacts expired evidence in its local durable
  state (stored observations, launch and decision records); for launch records
  it re-reports the redacted records through its outbox so the hub's retained
  host report copy and `hub_feed_projections` fold are recomputed, while the
  dashboard and `jig ask` read those records and store no copy. The same host
  job removes or redacts evidence-derived tracker text its passes or
  reconciler posted under that host's tracker identity (canonical issue
  summary, hypothesis ledger, framed card) through journaled, fenced `Tracker`
  operations (adding a comment edit to the shared interface), reserving each
  edit or deletion before calling the tracker; the owner-leased reconciler
  does the same for text it posted, and text from an identity no host owns is
  flagged as a conflict or need for a person rather than overwritten.
  Redaction preserves a decision record's schema, option IDs and answer
  binding, and expiry keeps the evidence record ID, CI run link, fingerprint,
  classification, canonical issue binding, and durable streak and breaker
  state.
- **Bounded investigation pickup** (after `#3217`, `#3218` and `#240`): claim
  the canonical issue through hub-fronted `SharedRecords` and the tracker
  fence, inspect bounded redacted logs via `parse-ci-log.ts` and
  `probe-base.ts` under hypothesis, time and ADR-0021 outbound budgets, and
  exit in a closed outcome: `code-regression` (draft pull request with a
  seen-to-fail test and `## Evidence`; ordinary `drive-pr` loop; a person
  merges), `ops-or-env` (no pull request; `parked-decision/v1` `Do` card on
  `pickup@owner/name#KEY` with manual steps, never mutating operations),
  `flake` (evidence plus capped rerun and flake-rate escalation), or
  `uncertain` (evidence-derived hypothesis ledger framed as `Investigate`,
  removed or redacted when its evidence expires).
- **[Host-health](../GLOSSARY.md#host-health) read-only ops framing**
  (after `#3220`): turn silent-host and
  host-health hub telemetry into deduplicated framed `Do` or `Investigate` ops
  cards naming affected hosts, unfinished follow-ups and local recovery
  commands, with no cross-host SSH or remote mutation.

Done when a non-PR failure of a
[watched workflow](../GLOSSARY.md#watched-workflow) wakes an enrolled owner
host through the hub's `changes` feed without adding App permissions or
storing raw logs on the hub, and a missing, unreadable or failing
consumer-defined sanitizer fails visibly without leaking output. Expiry
removes or redacts stored observations and launch and decision records on
each host and re-reports redacted launch records so the hub's report copy and
`hub_feed_projections` fold are recomputed. Each host's own expiry job
removes or redacts evidence-derived tracker text its passes or reconciler
posted under that host's tracker identity, the owner-leased reconciler does
the same for text it posted, and unknown-identity text is flagged for a
person. The evidence record ID and CI run link stay when evidence expires,
and the outcome log and its JSONL copies are never redacted and carry no
evidence-derived text. The reconciler maintains one canonical issue per cause
across recurrences and closes it on a complete passing run that covers the
failing job, a claimed investigation pickup terminates cleanly in each closed
exit outcome with draft-only pull requests and framed `Do`/`Investigate`
cards, and silent-host telemetry produces a framed ops card without remote
host access.

### 63. Enterprise hub authentication and per-contributor dispatch

Teams of 20 to 50 engineers adopting the hub alongside headless repository
owner hosts lack browser sign-in without a shared private-network front,
bottleneck on manual `jig hub approve` enrollment, risk owner-lease churn from
sleeping contributor laptops, and have no way on `/feed` for contributors to
inspect their own workstation capacity without seeing peers' private hosts.
[design/hub-enterprise-auth.md](hub-enterprise-auth.md) has how it works,
reopening
[ADR-0016](../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md#2026-12-15--hub-native-human-sign-in-self-enrollment-contributor-mode-and-host-owner-feed-scope-v110)
at v1.10 while preserving
[ADR-0013](../docs/adr/ADR-0013-records-not-a-daemon.md) (host-local dashboards
untouched; new hub SQLite tables registered in
`plugin/shared/records/registry-hub.ts`) and
[ADR-0028](../docs/adr/ADR-0028-a-person-profile-stays-on-the-host.md) (no
`$JIG_HOME/person.yaml` or personal routines synced to the hub). What it will
build, one pull request per wave:

- **Wave 1 — Host-owner-scoped `/feed` visibility and grant revisions:** add
  `owner_viewer`, `owner_eligible`, and `enrollment_mode` on `hub_enrollments`,
  extend `hub_viewer_grants` with tri-state `fleet_scope` (`none | owned | all`),
  persisted `grant_revision`, and `source`, migrate existing static settings
  grants to `fleet_scope = "all"` (absent `fleet` parses as `"all"`, explicit
  `fleet: false` as `"none"`) so existing front deployments keep their current
  facts, enforce field-level `public`/`fleet`/`machine` scrubbing across every
  `/feed` operation (`hello`, `snapshot`, `changes`, `log.rows`, `receipt.get`,
  `thread.get`, `projections`, `health.feeds`) for Relay's Work and Health
  views, and encode `grantRevision` plus HMAC-authenticated prior scope in
  `FeedCursorData` to emit explicit `scopeInvalidation` on grant narrowing or
  host revocation.
- **Wave 2 — Portable `HumanAuthPort`, `"auth"` listener, session storage, and
  GitHub OAuth provider:** after Wave 1's visibility filtering, add
  `HumanAuthPort` in `plugin/hub/core/human-auth.ts` (zero `bun:`/`node:`
  imports, held by `scripts/check-portability.ts`), extend `ServingPort` (4th
  `"auth"` listener, cookies, CSRF headers, `setCookies`) and `OutboundPort`
  (`idpRequest`), add `hub_auth_flows` and `hub_human_sessions` with sealed
  verified OIDC groups claims (keeping sessions out of `backup.ts`), implement
  `__Host-` session cookies with HKDF-derived keys, atomic flow consumption,
  session rotation, PKCE/state/CSRF checks (only `/auth/login` and
  `/auth/callback` unauthenticated, flow-cookie validated), logout,
  `jig hub revoke-viewer` (revoking owned hosts by default), `reverifyGrants`
  with stored sealed claims, owned-host scope reconciliation/revocation on
  withdrawal, the reserved `front:` viewer namespace with migration, and
  cookie-authenticated `/feed` over Wave 1's filter; ship GitHub OAuth
  verifying immutable `github:<numeric-id>` and live repository permissions
  via the hub's GitHub App (`Metadata: read`), and add
  `auth.mode: front | hub | both` listener-isolation checks in
  `jig doctor hub`.
- **Wave 3 — IdP-verified host self-enrollment and `POST /v1/leave`:** before
  enabling self-enrollment, enforce `owner_eligible = 1` across `hello`,
  `/v1/renew`, `release-owner --to`, `sealOwnerUndo`, and
  `set-owner-eligible`; extend `hub_joins` and `JoinGrant` with `ownerViewer`,
  `enrollmentMode`, and `ownerEligible`, bind self-enrolled host IDs to
  `ownerViewer` with atomic `409 host-conflict` guards in `redeemJoin`,
  implement `/auth/enroll` with typed join-code and host
  `publicKey`-fingerprint confirmation, fresh live write-permission checks at
  approval and redemption, atomic per-viewer and hub host caps in both
  `approveJoin` and `redeemJoin`, pinned hub fingerprint verification
  against an independently obtained `--fingerprint`, `host.trusted_proxy_header`
  for proxied `/v1/join`, `POST /v1/leave` with a retryable local revocation
  intent for `jig hub leave`, `/auth/hosts` self-revocation, and
  `jig hub revoke --owner <viewer>`.
- **Wave 4 — Contributor-only dispatcher mode and simultaneous fallback
  throttling:** after Hub Wave 2's `owner-leases-v1` and `silent-host` and
  Wave 3's `owner_eligible` fence, add `mode: contributor` machine-file
  shorthand (defaulting `owner: false`, refusing `owner: true`,
  `owner_release_proof`, and owner-only stages, requiring `serve[]` and
  filtering pickup, rearm, and follow-up candidates to `serve[]` identities),
  distinguish contributor laptops in `silent-host`, add signed `503
  hello-busy` + `error.retryMs` load shedding, full-jitter exponential hub
  reconnect backoff, and `budget-counts-v2` tiered fallback budgets (with
  legacy-safe per-host v1 divisors) plus contributor outage austerity.
- **Wave 5 — OIDC provider for enterprise IdPs:** add portable HTTPS-only OIDC
  discovery, JWKS caching, Web Crypto JWT verification in
  `plugin/hub/core/human-auth-oidc.ts` via `OutboundPort.idpRequest` (blocking
  private addresses and redirects), fail-closed `auth.oidc.group_grants`
  mapping against stored sealed `groups`, and mandatory
  `auth.oidc.forge_login_claim` verified against the hub's GitHub App for
  self-enrollment.

Done when a contributor signs in via GitHub OAuth or OIDC without a
private-network front (while front-authenticated deployments keep working
unchanged), self-enrolls a workstation scoped to verified write repositories
with pinned hub identity and audit records, runs in contributor-only mode
without acquiring or thrashing owner leases across 50 simulated hosts losing
and regaining hub connectivity, sees their own host's `fleet`/`machine`
capacity alongside shared `public` work on `/feed` without seeing any peer's
private host, and `scripts/check-portability.ts`, `scripts/check-records-registry.ts`,
listener-isolation checks, and planted-secret telemetry tests all pass.

### 26. `init`: setting a repository up for Jig

A repository adopts Jig by hand today: read the configuration reference,
write `.config/jig.yaml`, or copy the audit's starter configuration out of
the sheet. [design/init.md](init.md) has how it works: one detector shared
with the audit's configuration fit, a run that derives every value the
repository states, asks at most five questions for the rest, writes the
overlay with its evidence, enables the plugin for everyone who clones, and
checks the result the way the audit will; the audit measures, init writes.
What it will build, one pull request per step:

- **The skill**: `plugin/skills/init/` with `init.ts` (derive, ask, write,
  check) on the shared detector (`packages/harness/src/shared/detect.ts`), which learns the
  changelog file, the label taxonomy and the title convention, the `fields` on
  the configuration fit's findings so init can sort them, refresh mode
  after a plugin release, tests from a plugin copy against fixture
  repositories with and without a configuration, the lifecycle-map row and
  the README table row.
- **The pointers**: the adoption pages, setup's next step, the audit's
  `remedy: init` marker and the sheet's command, and the configuration
  fit's finding for a file written under an older plugin than the last
  field-adding release.
- **Project-level enablement** in the host settings files.

Done when a fresh clone with no configuration runs `/jig:init`, commits
what it wrote, the audit's configuration fit reports no finding about a
field init derived or wrote, every other finding is reported with its
remedy, and the brownfield and greenfield pages send a new repository
there first.

### 3. The kickoff family

The greenfield kickoff becomes a living skill instead of a frozen seed, with
the skills it calls, written for Jig and free of third-party lineage. Each
moves in from where it is kept today, and that copy is deleted in the same
rollout:

- **`kickoff`**: the project bootstrap (requirements, architecture,
  red team, synthesis, repository bootstrap, plan review, developer
  documentation, scaffolding, agent hierarchy, implementation plans, tracker).
  It replaces `seeds/project-kickoff/`, which is an older copy. M6's PRD and
  architecture templates and the kickoff's own are merged into one of each.
  The opinions M6 leaves out (tiers, model routing) belong in the skill, not
  the module; its red-team phase runs
  [`red-team`](../plugin/skills/red-team/SKILL.md), which holds the
  personas. M6's PRD and architecture templates move into the
  skill (`templates/`), moved and not copied, and M6's README links them there
  ([the module contract](../modules/AGENTS.md#the-module-contract)); the
  NOTICE entries move with them.
- **Plan review**, folded into `review`, which already accepts a plan
  document: dependencies and critical path, completeness, simplification and
  effort checks.
- **`upgrade-deps`**: grouped, changelog-driven dependency upgrades (the
  majors an update bot cannot do alone), opened through `do-item`'s
  pull-request policy and driven by `drive-pr`; the runnable side of M1's
  pin-and-update rule.
- **`design-brief-builder`**: two copies have diverged; merge the source's
  `failure-modes`, `bundle-contract` and `creative-latitude` references into
  this one.

[adoption/greenfield.md](../adoption/greenfield.md) then points at
`/jig:kickoff` instead of the seed.

### 8. The audit experience: what is left

The audit sheet, the decisions round trip, profiles as targets, the trend
across past records and the starter configuration are in the
[audit skill](../plugin/skills/audit/README.md).
What its [design](audit-experience.md) still holds:

- **Greenfield**: an audit run at the end of the kickoff's repository
  bootstrap leads with the profile check and leaves out modules outside the
  profile; the kickoff family (item 3) calls it.
- **Calibration into the reflection store**: each _this is wrong_ decision
  becomes a finding about the `audit` skill in the
  [reflection store](../plugin/skills/reflect/README.md).

Done when a kickoff run ends with the greenfield check and a _wrong_
decision reaches the reflection store.

### 18. The jig-harness.dev website

`website/` renders this repository's documents as a designed site (Astro, a
static Cloudflare Worker), open to every reader and to search engines;
[design/website.md](website.md) has
how it works and what is left. Done when:

- a gate checks the contrast of every text pair and every hover and focus
  state, in both themes;
- search works on a phone, and the plugin page shows one agent's steps at a
  time;
- the adoption page shows an audit sheet of Jig's own audit, with a direct
  link from the home page.

### 52. Present Jig through its delivery line, told in three layers

A reader should learn in one screen what Jig does for a team and who
merges. [The website design](website.md#the-message-the-delivery-line)
sets the message: the delivery line comes first; what runs by itself, what a team
gets and what it is built from order the site. The home page tells one
work-item loop, with a direct path to the audit for a team adopting one
module at a time. The [epic](https://github.com/jig-harness/jig/issues/1019)
holds this work.

Review the [Relay website handoff](prototypes/relay-website/README.md)
and [scorecard](prototypes/relay-website.scorecard.md). Obtain a person's
acceptance of the rendered design and the opening, step and capacity copy
on [#1066](https://github.com/jig-harness/jig/issues/1066). Wait for an
explicit start for [#1067](https://github.com/jig-harness/jig/issues/1067).
That work changes README.md, FACTORY.md, FEATURES.md and the site together,
including their parsers and tests. The design names what moves down a level and the
Protocol's page routes; its generation and rendering belong to the
[Protocol design issue](https://github.com/jig-harness/jig/issues/1016).
The unrelated [website sync-record fix](https://github.com/jig-harness/jig/issues/989)
remains separate.

Done when the accepted design is built, every capability is placed in one
layer and marked shipped or planned, the home page tells one loop from
work item to merge-ready pull request with a person merging, the audit is
one step away, and the site and parser gates pass. Unattended-operation
claims stay in On the roadmap until item 33's live-host checks are recorded.

### 38. One look for Jig's pages

The pages Jig's tooling draws pick their own colours: the dispatch
dashboard wears Jig's look in light and dark, the decision, explainer and
audit sheets share a neutral blue in light only, and the code-stats report
has a blue of its own. [design/ui-theming.md](ui-theming.md) has how it
works. What it will build: one set of colour names with a light and a dark
value each (`plugin/shared/theme.ts`, the dashboard's values), with every
text-on-background pair held to WCAG AA; the dashboard, the sheet kit and
the code-stats report reading their colours from it; dark mode for the
sheets; Jig's mark as every page's icon; and a test that the site's shared
colours agree. One pull request, the design's first step.

Done when every page Jig's tooling draws takes its colours from
`theme.ts`, follows the reader's light or dark setting, carries Jig's mark,
and each genre's contrast test holds its light and dark pairs.

### 41. Configurable issue attributes: type, priority and size

The stores for an issue's type, priority and size are built
([Tracker facets chapter](../plugin/protocol/tracker-facets.md)); the Protocol chapter stays
provisional until item 41 is done. What is open:

- the live runs of Jira's issue-type and custom-field stores and Linear's
  estimate store ([#892](https://github.com/jig-harness/jig/issues/892));
- one issue opened from the bug form, confirming it is filed as a Bug, and
  one filed through `report-bug.ts` from a draft whose labels include `bug`,
  run with an account and a `gh` that can set the native issue type (when
  the typed create fails, the script retries without the type only if the
  error names the type and an issue listing establishes that no matching
  issue was created; when filing still fails and creation may have occurred,
  the failure report checks the listing and reports the existing issue's URL
  if found, offers the bug form only when the listing establishes absence,
  or reports an unknown outcome to check by hand whenever the listing is
  inconclusive, including an unreadable response or a window filled with
  newer issues),
  confirming the filed issue reads back with the native type `Bug` and
  without the `bug` label (the form declares its own type, so it cannot
  stand in for the script);
- a person's step on Jig's own organization: retiring GitHub's default Task
  issue type ([#1830](https://github.com/jig-harness/jig/issues/1830));
- a person's acceptance of the delivered scope on
  [#518](https://github.com/jig-harness/jig/issues/518), plus an explicit
  waiver there for any acceptance check above that is waived rather than
  run.

Done when each acceptance check above has either a recorded result or an
explicit waiver on [#518](https://github.com/jig-harness/jig/issues/518),
GitHub's default Task issue type is retired on Jig's own organization
([#1830](https://github.com/jig-harness/jig/issues/1830)), the delivered
scope is accepted on [#518](https://github.com/jig-harness/jig/issues/518),
and the chapter is marked stable.

### 43. Consumer actions: which Jig changes a repository must act on

A Jig release sometimes asks something of the repositories that use it: a
runbook that describes old behaviour, a configuration key to change, a plugin
source on a machine. Today a person reads the changelog by hand and tests each
entry against the repository, nothing records which release a repository has
already taken, and Jig's follow-up cannot tell which repositories a change
affects, because Jig names none. [design/consumer-actions.md](consumer-actions.md) has
how it works. What it will build, on the **consumer actions** change notes
declare and the record the release step derives from them
(`plugin/consumer-actions.json`): a repository records the version it last
reconciled with (`jig.reconciled`,
[ADR-0017](../docs/adr/ADR-0017-a-repository-records-the-jig-version-it-reconciled.md));
`jig reconcile` reads the record between that version and the installed one (machine actions are checked on every host regardless), tests each action against the repository and reports
required, advised, needs-a-look and not-applicable with file and line
evidence, and files the repository's own tracker items only for what a person
approved; a `reconcile` dispatch stage runs it per dispatched repository and
notifies once per new required entry, so a machine's dispatch file is the
list of consumers; the consumer arm of Jig's follow-up reads its result; and
`/jig:jig` points at it for what changed.

Done when a fixture repository and changelog produce a required, an advised
and a not-applicable entry with evidence and file nothing unapproved, a
dispatch tick notifies once per new required entry, the consumer arm of Jig's
follow-up no longer needs to be told which consumers are affected, and `/jig:jig` no longer sends a reader to read
the changelog by hand.

### 27. Work types: depth by kind of work

Every item runs the same stations at the same depth, and the kinds of work
Jig already knows (`labels.bug`, `batch_sizes`, `hitl`, the taxonomy's
closed `types` list) are read in scattered places or not at all.
[design/work-types.md](work-types.md) has how it works: the type derived
from the taxonomy's types family, the tracker's own type or a conventional
title prefix, never asked when derivable; one depth table per type with
defaults a repository overrides field by field; a type lowering depth only
where no flag, catalog review or gate raises it; an unknown type getting
the strictest value of every field. What it will build, one pull request per step:

- **`do-item` reads the row**: the pattern pre-scout, the review tiers and
  skip threshold, the change note, the body sections and the spike's `hitl`
  default move to the table, with a `task` fixture showing the lighter path.
- **`work-batch` and `file-issue`**: batchability from the row; the type
  written at filing.
- **The required check** that refuses a pull request whose item is
  of type `unknown` or links no item, reading its script and the type mapping from
  the base branch rather than the head, with a workflow template and the
  setup that makes it required.
- **The lifecycle map's column and M9's audit criterion.**

Done when a task-typed issue reaches its pull request with the depth its
row gives, a feature keeps every gate it has today, and the three former
conditions have no reader outside the table.

### 23. Seed review lenses

`review` runs [review lenses](../GLOSSARY.md) from one file each, and
ships the seed lens `jig.swallowed-failure` for M15; the other rules Jig's
modules state that no gate can judge have none yet.
[design/review-lenses.md](review-lenses.md) has how it works. What is left:

- **`jig.test-gap`** for M14.
- **`jig.stale-comment`**, after M4 gains its rule for comments in code.
- **`jig.type-invariants`**, after M15 gains its rule for types.
- **Measurement and promotion**: a lens's findings on pull request threads
  counted into M8's parity report, one row per lens version, and a lens
  promoted to blocking only with the measurement that cleared the bar.

Done when `review` runs every seed lens a diff triggers and says why it
skipped the others, each seed lens's eval fixtures have passed live, and the
tallying script turns a fixture set of threads into one parity row per lens
version.

### 25. Dependency-review feedback

A tool that reviews what a pull request does to the repository's
dependencies (Socket is one) reports through a check run and one summary
comment, and raises no review thread. The loop's CI verdict already counts
that check run like any other non-reviewer check (`ciVerdictOf` in
`packages/harness/src/skills/drive-pr/lib/status/evidence.ts`), so a failing one
reads as failing CI whether or not the repository requires it; what the loop
does not do is read the alerts as findings
([AI reviewers](../plugin/EXTENDING.md#ai-reviewers) says why). What it will
build, one pull request per step:

- **Read the report**: a dependency reporter is configured by its login and
  check name, and read by a format of its own, the way a
  [severity format](../plugin/EXTENDING.md#severity-formats) is: only from
  comments and checks that login posted. Socket is the first built-in, checked
  against its real comments and check runs.
- **Alerts become findings**: each alert the report carries is a finding that
  names the package and the alert, with its severity mapped onto `blocker`,
  `high`, `medium` and `low`. It enters the loop through the path summary
  comments already use, so the decline ladder and a top-level answer apply
  unchanged.
- **Scores stay advisory**: a report's scores (supply chain, quality,
  maintenance, license) appear in the drive's status and the pull-request
  plan, never as findings, with no threshold that turns a score into one.
- **A failing check does not block by itself**: the reporter's check run
  leaves the overall CI verdict, and only its alerts carry weight, as
  findings. A check the repository's effective CI policy requires (listed in
  `ci.required_checks`, or required by branch protection when that is unset)
  keeps that requirement.

Done when a drive on a pull request whose report carries an alert with a
severity answers it as a finding, a report with scores and no alert adds none,
and a failing reporter check with no alert does not hold the drive back,
unless the repository's effective CI policy requires that check.

### 22. Merge conflicts, measured

The replay, live record and [M11/M12 practice](merge-conflicts.md) measure
where parallel work conflicts, expose the result in the audit and cross-PR
scoreboard, and feed each hotspot into the reflection store as a finding
whose class is its cause. What is left concerns only how Jig keeps its own
plan:

- **One file per roadmap item** follows only if the report shows the plan
  or the roadmap conflicting where items are added or removed side by side
  (`append` or `adjacent` hotspots, which now also arrive as reflection
  findings of those classes).

Done when a history report over a window of parallel work on Jig has shown
whether the plan or the roadmap has such hotspots, and one file per item has
then become a plan item of its own or been dropped.

### 17. Corrected designs for the existing modules

Practices a working repository validated, for modules that exist today:

- **M10 and M11**:
  - a ledger of out-of-tree work that blocks promotion.
- **M0, M4 and M5**:
  - a reference generator for the model roster, when the working tool moves
    here;
  - files that change only with an approved decision record.

Done when each module states the practice with its mappings and criteria, and
a re-audit of Jig scores them.

### 10. Values the skills still assume

Move into configuration when a consumer needs them:

- the git remote: the delivery skills read it from `repository.remote`
  (default `origin`), but `review`, `review-reflections`, `reflect`,
  `code-stats`, `changelog` and the audit's `config-fit.ts` still read
  `origin` directly; they move onto the same setting, through
  `remoteName()` in `shared/consumer.ts`;
- the markers of Jig's own finding format (`ai-review-backlog`,
  `ai-review-round`, the leading `ai-review-*` comments) are fixed, and the
  summary-comment markers default to `<!-- ai-code-review -->` and
  `ai-reviewed-sha`: they become settings with neutral defaults, set to the
  current names first in the repositories whose reviewer writes them.

### 11. Jig's own Simplified Technical English linter

`decide`'s `ste-lint` is a faithful TypeScript translation of a third-party
Python linter, kept output-identical to it. Rewrite it as Jig's own
implementation of the same writing rules, free to deviate where Jig's
rules differ (for example by folding in the corrections its wrapper applies
today), and keep crediting the original
([Credits](../plugin/RECOMMENDED-SKILLS.md#credits)). The parity record and the
golden files from the Python linter then retire with the translation.

### 20. `code-stats`: a reference set and audit evidence

The [code-stats skill](../plugin/skills/code-stats/README.md) classifies a
repository's files from conventions, attributes, its test runners'
configuration, its `code_stats` configuration and a classify command. What
is left:

- **A reference set** of public repositories (a Python service, a Go
  module, a Rust workspace, a Java build, a JavaScript monorepo), each run
  recorded with its commit and its results beside it, as
  [the audit's calibration](../plugin/skills/audit/calibration/) is, so a
  change to a rule shows what it moves.
- **Audit evidence**: `jig:audit` reads `--json` (schema `code-stats/v1`)
  for the criteria that need a measure: the test-to-code ratio, the
  generated share, the scaffolding size, and a large unclassified share as a
  finding about the configuration.

Done when the reference set's recorded results are checked by a test, and
an audit sheet cites code-stats figures as evidence.

### 21. `changelog` skill: several artifacts

The [`changelog` skill](../plugin/skills/changelog/README.md) is the
runnable form of [M16](../modules/M16-releases-versions/README.md) for a
repository with one released artifact. What is left:

- **Several released artifacts in one repository**, each with its own
  changelog, version, tag prefix and release paths: a `changelog` section
  that lists artifacts, a note's front matter naming the artifacts it
  reaches and the bump for each, a release run that releases each artifact
  whose notes wait as one version of that artifact, and tags that carry the
  artifact's name. A note reaching no artifact stays the repository's
  choice (Unreleased, or none). Done when a monorepo with two packages
  releases them independently through the action, and the single-artifact
  configuration keeps working unchanged.
- **Other CI providers' templates** beside GitHub's workflow template, when
  a repository needs one.

### 28. `verify` and `debug`: evidence before claims, and a bounded debugging protocol

A claim that the tests pass points at nothing, and a failure whose cause is
not named gets a fix, then another. [design/verify-and-debug.md](verify-and-debug.md)
has how it works: an evidence record tied to the tree hash, with the test
counts from the runner's report and an expected-failure mode for M14's
seen-to-fail; a `verify` skill that records and a pull-request policy that
refuses a push without a record; a `debug` skill that reproduces,
attributes on a fresh base, narrows, keeps a hypothesis ledger, fixes, and
stops after a budget with the ledger posted where the work is tracked.
What it will build, one pull request per step:

- **`verify`**: the skill, its README, the lifecycle row, the M14 link.
- **Evidence collection**: a resource collection kind that removes records,
  their output and moved-aside reports past `verify.retention_days`, with
  receipts; until it lands, `verify.retention_days` is read and nothing is
  removed.
- **`do-item` and `fix-ci` record and require**: the policy refusal, the
  body's evidence section, the seen-to-fail requirement by work type (item 27).
- **`debug`**: the skill, the ledger, the budget, the hand-off from
  `fix-ci`, tests with a fixture whose failure needs attribution and one
  whose budget runs out.

Done when a pull request `do-item` opens carries an evidence section for
the pushed tree, `fix-ci` hands a surviving test failure to `debug`, and a
drive's repair round ends with a posted ledger when the budget runs out.

### 24. Resource garbage collection for a developer machine

A machine that runs many worktrees fills with what their sessions leave
behind (fixture processes, scratch directories, container volumes and images,
merged branches, tool state), each kind cleaned by its own script on its own
schedule or by nobody.
[design/resource-gc.md](resource-gc.md) has how it works: one runner, one
contract (a lifecycle predicate decides, age only guards, report first, fail
closed, a receipt per run), kinds a repository enables with its own facts,
and a machine layer for the schedule. What it will build, one pull request
per step:

- **Finish the first rollout**: move in the operated worktree reaper and its
  scheduler tests, with the creating/opening tool taking the shared session
  lock, and retire the working repository's copies in the same rollout.
  Coordinate tool-state creators with collection admission before enabling
  retirement; its legacy reaper lock excludes only other reapers.
  Validate its weekly job through the installed command before starting
  the later kinds. Worktree collection stays disabled until this
  integration, except for a worktree Orca manages, which `jig gc` collects
  through Orca, and a worktree an agent tool makes under the clone's
  `.claude/worktrees/`, which it collects with git.
- **Containers, volumes and images**, keyed to the compose projects the
  worktrees derive, and the machine-level dangling images and build cache.
- **Branches** merged as the forge records it (squash merges included) or
  into the base by ancestry, with the remote branch gone.
- **Process rollout**: validate persistent test fixture registration and
  collection on a host running suites in several worktrees. Cover native
  launch trees whose descendant membership remains unknown, keeping those
  scopes until their registrations can prove every holder gone.

Done when a working repository's weekly sweep is the installed `jig gc`
job, its own reapers and installers are gone, and the report names each
resource's proof before anything is collected.

### 7. The Notion store, run against Notion

The [Notion store](../plugin/skills/reflect/README.md#notion-store) is built and
passes the conformance suite against a local fake of the Notion API. What
is left is the run against Notion itself, which waits on a person who holds
a Notion integration's token: with `NOTION_TOKEN` and
`JIG_NOTION_LIVE_PARENT` (a scratch page shared with the integration) set,
run `bun test tools/packages/harness/reflect/notion-live.test.ts`, then fix
where the fake and Notion disagree, in both.

Done when that test passes, and a repository reflects into a database `init`
created using only `NOTION_TOKEN` and `reflection.notion.database`.

### 45. Distribution: a common setup entry point

A person installing Jig must find the marketplace address and prepare its
prerequisites. The [distribution design](distribution.md) starts with one
shell and PowerShell setup path for macOS, Linux and Windows. It will inspect
the machine without writes and obtain explicit consent before provisioning
missing prerequisites. Once those tools exist, it will check registrations
and authentication before plugin or profile writes, then install through the
agent tool's own marketplace, preserving existing sources and pins. Scheduler activation stays
separate. An own Homebrew tap is a candidate only after this path is validated;
other catalogs wait for component, identity and update compatibility evidence.

Done when fresh and repeated installs work on the supported platforms,
existing pins and custom sources survive, failures leave a usable installation,
and the install guide names the validated setup path. The design records the
conditions for considering a tap without adopting one ahead of that evidence.

## Later

- **Jig Procedures.** Compare maintenance checks with and without a model
  on the same historical Jig changes. The [design](procedures.md) covers
  custom checks, pinned catalogs and local outcome reports. Start with
  unnecessary full test runs and drift between documented defaults and
  behavior. What is left is to run the study
  ([#3332](https://github.com/jig-harness/jig/issues/3332),
  [how](../tools/procedures/study/README.md)). In the frozen range too few
  cases can give a complete pair: the CI readers accept only routing rules
  they know and most of those commits hold others, and few changes touch a
  probed machine setting. So the readers have to cover older rules and more
  settings, or the range has to be another one, before a run is worth paying
  for. It also waits for a pay-per-token model account on the host and a
  named independent grader. Done when a blinded comparison reports the added
  and lost findings, false alarms, costs and missing evidence for each
  procedure.

- **Jig Exchange.** Let teams inspect shared extensions before choosing
  what to run. The [design](exchange.md) starts with a local preview in
  the Procedures pilot. Done for the pilot when a pinned example shows
  its requirements without executing code or contacting its author.
  Public discovery depends on demand, a curator and separate approval.

- **Command store for tracker facets.** Let a repository supply a command
  per facet when the tracker cannot represent that facet in its own fields
  or labels. Build it when a repository names the facet it needs, following
  the [command store design](tracker-facets.md#later-the-command-store).

- **Dashboard overview.** Show team goals, issue groups beside their pull
  requests, running work and decisions waiting for a person. The overview
  explains progress and waiting from recorded facts. People confirm actions
  in their browser and can use a phone for actions other than merging.
  The optional local unlock is on by default.
  [The design](priorities-and-overview.md) covers the overview and its actions.
  The [overview design round (#1182)](https://github.com/jig-harness/jig/issues/1182)
  waits for the four-week Stage 1 stability review (#541).

- **Scheduled-failure reconciliation.** Move an operated reconciler onto the
  existing tracker interface, following the
  [design](scheduled-failure-reconciliation.md). M11 states the per-cause
  issue lifecycle and announced flood breaker; implementation remains open.
  Done when evidence-only tests feed separate triage, retries and overlapping
  runs preserve one issue per cause, and suppression and genuine recovery
  are verified in a consumer with the source copy retired.

- **Jira store for reflections.** One issue per finding, of a custom issue
  type with fields for class, severity, target, harness, model and Jig
  version; the event kept as an issue property. Its shape and open questions
  are in [design/reflection.md](reflection.md#jira-store-future); build
  it when a team that tracks its work in Jira needs it.
- **A repository's theme.** A `ui` section with an accent colour and a
  mark, the rest of the colours derived from the accent so that contrast
  holds in both modes, applied by the dashboard's server and written into
  each sheet. Its shape is in [design/ui-theming.md](ui-theming.md#a-repositorys-theme);
  build it after item 38, when a team that uses Jig asks for it.
- **More skills.** `scaffolding-update` (keeps agent instruction files in step
  with decisions and audits them; M0), with its paths as configuration; and a
  SOLID-principles review skill, once its generic procedure is separated from
  the stack-specific checks it carries.
- **Tracker planning.** Prioritisation, a review-debt report and a skill that
  applies approved learnings, as skills on the tracker interface, where the
  procedure is generic rather than one organization's workflow. Epic planning
  is item 56. Epic acceptance and delivery are item 61.
- **A forge interface.** GitHub is the only forge: the skills that work on
  pull requests call `gh` directly. An interface on the tracker's model (pull
  requests, review threads, checks and required checks, labels and comments),
  with the GitHub implementation behind it, then GitLab as the second; build
  it when a team on another forge needs it. What it covers is in
  [plugin/EXTENDING.md](../plugin/EXTENDING.md#forge-github).
- **CI logs from other providers.** `fix-ci` finds and downloads a failed run
  through GitHub Actions only (any CI's saved log already works with
  `--log`); a provider interface for those two steps.
- **Windows for `drive-pr` and `do-item`.** The remaining acceptance work is
  an **authenticated workflow**: run a real pickup, draft pull
  request, driven round and stop on Windows under Claude Code and under
  Codex with PowerShell. The deterministic smoke uses local fake services;
  it does not certify the agent and credential integration. Fix what the
  authenticated run finds, and remove the corresponding validation limits
  from the skills' READMEs. Cancellation uses captured process identities
  within the cooperative scope recorded in
  [ADR-0008](../docs/adr/ADR-0008-windows-cancellation-uses-captured-process-identities.md).
  **Fixture throughput** also remains: optimize the named multi-round,
  long-CI drive and large post-retirement census fixtures until they fit their
  existing native Windows test budgets, then lift their named skips.
- **Gates and workspace infrastructure.** Cross-worktree locks and
  test infrastructure, remote gates, and a runnable form of
  [M12](../modules/M12-parallel-agent-ergonomics/README.md)'s workspace lifecycle
  for runtimes other than Herdr and Orca, which have one
  ([Herdr](../tools/herdr/README.md#the-worktree-hooks),
  [Orca](../tools/orca/README.md)).
- **Orca: what is left.** The [Orca workspace tool](../tools/orca/README.md)
  and the launcher's `orca` provider open an issue's branch as an Orca
  worktree, on a machine or on a paired Orca server, with the create hook
  run and the agent started once per issue. Still open:
  - the agent's start is recorded on the launching machine
    (`~/.jig/orca/kickoff/`), so two machines opening one issue on the same
    server each start an agent; record it on the server, as the Herdr tool
    does on its host, once Orca offers a place to keep it or the tool runs
    there;
  - `remove` parks reflection findings only when the clone is on this
    machine; on a server's host it reads the worktree's journal over SSH
    and refuses while unsent findings are in it, leaving the parking to a
    reflection run there. Run the journal there, as the Herdr tool runs on
    its host;
  - a hook on a server's host runs as one SSH command under the call's
    deadline, with nothing from Jig there to supervise it: a hook that
    outlives the deadline, or starts a child that outlives it, is left to
    the host, where on a machine the shared supervisor ends the hook's
    whole process group. Supervise it there too, once what the host must
    provide is decided: `bun` for the shared supervisor, as the Herdr tool
    asks of its hosts, or a supervisor in the host's own shell;
  - the board card (`plugin/shared/orca-board.ts`) could link the
    tracker's GitHub issue with `--issue`;
  - a worktree created in the Orca app gets Orca's branch name and Orca's
    own setup hook, not the repository's convention and create hook; say in
    M12's mappings how a repository's `orca.yaml` setup script and Orca's
    branch-prefix setting approximate them, once validated in a consumer;
  - the drive, pickup and review skills checked inside Orca worktrees on a
    server, as [#1310](https://github.com/jig-harness/jig/issues/1310) does for Herdr;
  - the tool and the launcher's Orca provider on Windows: the tool drives
    its host with `sh`, `test` and `mkdir` and, on this machine, supervises
    its hooks through `/proc` or `ps`
    ([CONTRIBUTING.md § Toolchain](../CONTRIBUTING.md#toolchain) records
    the gap), so a Windows host needs those steps in its own shell first,
    and the provider tried there once it has them.
- **The mailbox as every session's inbox.** The
  [drive mailbox](../GLOSSARY.md) reaches a drive's driver only, and the
  dispatcher's one nudge, the `continue` it types into a session whose usage
  limit has reset, is a keystroke into that session's terminal. Open the
  mailbox to every session the line starts once a second mechanical nudge
  exists that needs it.
- **Change-area consumer lint.** The `lint-consumers` check moves into the
  [change-areas skill](../plugin/skills/change-areas/README.md): the path
  lists in agent rules, hook configuration and CI workflow triggers checked
  against the catalog, so a consumer that restates an area's globs fails when
  they drift ([M3](../modules/M3-change-area-catalog/README.md) lists it as
  future). Bring it in with its tests, and its consumer-specific path lists
  as the repository's configuration or composer.
- **The resolver in the delivery skills.** When a repository declares
  `drive.change_areas_catalog` and no `drive.validation_plan_command`,
  `drive-pr` and `fix-ci` take their validation plan from the change-areas
  resolver instead of `gates.command` alone, as `review` already does for
  its mandatory reviews. Done when a repository with only a catalog gets
  the catalog's plan in a drive round and in `fix-ci`, with a test for each.
- **Bun's linter and formatter.** A linter reports code that breaks a rule;
  a formatter rewrites code into one consistent layout. Jig uses Biome, a
  single tool that does both, for its TypeScript and JSON. Bun is adding its own:
  `bun lint`, which accepts the rules of ESLint and oxlint (two widely used
  JavaScript and TypeScript linters) including rules that use type
  information, and `bun fmt`, which formats as Prettier (a widely used
  formatter) does. They could replace Biome: one development dependency
  fewer, and rules that read the types in place of Biome's experimental
  ones. Evaluate them once they ship in a
  stable Bun release: port the rules in
  [tools/quality/grit/](../tools/quality/grit/) to ESLint rules with their
  fixtures; give the ratchet (`tools/quality/ratchet.jsonc`) a counter for
  `bun lint`'s report in place of its `biome-json` one, with fixtures showing
  it counts the same warnings Biome did, and teach it to read the `[lint]`
  section of `bunfig.toml` and count `eslint-disable` comments;
  map `biome.json`'s rule settings; keep Biome, or another linter that reads
  JSON, for the JSON files if `bun lint` still covers only JavaScript and
  TypeScript; decide whether Markdown and YAML are
  formatted, then run both linters side by side for one release before
  Biome goes. M1's and M14's `mappings.md` gain `bun lint` as a TypeScript
  option in the same pull request.
- **Shared test helper.** A shell-command reachability model for testing
  workflow files, once it is separated from the workflow conventions it is
  written against.
- **Module gaps.** Items each module README lists as future: M4's tag-merge
  normalizer and scheduled wiki lint, M3's catalog-to-regex reverse check
  (can be built on the change-areas skill's resolver), a semantic tier for
  ADR rules (M5 with M7/M8), M12's
  probe-for-free port fallback.
- **Module consistency.** M6's stage gates require `status: accepted`, which
  M4's frontmatter schema does not define (it has `approved`), and M6's
  templates lack M4's required fields: pick one vocabulary. M3's two reference READMEs are correct but long and
  hedged; rewrite them to state the rules plainly.
- **Drive loop follow-ups.**
  - `drive-pr`'s CI-repair round should run `/jig:fix-ci`, but that
    skill commits and pushes on its own, while a drive pass must push through
    `finish-round.ts`; give `fix-ci` a mode that stops before pushing.
  - The orphan warning in `scripts/lib/state/orphans.ts` can never fire under
    the default state directory; remove it or make it look in the right
    place.
  - `references/post-fence.md` says its fence probe can go once every install
    of `resolve-review-comments` also carries `drive-pr`. The plugin ships both
    together; decide whether standalone copies still need the probe.
  - The refocus behaviour is enabled on half of `do-item`'s items as a
    comparison. Decide from its results whether it stays, becomes the
    default, or goes.
- **Standalone reference gates.** The gates in M0–M2 and M6–M9 import the
  repository's `lib/`, so a reader cannot copy one alone. Either make them
  self-contained or ship `lib/` as a documented, versioned dependency.
- **History in the plugin's code comments.** Many comments in `drive-pr`
  and `resolve-review-comments` still tell how the code got its shape ("this
  fix", "an earlier version", "the old code") instead of stating the rule;
  rewrite them as their files are next touched, or in one sweep.

## Standing: backflow

Jig keeps learning from the repositories that use it. When one of them
finds a better gate, a corrected design or a new review lens, evaluate it for
Jig and port the corrected design, not the first attempt
([principle 5](../principles/05-learning-loop.md)). A consumer's own values stay
in that consumer's configuration.

## Open decisions

These need a human decision before the work that depends on them starts.

- **Resilience copies of critical rules**: whether a tool-specific instruction
  file may keep a checked copy of a few named critical rules, so they still
  bind when its import of the universal file is missing, or whether M0's
  "duplicate nothing" criterion stands and only asks for the import.
