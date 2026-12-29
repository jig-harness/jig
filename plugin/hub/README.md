# The hub

**What problem this solves.** Several machines that dispatch the same
repositories each read the forge and the tracker for themselves, and none
sees what the others are doing. The [hub](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md) is an optional
service they [enroll in](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md#hub-enrollment). It receives each host's reports for a shared view
of their work. During an outage, pickups and drives can continue directly.
[Leased owner duties](#repository-owners) wait for verified permission.
The [hosted design](https://github.com/jig-harness/jig/blob/main/docs/architecture/hub.md#hosted-design)
would require the Hub for new automated launches and writes.
The design is
[design/control-plane.md](https://github.com/jig-harness/jig/blob/main/design/control-plane.md).

This page is for the person who runs a hub on their own machine, with the
process adapter: `jig hub serve` on Bun, its database a SQLite file. It
covers setting it up, enrolling hosts, receiving webhooks from GitHub and
Linear, observing it, upgrading it, backing it up, rotating its secrets and
recovering it after a compromise.

## What runs

`jig hub serve` runs three listeners, kept apart, each answering only its
own paths:

| Listener | Paths | Where it listens |
| --- | --- | --- |
| Host protocol | `/v1/` | the addresses in `host.listen`: loopback and the private network's interface only, never every interface |
| Webhooks | `/webhooks/<source>`, and 404 to everything else | `webhooks.listen`; a [tunnel](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md) publishes this path and nothing else |
| Feed | the page and the source feed | a Unix socket only the front's user may open, or loopback with a secret the [private-network front](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md) adds |

Its background work (trimming old rows, backing up enrollments, applying
webhooks, [redrive](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md),
and reconciliation) runs as scheduled jobs. Each job's next run is kept
in the database,
so a restarted hub runs it when it was due, and every run happens in a
worker thread with its own database connection: a long run never delays a
webhook's acknowledgement or a host's call.

An enrolled host can send `POST /v1/read` when `hello` advertises
`read-v1`. The request includes `notOlderThan` in epoch milliseconds
and up to 50 entries in `targets`. Use `{kind: "repo", repository}` for
a repository, `{kind: "pull", repository, pull}` for a pull request,
`{kind: "issue", repository, issue}` for a GitHub issue,
`{kind: "queue", queue}` for a Linear team,
`{kind: "linear", id, queue}` for a Linear issue, and — when `hello` also
advertises `read-linear-queues-v1` — `{kind: "teams"}` for the teams the
hub's Linear application sees and
`{kind: "queue-rows", queue, assignees, states}` for a team's cached queue
rows (up to 100 assignee user ids and 100 state names, answered from the
copy alone; the watch credential is refused for both). Repository names use
`owner/name`, `pull` and `issue` are numbers, `queue` is a team key, and a
Linear issue `id` is its universally unique identifier (UUID).
An optional `activeNotOlderThan` sets a stricter confirmation time for
pull requests the hub sees as active: open, with the `drive` label or a
drive a host reported in the last 20 minutes, or a possibly active drive
ledger in the forge conversation. Each pull request's copy
carries an `active` flag, and a refresh of an active one always reads its
review threads and review comments too. The dispatcher checks the
timestamps against its own view of which drives may run or be armed, read
from the drive ledger in the copy's comments; where the copy does not hold
a complete trusted conversation, it uses the active bound.

The answer gives `targets` in the same order, with `null` for an
unavailable copy. The signed JSON body fits within 1 MiB of UTF-8. A
`"deferred"` slot asks the dispatcher to request that target in another
page. An `"oversized"` slot means the copy cannot fit on its own. For open
pull requests, the dispatcher reads those slots individually on the forge.
Each continuation costs one hub request and zero host GraphQL points. Each
individual pull request fallback uses one GraphQL request and reports the
forge's point cost. Its comments use the tick's existing comment reader.

Each copy carries its last authoritative confirmation
time. A failed refresh includes a `failures` entry with its target index
and failure code. A target with a refresh already in flight, or whose
refresh runs out of time, returns its retained copy with an `unreachable`
entry; a host whose read-through allowance for the minute is spent gets a
`rate-limited` one. Such an entry's `cause` says why the copy is stale:
`refresh-late` (no time was left to start the refresh, or it ran out of
time), `refresh-in-flight` (another read of the target holds it),
`refresh-pending` (it already waits on a background read) or
`read-through-budget` (the allowance is spent). A late or unbudgeted pull
request, GitHub issue or repository is marked to be read in the
background, without the call's deadline, unless it already waits on one, so
a later host read finds it confirmed once that background read succeeds;
when that mark fails, the entry
carries `marked: false`. The
dispatcher names the cause on its receipt, and says that nothing scheduled a
background read when the mark failed; an earlier successful mark can still be
pending. A contended store returns a retryable `unavailable` response if
the request cannot complete. When a credential's upstream budget stops a refresh,
that entry carries its `resetAt` in epoch milliseconds, and the answer
includes the latest reset time across the requested targets.

A host read of the held copy starts no upstream requests and costs zero
GraphQL points. When a refresh fits inside the read deadline, it uses the
same governed calls as a background refresh.

What each GitHub copy holds, and what reading it costs the hub's App
when no copy is fresh enough (every REST read is conditional, and an
answer of `304 Not Modified` costs no request of the primary rate limit):

| Target | Facts | Requests | GraphQL points |
| --- | --- | --- | --- |
| Repository | `slug` and `defaultBranch`; `openPulls`; `openIssues`, its open GitHub issues, pull requests left out (null when its open issues and open pull requests together pass 300, since GitHub's issue listing counts both); `assignedIssues` and `assignedLogins`, every open assigned GitHub issue indexed by lowercase login (null when the repository has more than 500 assigned open issues or an issue has truncated assignees, or when the GraphQL read fails for a non-fatal reason), with `issueStores` (`issueTypes` and `issueFields`, complete flag), and each listed issue's confirmed `dispatchRow` written ahead of `repo` so hosts read it without a read-through (skipped on a non-sweep `304 Not Modified` within 5 minutes; the hourly sweep always refreshes it); `recentMerges`, every one merged in the closed-work retention (7 days), from the closed pull requests updated last, with `mergesSince`, the earliest merge time the listing covers (the retention's start, or the start an earlier read held when that read came inside the retention and listed the same merges at the same times, so an unchanged repository's start stays put), `recentMergeTimes`, each listed merge's time, and `mergesCapped` (all null with it); past 1,000 closed pull requests updated within the retention the listing keeps the first 1,000, `mergesCapped` is true and `mergesSince` is just after the last one's update time, since every pull request merged later was updated later too; either listing is null when its listing fails for a reason other than a rate limit or a refused credential, and the rest of the read stands | 1 for the repository, 1 per 100 open pull requests, 1 per 100 open issues and pull requests together (at most 3), 1 per 100 closed pull requests updated within the retention (at most 10), plus 1 GraphQL request per 50 assigned open issues (at most 10, skipped on a non-sweep `304` within 5 minutes) and 1 GraphQL request per 100 extra field values for an issue with more than 25 | 3 GraphQL points per 50-issue page of `HubWorldAssignedIssues` (page 1 includes `issueTypes` and `issueFields`), plus 1 GraphQL point per 100 extra field values of `HubWorldIssueFieldValues` when an issue has more than 25; a skipped read spends 0 points |
| Pull request | Its header (title, state, head, draft, mergeability, null while GitHub computes it, with its merge state and the head and base commit it was computed for, merge and its time, creation and update time, link, author, body, base branch and head, head branch and repository), `labels`, `assignees`, each check run (with its link, suite, app, title, summary and gave-up flag, and start and end times), status (with its link and description) and review (with its author, the commit it reviewed, when it was submitted, and its text), each conversation comment (`comment:<id>`: author, the author's association, body, times, link), which carry the drive ledgers and follow-up markers, and its details: each review thread with whether it is resolved and its first comment's REST id (`rootCommentId`), its thread inventory, and the issues it closes (`closing`); for an active or thread-parked open one, each diff review comment (`reviewComment:<id>`: author, association, body, times, link, `inReplyToId`), guarded by `reviewCommentsHeld` under the 500-fact cap (other pull requests record `reviewCommentsHeld` false and drop stale review comments); for an open or merged one, the files it changes as the forge lists them at its head (`files`, with that head, the base branch and commit, and whether the listing is whole: the forge lists at most 3,000; an open listing during which the pull request's head or base moved, or any listing that could not be read, is kept as not whole, and the rest of the pull request's read stands; a merged pull request reuses its complete listing on later reads without listing again); `commentsHeld` is false for one with more comments than its 500 facts hold, and then none are kept, not even from a comment's webhook | 1 for the header, 1 per 100 of each of check runs, labels, statuses, reviews and conversation comments; for an open one also 1 per 100 changed files and 1 for the header again after them (for a merged one, 1 per 100 changed files once, reused on later reads, with no second header read); for an active or thread-parked open one also 1 per 100 review comments | 1 per 50 review threads for its details (including each thread's `rootCommentId`), read on every read of an active or thread-parked open one, and of another one when the copy holds no thread inventory yet or a REST resource moved (what the header embeds of its repositories beyond their id and name, such as `pushed_at`, `open_issues_count` and `size`, is left out), or its details were last read 6 hours or longer ago, since resolving a thread or linking an issue from the issue's side moves no REST resource; 0 otherwise |
| GitHub issue | Title, state, body, creation time, `labels`, `assignees`, and `dispatchRow` (issue type, issue field values, parent, sub-issues, `blockedBy`, `blocking`, milestone); a transferred or missing one is marked closed | 1 GraphQL request (`HubWorldGitHubIssue`), plus 1 per 100 extra field values when an issue has more than 25 | 1 per issue, plus 1 per 100 extra field values when an issue has more than 25 |

What each Linear copy holds, and what reading it costs the hub's Linear
application (Linear has no conditional request, so the hourly sweep and each
marked issue delivery spend from the application's own quota):

| Target | Facts | Requests | Linear points |
| --- | --- | --- | --- |
| Linear team rows (`rows:<team>`) | Each open issue's `row` (the shared native queue selection: pool fields, labels, open-children flag, up to 20 relations each way with the other issue's state, and parent with description and parent key; a row past 32 KiB is kept as a stand-in so queues holding it read as capped), plus the team's workflow `states` (`name` → `type`); capped at 40 pages (1,000 open issues per team) and 250 rows / ~1 MiB per answer | 1 GraphQL request per 25 open issues (`HubWorldRows`), plus 1 for workflow states (`HubWorldStates`) | 203 points per 25-issue page measured for `HubWorldRows`, plus ~121 points by shape for `HubWorldStates` (`first: 100`, 2 scalar fields; both well under Linear's 10,000-point single-query ceiling) |
| Linear issue (`linear:<id>`) | Core issue facts (`issue`) plus its queue `row` (null when closed or archived); each issue webhook marks its issue to be read, and a change marks up to 100 dependent rows (past that, marks `rowsStale` until the next hourly rows inventory) | 1 GraphQL request (`HubWorldIssue`) | ~200 points measured |
| Linear application teams (`linear-teams`) | Sorted list of team ids the hub's Linear application sees (null past 20 pages or on failure) | 1 GraphQL request per 50 teams (`HubWorldTeams`) | ~56 points per 50-team page by shape (`first: 50`, 1 scalar field; bounded to 20 pages) |

A pull request that exceeds the fact cap or either page cap keeps its header
and a `pullReadIncomplete` reason. The dispatcher reads an open one on its
own on the forge. It still serves a merged one from the copy for its
follow-ups when the held read wrote every header fact the merged listing
reads and no later delivery replaced one, and lists that one's comments on
the forge; otherwise it lists the repository's merges on the forge.
A delivery or head change that marks the pull request, or the hourly sweep,
can clear the hold with a complete read. The cap is 100 requests per REST
listing and 100 requests for review threads. Each REST request costs zero
GraphQL points. A review thread page costs one request and one GraphQL point,
including the first page with closing references. A fixed cap ends the read
without any additional request. Marked reads whose upstream request times out
back off per target.

The configuration file on the default branch is not kept: reading a file
needs the Contents permission, which the App is never given, so a host
reads it in its own clone. A pull request opened, closed or reopened marks
the repository to be read again, so its open pull requests and recent
merges follow the event; so does a pull request delivery whose body was not
kept, its action unknown. A pull request merged while it was not open in
the copy is found by the repository read and read once for its comments;
after that, its comments move by their webhooks, and the hourly sweep reads
it again with every other pull request the copy holds that is open or
merged (a merge is held only within the closed-work retention; one closed
without a merge, which no host reads, is not read again), so its copy stays
inside the 75-minute bound. Each such re-read is the pull request's row
above, every request conditional: about 6 requests a merge an hour, answered `304 Not Modified` while nothing moved, and no GraphQL point
unless a resource moved (a push or an issue elsewhere in the repository
moves none), the copy holds no thread inventory yet, it holds the last
read as incomplete, or its details were last read 6 hours or longer ago.

An enrolled dispatcher's tick reads through the hub which repository each
checkout is and the forge's part of its observe phase for the open pull
requests: their drive ledgers, and what the pickup arms, adoption and work
links read of them. Each repository uses one read for its facts, then, in
one round, one per page of up to 50 open pull requests and, where it reads
follow-ups, one per page of up to 10 of its window's merges. The tick
allows up to two seconds per call and four seconds for the facts and these
first pages together: a round's pages are sent together and share its
deadline. A separate four-second window serves the continuation pages a
deferred answer asks for, so the sequential rounds can take up to about
eight seconds. It asks for both pull
request freshness bounds in each page (10 minutes for one whose drive may
run or be armed, 75 for the rest). An open pull request the hub holds no
copy of inside its bound, such as one whose read-through did not finish
inside the call, is read on its own on the forge, one GraphQL request, and
the others come from the copy, as long as there are at most 5 such pull
requests: past that, one repository query costs less than reading each on
its own, so the dispatcher reads the repository's whole forge part on the
forge. It does the same when the hub cannot supply a pull request in full
and current: a pull request the copy holds in part, has closed, or whose
mergeability was read for another head than the one it holds, is read on
the forge with the rest. A pull request's comments are listed on the forge when one
is by a person whose association in the copy is not trusted: the App may
be told another association than the host is (a member whose membership is
private reads as a contributor outside the organization), so the copy's
association never decides that a comment, a drive ledger among them, is
untrusted. Its merges and their follow-up markers it reads from the copy
too. Every dispatcher looks back 7 days for merges, the same period the hub
keeps closed work, so its window starts no earlier than `mergesSince` unless the copy was
read after the tick's window began. The listing is as current as the
repository's last read, at most its 75-minute bound old: a merge whose
event was lost is missing from it until a later read, and the hub tick
plans it then, where a direct tick plans it at once. Each
listed merge merged since the window's start, by `recentMergeTimes`, is
asked in the open pull requests' round from the copy alone (`copyOnly`,
`notOlderThan` 0), so the hub never reads a merge through, and
used only when its copy was confirmed within the 75-minute bound, which
the sweep keeps it inside. It is served without its update time, so no
marker reading the host kept is paired with it, its comments as for an
open pull request; a listed merge from before the window is not asked,
since the trimming job may have removed it. A merge from before the window
whose follow-up the host has seen and still owes it lists on the forge.
A window that starts earlier (the host's first tick after an upgrade
looks back to the stage's start), a listing the copy does not hold, a
partial listing (`mergesCapped`) that starts after the window, a
merge it holds in part, outside its bound, whose capped read did not write
every header fact the merged listing reads, or one a later delivery
replaced, or a merges page that fails or runs out of time sends the merges
alone to the forge, leaving the open pull requests' copies, their later
reads and the receipt's hub status alone. The merges go to the forge all
together: the forge lists them in one listing whatever it names, so reading
a few on their own saves little. Each part the hub does not serve is named
on the repository's tick receipt under `hubNotServed`: the part (`forge`,
`merges`, or `pull` with its number for an open pull request read on its
own), the failure's code and why, the `cause` of the hub's `failures`
entry included, also when the hub holds the repository itself outside its
bound.
Its configuration file it reads in its clone, after
checking that the clone's remote is the forge's repository and that the
repository's own `HEAD` still names the default branch, and fetching it.
Its change-area catalog it fetches the same way, and the base branch heads
and release tags it reads from one listing of the clone's remote a tick
(`git ls-remote`), which answers every branch tip and tag of the
repository; a clone that cannot be trusted to reach the forge itself sends
them to the forge. The thread samples of its running drives it counts from
the copy's thread inventory of each pull request the copy served, and
serialization reads each served open pull request's changed files from the
copy where it listed them whole at the head and base it holds and the base
branch's live tip is still that base commit, and from the forge otherwise.
Parked drives read their review threads from the copy's `reviewComment:<id>`
and `thread:<id>` (`rootCommentId`) facts without querying the forge (falling
back to the forge for any thread holding a non-bot comment with an untrusted
author association in the copy, or on an explicit `jig:rearm` request), while
still verifying candidate answer authors under the host's own credential.
Reviewer-failure recovery in `review_object` mode reads the head's check runs
and submitted reviews from the copy, execution-plan conflict edges read linked
pull-request views and immutable merge proofs (`mergedAt`, `baseRef`, complete
`files`) from the copy (reusing already-fetched open or merged copies or an
on-demand `read`), and `pr-merged` pickup holds read pull-request liveness
from the copy the same way; each falls back to the forge when the copy is
absent, incomplete or the hub stops answering.
The forge's login it reads with its own credential. For board-less GitHub
Issues queues, the enrolled dispatcher reads the queue listing, blocker and
parent lookups, epic children, `changedSince`, and non-discovery facet stores
from the hub's copy (with its own two-second round budget and four-second
continuation window, and `tracker` entries under `hubNotServed` when a copy is
missing, stale, oversized, malformed, or lagged by a later webhook), falling
back to the tracker directly whenever the copy cannot serve; launch-time checks
at use, including a live open-blocker re-check before pickup, always run
directly against GitHub.

A Linear queue of a team its scope names it reads from the copy when, and
only when, the hub can show it whole and equal to what the host's own key
would read. Linear grants access by team, so the host compares the teams
the hub's application sees (`teams`, within the 75-minute bound and known
whole) with the teams its own key sees, read once per successful lookup per
day and kept under the key's local fingerprint, which never leaves the host;
each lookup uses one request per page of 50 teams. The queue is served
only when the two sets are equal. The host resolves each email identity it
serves to the user ids the queue read's assignee clause matches (by email
or display name, deactivated users included), also once a day, and asks
`queue-rows` with them and the queue's state names. A display-name
identity, which another user may come to match within that day, reads its
queue directly. Rows that are capped, behind a delivery or owed read, in a
finished state, from a team whose states the copy does not hold, foreign
(carrying an issue of a team outside the host's approved scope, whose rows
the hub withholds), or that do not parse with the tracker adapter's own
parser, and a hub that does not answer, send that queue to Linear for that
tick and record a `tracker` entry under `hubNotServed`. Eligibility lookups
may add their own requests on a cold cache. A served queue's
change probe answers from the copy: where the copy holds the queue whole
the tick takes it whole from there, with no request to Linear, and
otherwise the probe goes to Linear as without a hub, so a queue the copy
cannot serve costs what it cost before. Its other tracker reads (issues by
key, children, who made an assignment and whether they may, a dependency's
state, the claim and its read-back, and launch-time checks at use including
a pickup's live open-blocker re-check) stay direct, as do a queue read
through the Linear command-line client, whose key cannot be fingerprinted,
GitHub Issues queues that name a project board, and Jira queues. An
enrolled host reads one request per page of 50 teams (about 120 points per
page) and one successful lookup a day for each email identity (about 65
points), and no queue read or
kept-reading probe of a queue the copy serves; the dispatcher's wake-up
probe between ticks still asks Linear.

What the Linear copy may lag: Linear documents no webhook for a relation
added or removed, so hourly reconciliation is the expected path for such a
change; the 75-minute bound is the dispatcher's acceptance limit, not a
delivery guarantee. A blocker the copy misses never
starts work, since a pickup's fresh read re-reads the item's relations and
each blocker's state on Linear; a removed blocker can hold the item back
that long. An epic's children flags carry child ids only, so a change in
the teams the host's key sees shows in them once the host's daily teams
read sees it.

An enrolled host can wait for something to move with `POST /v1/changes`
when `hello` advertises `changes-v1`: the
[change feed](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md).
Each pull request, GitHub issue and Linear issue the hub keeps has a
version that only grows. An applied webhook delivery, the ten-minute
re-validation of active pull requests and the hourly sweep each move it
when they change what the hub holds: a comment on a pull request moves its
`comments`, a merge its `state`. The request
subscribes to `scope: true` (every repository and queue the host's approved
scope covers), to up to 50 `targets`, or to both. A target is
`{kind: "pull", repository, pull}`, `{kind: "issue", repository, issue}`
or `{kind: "linear", queue, id}`, as for `read`, with an optional `after` (only versions after this one) and an
optional `kinds`, some of `head`, `checks`, `reviews`, `comments`, `labels`
and `state` (every kind when absent). A Linear target answers only the moves
under the `queue` it names: when its issue moves to another team, subscribe
under that one. A target outside the approved scope is refused with
`outside-scope`.

The answer names what moved and never the facts themselves: `changes` lists
each move after the request's `cursor`, in order for each repository and for
the Linear issues, with no gap, as the target, its new `version` and the
`kinds` that moved. A Linear issue only ever moves `state`: the feed names
no other kind for it, though its copy holds its queue row, labels included,
and the hub keeps no comments for it. An issue moved from one served team to another
shows as a move to the hosts of both teams. Read the facts with `read`, or
from the forge. Send the answer's `cursor` with the next call. The cursor is
opaque. It is good for 24 hours, the time the hub keeps its change log, and
only on the hub that issued it. A cursor with no matching move for 24 hours
is therefore answered `cursor-expired` once.

A call without a cursor is answered at once with one and with `resync`. The
`resync` names the repositories, queues and targets to treat as moved in
every kind once, and its `code` says why. A first call gets `first-call`.
A cursor that is too old, that another hub issued, or whose log the hub no
longer holds in full gets `cursor-expired`. The last case covers a log the
hub started again: a restore from its enrollment backup rebuilds the change
tables, so it always starts a new log. A file-system snapshot of the whole
database put back in place keeps the old log, and is detected only while
that log is behind the cursor.
A cursor this hub can no longer read, such as one longer than it accepts
or one from the release before an upgrade, also gets `cursor-expired`; a
string that is no cursor at all is refused with 400 `invalid-cursor`.
Anything the call subscribes to that the cursor did not cover gets
`subscription-added`: a repository, a queue the host's scope gained, a
target, or a kind of a target. An answer with `more: true` has more to
give: call again at once.

When nothing moved, the hub holds the call for `holdMs` (at most 55,000,
the default), then answers with no change and the same cursor. Give the
call a deadline of 60 seconds. A host holds at most 32 calls at once, one
for its scope and one per running drive pass; the next is refused with 429
and `too-many-held-calls`. The [watch credential](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md#watch-credential) the host received at
enrollment may also call `changes`, within the host's scope, but holds at
most 31 of the 32: one is kept for the [host credential](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md#host-credential), so its scope
call always fits beside 31 drive passes. Every other call refuses the watch
credential. A call whose client disconnects frees its place at once.
A call takes its place with a write to the hub's database. When another
writer (webhook intake, a scheduled job, a host's report) holds the
database's write lock, the call waits up to a second for it; a lock that
outlasts that is answered 409 `changes-busy` with `retryMs` (1,000):
call again then, with the same cursor.
Answers are signed like every other host-protocol answer.

A drive pass on an enrolled host uses that watch credential while it
waits for its reviewer or for the forge to show a push: in place of its
sleep between polls it holds a `changes` call for its own pull request
(a 20-second hold, a 25-second deadline) and reads the forge only when the
answer says the pull request moved — re-reading only the kinds that moved
where its waiting cache can reuse the report it held, and reading in full
otherwise. When a
call fails it polls one interval later and waits as without a hub for a
minute; a `changes-busy` answer is no failure, and the pass asks again
with its cursor once the answer's retry time has passed, until 5 such
answers in a row, which it treats as a failure. Each host counts the polls its drive passes did not make, per
repository and the UTC day each would have happened in. The count is
taken against the drive's base poll
interval (`--interval`, 30 seconds for the driver): a wait the hub held
for 105 seconds counts the three polls that interval would have made, less
the one it ends with, not what the backoff without a hub would have made.
Its `report` sends the counts as
`drive-polls-saved` records (`{day, polls}`, keyed by the day) to a hub
whose `hello` answer names `report-drive-polls-v1`; a hub on an earlier
release is never sent one.

A `hello` answer that names `budget-counts-v1` carries `budgets`: for
`forge` and `tracker`, `hosts`, the enrolled hosts that may read the
service (for `forge`, those approved for a repository; for `tracker`, those
approved for a repository or a queue; the asking host always counted), and
`scopes`, one `{scope, hosts}` for each forge owner and tracker queue in
the host's approved scope. Revoked hosts do not count; a host whose
credential expired counts until it is revoked. The hub counts
from the approved scopes only; the host sends nothing about its
credentials. The host keeps the service counts beside its hub retry record
(`hub-budgets-<fingerprint>.json` in the dispatcher's state directory), and
while the hub does not answer, its tick and its change probes divide the
dispatcher's share and the probe share of each GitHub, Linear or Jira
budget by the service's count. A hub on an earlier release sends no
`budgets`, and the host then reads with its whole share.

## Claims and leases

A hub whose `hello` answer names `claims-v1` keeps claims for its hosts: a
host asks the hub for a launch before it writes the forge's or the
tracker's own claim, and another host asking for the same launch hears
"held" at once rather than after a read-back. The forge's and the
tracker's claims stay the fence behind the hub's grant, and for a pickup
the grant is best effort: two hosts can still each read themselves the
holder, for instance after a hub outage. A claim is held on one target of
a repository for one stage: a pull request's `drive` or `followup`
(`{repository, stage, pr}`), or a tracker item's `pickup`
(`{repository, stage: "pickup", item}`, the item's work key). Four calls
serve it, each with the host credential only (the watch credential is
answered 401) and each for a repository in the host's approved scope only
(any other is answered 403 `outside-scope`):

- `POST /v1/claim` grants the claim, with the host's launch metadata in
  `claim` (a JSON object of at most 4 KiB, which may not be the hub's own
  replay marker) and, optionally, the `attempt` it wants at the least, as
  the forge numbers a drive's launches. A grant
  answers the `attempt` it took (the one after the latest, or the asked
  one when that is later) and `leaseUntil`. A target another host holds
  is answered 409 `held`, naming the `holder` (its host id, attempt,
  lease and state). An attempt is at most 1,000,000; a target whose
  latest attempt reached it is answered 409 `attempt-limit`.
- `POST /v1/check` says whether the host still holds its claim at an
  attempt: `held: true` while its lease runs, else `unclaimed`, `ended`,
  `lapsed` (its lease passed: renew before acting again) or `superseded`
  (another grant took the target).
- `POST /v1/renew` takes every lease the host holds, at most 500, as
  `leases: [{repository, stage, pr | item, attempt}]`, and answers each:
  `renewed` with its new `leaseUntil`, `lost`, `outside-scope`, or the
  store's failure (`busy`, `unavailable`) to retry. The hub renews all of
  one repository's leases together.
- `POST /v1/end` writes the stage's end (`end`, a JSON object of at most
  4 KiB) onto the host's claim at its attempt; a claim the host no longer
  holds is answered 409 `not-held`.

A lease lasts 5 minutes from its grant or last renewal. A claim whose host
stopped renewing it stays that host's for a 60-second drain margin after
its lease passes, so that host stops before another starts: the target is
granted to another host only 6 minutes after the last renewal. Nothing on
the hub ends a host's session; a lapse is read from the lease whenever a
claim is read or granted.

A host declares its free slots in `hello` (`slots`, at most 1,000). From
that `hello` on, the hub grants it at most that many claims and answers
the next 409 `slots-full`; ending a claim granted after that `hello` gives
its slot back, and the host's next `hello` declares its slots again. A
claim restored from a replay took no slot and gives none back, and a grant
whose answer was lost keeps its slot, since it may have been made. A host
that declared none is granted none.

After an outage a host replays the claims it holds in `hello` (`claims`, at
most 100, each with its attempt). The answer names each one's `outcome`.
The hub restores a claim (`restored`) only where the forge's own claim, as
the hub's world view holds it from a vouched author (an owner, member or
collaborator), names the replaying host at that attempt with no end, and
no other host was granted the target since (`held` otherwise). A drive's
launch claim and a merge's follow-up marker name their host by a digest
of the dispatcher database's instance, which is the incarnation its
`hello` presents. The hub ties that incarnation to the host: a replay is
refused (`foreign-incarnation`) under an incarnation another enrolled
host's reports were acknowledged under, or, once the hub acknowledged any
of this host's reports, under one it did not. A hub that acknowledged no
report under an incarnation, as after a new database or a restored
backup, takes the first `hello`'s incarnation as the host's own; that
first `hello` after a database loss is the trust the replay rests on.

A replay is restored only once the world view holds the pull request's
comments: after a new database or a restore, replays are answered
`unbacked` until the reconciliation sweep or the webhook deliveries fill
it again. A follow-up marker reads as attempt 1, so a follow-up the hub
granted again (attempt 2 or later) is never backed. A pickup's tracker
claim names no host the world view can attribute, so a replayed pickup is
answered `unbacked`, as is any claim the world view does not back.

When the hub starts on a new database, or on a copy of its enrollment
backup (whose claims may predate grants made since the copy), it enters a
6-minute quarantine, the length of a lease and its drain margin: it grants
no new claim until then and answers 503 `quarantine` with `until` and
`retryMs`. Every other call keeps working, and so do `check`, `renew`,
`end` and a replay, so a host can replay its claims in that time once the
world view holds their pull requests' comments. A restart on the same
database keeps the quarantine it recorded and starts no other; the first
start after an upgrade from a release without claims records one too.

## Repository owners

The hub assigns the duties that should run once per repository with an
[owner lease](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md#owner-lease).
Keep exactly one owner for each repository while deploying leases. Set
`repositories[].owner: true` on that host and explicitly set `owner: false`
on every other dispatcher that lists the repository, since the default is
`true`. Enroll every potential owner on the same hub. Upgrade the
dispatchers first and let all ticks and owner-only passes from the old
version finish, including those on former standalone owners. Then upgrade
the hub. Let each candidate
complete a tick that verifies the upgraded hub advertises `owner-leases-v1`
before setting `owner: true` there. A successful signed `hello` advertising
the capability creates `hub-owner-leases-<hub fingerprint>` in the
dispatcher's state directory. Keep standalone dispatchers at `owner: false`.
The first eligible host to report `owner: true` gets the lease.
The host renews it through `hello` and `/v1/renew`. A new or restored hub
waits out its 6-minute quarantine before granting a lease. An existing
owner's lease lasts 5 minutes from its last renewal, and a successor
can take over 60 seconds after it expires.

The dispatcher checks before starting an owner effect. Notices, the
dispatch label projection, tracker board writes, steward passes and
reflection findings require a lease verified within the last 15 seconds
with at least 60 seconds left (reusing a recent `hello` or `/v1/renew`
within that window, and renewing before the next effect once it passes).
A steward pass on a hub-enrolled host has a 30-second deadline.
The same launch guard covers the `epic-accept` stage when it is
available. Drives, pickups and repeatable reads continue on an outage.
Leased owner duties remain paused until the host can verify its permission
again. An explicitly designated owner can work offline after a release.
After 30 minutes the tick raises a need on its receipt and dashboard.

### Transfer ownership to a machine file

Run both release and undo on the hub host, outside the serving container.
Use the same settings file as the serving process.

1. As the hub's user, run `jig hub release-owner --to HOST-ID OWNER/REPOSITORY`.
   Use the host ID from `jig hub status`. The designated host must already
   have reported its owner release state in a tick and have current
   credentials for the repository. Omit `--to` to disable the lease without
   assigning anyone. Pass `--settings` for a custom settings file.
2. Wait for the command to report completion. A serving hub revokes the
   lease and drains for 60 seconds. With the hub stopped, the command
   records the disable in its store and waits 6 minutes from the command's
   observation of the stopped hub.
3. If you named a host, copy the printed `owner_release_proof` setting to
   that repository's entry in its machine file and set `owner: true`. The
   dispatcher verifies the hub signature, repository, host, enrollment
   credentials and local release state before starting an owner effect.
   This works while the hub is stopped. Other lease candidates stay paused.

Keep the designated host's private release state alongside its credentials
in the dispatch state directory. Offline permission ends when the
credentials rotate or expire or the private release state becomes
unavailable. The signed proof has an absolute cutoff fixed by the
credential expiry at designation. Keep the hub and dispatcher clocks in
sync. The dispatcher stops using the proof 60 seconds before its cutoff.

If the command was interrupted before printing the proof, run it again
with `--retry` and the same `--to` value, or with just `--retry` for a plain
release. The command drains again and can reissue a proof only for the
same host and original cutoff. Once undo has started, complete it before
starting a new release. To change the designated host or get a later
cutoff, complete the undo and start a new release.

The disable lives in SQLite and in `<settings file>.owner-records/disables.json`
beside the hub settings. Keep that file in place when restoring a database.
The hub takes the highest generation per repository from both stores.
This keeps a release and its reversal effective across older backups.

### Return ownership to the hub

Keep the hub reachable from the enrolled hosts. Set `owner: false` for the
repository on every host that lists it and remove `owner_release_proof`
from the machine files. Let any ticks that started with the old claim
finish, then run `jig hub release-owner --undo OWNER/REPOSITORY` as the hub's
user.
The command refuses while the hub user's local dispatch configuration
still claims ownership.

Every enrolled host then answers a new challenge in `hello` with its local
claim cleared and no running tick that began with one. The designated
host also records the revoked proof generation on disk before it answers,
so reusing the proof later cannot resume offline ownership. A host with
approved access to the repository cancels the request if it reports an
owner claim.

If an older hub backup omitted the designated enrollment, restore the
original enrollment or re-enroll the original machine and user, approve
the repository in its scope and verify its original host ID with
`jig hub status`. Before the proof cutoff and a further 60-second drain,
undo must wait for this host even if its enrollment is missing or revoked.
An enrolled host still owes an acknowledgement after its credentials expire.
For a permanently retired host, stop its dispatcher and revoke its
enrollment. After the required acknowledgements and their 60-second
drain, the hub writes an undo record at a higher generation. The hub can
then grant a lease when a host claims the repository again.

### Host protocol

`hello` accepts `ownerClaims`, an object with `repositories` entries of
`{repository, local, running}` and a `complete` flag for the host's whole
inventory. It returns `ownerLeases`, an array with one entry per served
repository containing `repository`, `owner`, `leaseUntil`, `drainMs` and
`status`. Only a live lease names an owner and expiry. The other statuses
are `none`, `quarantine`, `releasing` and `disabled`. A host includes its
local release state's `releaseEpoch` in `ownerClaims`. The client echoes
`ownerChallenges` from the signed answer in the next `ownerClaims.challenges`.
Only hosts with approved access receive a repository name. Other hosts
echo an opaque token with their complete inventory. An undo challenge
for the designated host includes the released generation, and that host
echoes it only after recording the revocation.
`/v1/renew` can carry `ownerRepositories` beside its usual `leases` array
and responds with the same lease entries for repositories in scope.
Both calls give `ownerAt` in epoch milliseconds to measure time left
relative to the signed answer.

## Enrolling a dispatcher

On the hub, run `jig hub status` as its OS user and give the joining
operator the displayed [hub identity fingerprint](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md#pinned-hub-identity) over a trusted channel. The dispatcher
host runs `jig hub join https://hub.example.net --fingerprint FINGERPRINT`.
For a remote host, set up a private HTTPS front that forwards `/v1/`
to the process adapter's loopback HTTP listener. Keep that front
off the public webhook tunnel. The process adapter counts join attempts
by the peer address it sees, so hosts behind one front share its limit.
A same-machine test can use the listener's HTTP loopback address directly.

The join command asks for the repositories in the dispatcher's machine
file and the tracker namespaces listed under `serve_defaults`. It shows
a short code. On the hub, run
`jig hub approve CODE` as the hub's user. Check the displayed host,
calling address and requested scope, then enter the fingerprint displayed
on the joining host to approve it.
The approval grants the displayed repositories and tracker queues and is
recorded in the audit trail. The waiting host receives its credentials,
then saves the hub address and verified fingerprint in its machine file.

`jig hub status` lists the host ID and its scope. Pass that ID to
`jig hub revoke HOST` on the hub to end the host's access. Revoking does
not stop the host's dispatcher: stop it first
(`jig uninstall dispatch --machine --yes` on that host). A revoked host is
no longer counted among those sharing a budget, so one left running can
make the hosts together spend more than their share.
`jig hub leave` removes the dispatcher's local enrollment. Before leaving
an owner-lease hub, explicitly set `owner: false` on every repository in
the machine file and let any ticks with the old claims finish. Leaving
also requires clearing these claims if the dispatcher cannot verify that
its hub is a legacy hub. Keep `owner: false` after leaving while a hub
still manages ownership for the repository. If the hub
serves from a custom settings file, pass the same `--settings` path to
its administrative commands. Dispatchers keep reading and launching through
their direct interfaces if they cannot verify the hub. [Repository owner
duties](#repository-owners) wait for verified permission.

## Setting it up

The hub runs under an OS user of its own, `jig-hub` by default, never as
root and never as the user whose dispatcher runs on the same machine. A
session the dispatcher starts reads untrusted pull-request and issue text,
so it must never reach the hub's settings or its database.

1. **Create the user** and let its jobs run after logout. On Linux:

   ```sh
   sudo useradd --create-home --shell /bin/bash jig-hub
   sudo loginctl enable-linger jig-hub
   ```

   On a machine with no other users, an existing user works too, as long
   as it is not the dispatcher's.

2. **As that user**, install the plugin (`jig upgrade` installs it into
   Claude Code or Codex) and write the settings file,
   `~/.jig/hub/settings.yaml`, mode 0600:

   ```yaml
   user: jig-hub                         # the OS user the hub runs as
   database: /home/jig-hub/.jig/hub/data # created mode 0700
   host:
     listen: [127.0.0.1:7461, 100.101.102.103:7461]
   webhooks:
     listen: 127.0.0.1:7462
   feed:
     socket: /home/jig-hub/.jig/hub-feed/feed.sock
     group: jig-front                    # the front's group; optional
   ```

   Every setting has a default: user `jig-hub`, database
   `~/.jig/hub/data`, `/v1/` on `127.0.0.1:7461`, webhooks on
   `127.0.0.1:7462`, the feed on `~/.jig/hub-feed/feed.sock`. Write paths
   in full: the container sees the same paths as the host.

   - `host.listen` and `webhooks.listen` take loopback (`127.0.0.0/8`,
     `::1`) and private-network addresses (`10.0.0.0/8`, `172.16.0.0/12`,
     `192.168.0.0/16`, `100.64.0.0/10` as a tailnet hands out,
     `fc00::/7`). `0.0.0.0`, `::`, link-local addresses (`fe80::/10`,
     which reach only the link, not a private network) and public
     addresses are refused.
   - The feed takes either `socket` (with `group`, the front's group) or
     `listen`, a loopback address, with `secret`, at least 32 characters,
     which the front sends as the `x-jig-front-secret` header.
   - The socket's directory decides who reaches the socket. Without
     `group` it is mode 0700, the hub user's alone, and the socket 0600.
     With `group`, `jig install hub` gives the directory that group and
     mode 0710, so the front's user may pass through it but not list it,
     and the hub opens the socket inside it to whoever reaches it (0666).
     Every directory above it must let the front's user pass too: the hub
     user's home is often 0750 or 0700, so give it the others' search
     permission (`chmod 711 /home/jig-hub`), or point `feed.socket` at a
     directory the front can reach. `jig install hub` and `jig doctor hub`
     name each directory in the way. The hub's own directory,
     `~/.jig/hub`, stays the hub user's alone, which is why the socket's
     default sits beside it.

     Create the shared group first, and add both the hub and front users to
     it, before naming it in `feed.group`.

   ```sh
   chmod 600 ~/.jig/hub/settings.yaml
   ```

3. **Install it**: `jig install hub` previews; `jig install hub --yes`
   installs. It refuses, writing nothing, when it runs as root, as another
   user than the settings name, or as the dispatcher's user (one whose Jig
   home holds `dispatch.yaml` or whose scheduler holds the dispatcher's job),
   and when the settings file or the database directory is readable by
   another user. A bare `jig install` never includes the hub.

   The install makes the database directory and the feed socket's
   directory, then writes a resident job (`jig hub serve --scheduled`),
   started again within a minute of stopping, and stopping by itself when
   the installed plugin copy or the settings file changes, so it restarts
   on the new copy. One runs at a time: a start while the hub runs leaves
   at once. Where podman or docker is installed, it first builds the
   hub's container image locally from the installed release, tagged
   `jig-hub:<version>`, and never pushes it anywhere; the job runs
   `jig hub serve` in it:

   - the settings file mounted read-only at `/run/jig-hub/settings.yaml`;
   - the database directory and the feed socket's directory mounted
     read-write at their own paths;
   - on Linux, the host's network (`--network=host`), so the listeners bind exactly
     the host addresses the settings name and no port is published beyond
     them; it also lets the hub reach the services the host listens for on
     loopback;
   - the hub user's uid and gid, and a read-only root filesystem.

   Container mode currently requires Linux host networking. On macOS and
   other platforms the job runs `jig hub serve` directly.

   Prefer podman, rootless: to run containers with docker, the hub's user
   joins the `docker` group, and that group can do anything as root on the
   machine, so the hub's user would effectively hold root.

   With neither tool installed the job runs `jig hub serve` directly. On a
   machine of its own that is enough; on a machine that also runs agent
   sessions, install podman so the hub runs in its container.

4. **Check it**: `jig doctor hub` checks the OS user, that the settings
   file is 0600 and the database directory 0700, both owned by the hub's
   user, that every listener is on loopback or the private network, that
   the feed socket's directory has its mode and group and the front can
   reach it, and warns when no container tool is installed. It fails when
   either file is readable by another user. For each webhook source the
   settings serve it also checks the secrets file (present, 0600, one or
   two secrets), the GitHub App's permissions (read-only, never Contents),
   the App's installations and subscription, and a delivery probe. The
   subscription check fails when most of the last hour's deliveries failed.
   The probe signs a `ping` with the newest secret and sends it to the
   running hub's webhook listener, which must acknowledge it.
   Linear's subscription is not checked, since the
   hub holds no Linear credential to read it with; the check says so as a
   warning. It also reads what the running hub observed
   ([Observing it](#observing-it)).

`jig hub serve --settings <file>` runs the hub in the foreground, for a
first try; it stops on Ctrl-C.

## Receiving webhooks

GitHub and Linear tell the hub what changed by
[webhook](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md). The
webhook listener takes them on `/webhooks/github` and `/webhooks/linear`,
for the sources the settings name:

```yaml
webhooks:
  listen: 127.0.0.1:7462
  github:
    owners: [example-org, example-user] # optional, serve every owner if omitted
    app:                               # required with owners
      id: 123456
      private_key: /home/jig-hub/.jig/hub/secrets/github-app.pem   # mode 0600
  linear:
    queues: [ENG, OPS]                 # the served teams, by key
```

Every delivery is checked in this order, and refused at the first step it
fails:

1. its body is at most 25 MiB (413 above it);
2. its signature, an HMAC-SHA256 over the body with the source's secret,
   verifies, before anything in it is read (401 when it does not);
3. its source has sent at most 500 deliveries in this second and at most
   100 a second on average over any 10 seconds (429 above either;
   a CI run that fans out many deliveries at once fits the first limit,
   a flood does not fit the second; GitHub's refused ones are asked for
   again by the redrive below, Linear resends its own);
4. a Linear delivery's own timestamp is within a minute of the hub's
   clock (401 when it is not);
5. a Linear delivery is about an issue in a served team. One about no
   issue at all (a project, a cycle, a document) is acknowledged and
   dropped, since the hub keeps issues only. One about an issue outside
   every served team is dropped too, unless the hub already holds that
   issue (a delivery's body kept for it, or its copy in the world view): then the issue has moved out,
   and the delivery is kept as its departure while everything the hub
   held of the issue's content is cleared. A delivery that names no team, such as a
   comment on an issue the hub does not hold yet, is dropped too, since
   the hub keeps nothing it cannot place in a served team; the
   reconciliation sweep brings such an issue in.
6. when `webhooks.github.owners` is set, a GitHub App delivery belongs
   to an installation of a listed owner. A signed delivery from any other
   owner is acknowledged and counted as a drop, with no body kept.

A delivery that passes is admitted once by its delivery id and
acknowledged at once; a delivery whose id, or whose exact body, the hub
already holds is acknowledged and changes nothing. GitHub's `ping` is
acknowledged and not kept.

The hub keeps a delivery's body until it is applied and clears it then,
and its id for 7 days and as long as it keeps the body. Each repository and
the directory that takes Linear's deliveries each have a 100 MiB budget for
bodies awaiting application. A delivery whose body would exceed that
budget is admitted by id and counted as `admitted-reread`. Applying it
marks its target for a read from the forge or tracker. The marked job
takes up to eight reads per partition on each pass through the partitions.
It saves its place when the remaining job time cannot cover another
read's full budget.

For GitHub, `hub_webhook_held_body_bytes` logs the partition's pending bytes
after each admission and application. To measure the share of admissions that require a
re-read over an interval, divide the `hub_webhook_deliveries` count for
`admitted-reread` by the sum of the counts for `admitted` and
`admitted-reread` over that same interval, with `source=github`.

The hub can ask GitHub to redeliver its App's own failed webhooks. Every
ten minutes it refreshes the delivery log and works newest first, within
the reconciliation sweep's interval. A slow log scan leaves half the run's
time for the redelivery requests it already found, and the next run goes on
from the older pages it did not reach once its fresh scan overlaps the
checkpoint. The checkpoint keeps the attempts read in that contiguous span. The hub determines the age from the
original attempt or a time-based delivery ID, and remembers it, with the
requests made, for each delivery it asks for. A retried delivery, or one
an earlier run left, waits until the scan and its checkpoint cover its original
attempt, so that earlier redeliveries, whoever asked for them, count
toward the limit of three. Each run can send
up to 80 redelivery requests at one REST request each. On the regular schedule that is up to
480 requests an hour, or 9.6% of a 5,000-request hourly budget. Delivery-log
reads are charged separately through the same governed transport.

The `hub_webhook_redrive_pending` sample reports the number of eligible
deliveries waiting in the scan, including any left for the next run.
The `hub.webhook.redrive-expired` event counts failed, unadmitted deliveries
observed in the scan that were older than the sweep interval and had an
attempt newer than the one the hub last asked to redeliver, if any. The hub
stops reading at the window boundary, so that count covers the failures it
saw, including those on the boundary page.

### The secrets

Each source's secret is a file in the hub's own directory,
`~/.jig/hub/secrets/webhook-github` and `~/.jig/hub/secrets/webhook-linear`,
the directory mode 0700 and each file 0600, the hub user's alone. Make the
first one as the hub's user:

```sh
jig hub rotate webhook github
```

It prints the secret once: paste it into the GitHub App's settings below.
Linear's secret comes the other way, from Linear to the hub
(`--secret-stdin`, under [The Linear application](#the-linear-application)).
The hub refuses a secrets file another user can read.

### The GitHub App

Create a GitHub App for the hub (in the organization's settings, under
Developer settings, GitHub Apps), and install it on the repositories the
hub serves:

- **Webhook URL**: `https://<public host>/webhooks/github`, the tunnel's
  address; **Webhook secret**: the secret `jig hub rotate webhook github`
  printed.
- **Permissions**, all read-only: Metadata, Pull requests, Issues, Checks,
  Commit statuses and Actions. Never Contents, and nothing with write
  access: `jig doctor hub` fails an App that asks for either.
- **Events**: pull request, pull request review, pull request review
  comment, pull request review thread, issues, issue comment, label, check
  run, check suite, status and workflow run. Not push: it needs the
  Contents permission, and a pull request's new head arrives through the
  pull request's `synchronize` event and the check events.
- Generate a **private key**, save it as the file `webhooks.github.app.private_key`
  names, mode 0600, and set `webhooks.github.app.id` to the App's id.

Set the App to public when it needs installations under more than one
owner. A public App can be installed by any GitHub account that finds its
page, even when the App stays off the Marketplace.

Set `webhooks.github.owners` to the GitHub organization and user logins
whose installations the hub serves. The setting requires
`webhooks.github.app`. Logins are matched without regard to case. If the
setting is omitted, the hub serves every installation. An empty list
serves none.

The list limits which installations can use the hub's storage and
background jobs or add entries to its shared view. The hub skips repository
reads and redelivery requests for installations outside the list. An
installation granted access to all repositories of a listed owner is
served for all those repositories. Choose selected repositories in
GitHub when the hub should serve only part of an owner's repositories.

`jig doctor hub` lists each installation's owner and whether it covers
all or selected repositories. It fails when an installation's owner is
outside the configured list. Uninstall the App from that account or add
the owner's login to the list.

GitHub does not resend a delivery that failed. With the App configured,
the hub reads the App's delivery log every 10 minutes, signed in as the App
itself, from the newest delivery back to where an earlier run reached less
15 minutes, further when work is outstanding, and never past the
reconciliation sweep's interval (an hour). It asks GitHub to deliver again
each one that failed or timed out and that the hub has not admitted, at
most 3 times a delivery; the sweep covers what is older.
The hub can accept signed deliveries while the App credential is
unavailable. GitHub reconciliation runs when the credential is available.

### The Linear application

Create an OAuth application in Linear's settings (API, OAuth applications)
that acts as itself, not as a person, with read scope only. Add one
webhook for the application, for all public teams, pointing at
`https://<public host>/webhooks/linear`, with the resource types that
concern an issue: issues, comments, attachments and reactions. One
webhook serves every served team, since Linear gives each webhook its own
signing secret and the hub holds at most two per source, the second only
while one replaces the other; the queue filter drops the deliveries of
the teams the hub does not serve. Linear's documentation does not say that
a webhook for all public teams receives a private team's events, and the
hub takes one webhook's secret per source, so a private team the hub
serves may send it no deliveries: its copy then moves only with the hourly
inventories, within the 75-minute bound, and the rows a delivery would
have marked are not read sooner. List each served team's key in
`webhooks.linear.queues`. Put the application's read-only OAuth access
token in a file under `~/.jig/hub/secrets`, owned by the hub user with
mode 0600. Set `webhooks.linear.token_file` to that path. The hub reads the
file for each API call, so replacing it there when the token is renewed
takes effect without restarting the hub.

Linear makes the webhook's signing secret itself. Copy it from the
webhook's page and pipe it to the hub, as the hub's user, so it is never
typed into the terminal or its history: from the clipboard (`wl-paste`,
`xclip -o -selection clipboard`, or `pbpaste` on macOS), or from a file
only the hub's user can read, deleted after:

```sh
wl-paste | jig hub rotate webhook linear --secret-stdin
```

It reads the secret, trims it and refuses one that is empty or shorter than
32 characters.

### The tunnel

Only `/webhooks/` is reachable from the internet; the host protocol and
the feed never are. A [tunnel](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md)
publishes that path, and the webhook listener itself answers 404 to
everything else, so either alone keeps the rest private.

**Cloudflare Tunnel** is the first deployment's choice. Its ingress rules,
in the tunnel's `config.yml`, send `/webhooks/` to the listener and refuse
every other path:

```yaml
ingress:
  - hostname: hub.example.com
    path: ^/webhooks/
    service: http://127.0.0.1:7462
  - service: http_status:404
```

**Tailscale Funnel** is the alternative: publish only the webhook path,
`tailscale funnel --bg --set-path /webhooks/ http://127.0.0.1:7462/webhooks/`
(`--bg` keeps it published after the command ends and across restarts),
and nothing at `/`.

## Observing it

The hub says when it is falling behind, losing deliveries or overspending,
so the hosts that read it never read stale facts without anyone knowing.
What a person reads needs nothing else running: `health`, the hub's logs,
the metrics `health` serves, and `jig doctor hub`. An OpenTelemetry
collector and an external heartbeat monitor are optional settings.

### Health

[`health`](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md#hub-health) answers how the hub is doing, as JSON:

- `class`: `green`, `degraded`, `stale` or `red`, the worst of the parts
  below that count;
- `jobs`: each scheduled job's class (green, degraded, red, stale or
  running), as the [heartbeat classifier](https://github.com/jig-harness/jig/blob/main/modules/M11-process-observability/reference/heartbeat/README.md)
  puts it, from the runs since the hub started and the cadence
  [`telemetry/scheduled-jobs.yaml`](telemetry/scheduled-jobs.yaml)
  declares; a job with no result inside its cadence and grace is stale,
  never green;
- `feeds`: each webhook source's newest delivery and each enrolled host's
  newest report, a host older than its cadence (5 minutes, the
  dispatcher's tick, and 5 more as grace) being stale; a host's age is
  shown but not counted in the hub's class, since a host that sleeps says
  nothing of the hub;
- `thresholds`: each row below, with what it measured;
- `sinks`: the collector's and the monitor's last attempt, success and
  failure code;
- `changes`: the change feed's calls held now, and its wake-ups and
  expired cursors over the last hour.

Three places serve it:

- `POST /v1/health` on the host protocol, with a host's own or its watch
  credential, as every host call is;
- `GET /health` on the feed listener, for the dashboard and a person:
  `curl --unix-socket ~/.jig/hub-feed/feed.sock http://hub/health`;
- `health.json` in the database directory, written every 30 seconds and
  after each sink's attempt, and kept when the hub stops, which
  `jig doctor hub` reads.

| Signal | Degraded when | Red when |
| --- | --- | --- |
| Apply lag, admission to applied, 95th percentile over 10 minutes | over 60 seconds | over 5 minutes |
| Webhook acknowledgement, 99th percentile over 10 minutes | over 2 seconds | over 8 seconds |
| Host-protocol latency, `changes` left out, 95th percentile over 10 minutes | over 500 milliseconds | over 2 seconds |
| Change-feed wake latency, the hold left out, 95th percentile over 10 minutes | over 500 milliseconds | over 2 seconds |
| Change-to-host latency, the oldest bump an answer names, replay included, 95th percentile over 1 hour | over 2 minutes | over 10 minutes |
| Share of `read` targets answered by a read-through, over 1 hour | over 20% | over 50% |
| Drift, the share of a sweep's targets found changed, over 1 hour | over 2% | over 10% |
| A budget window's remaining share | under 20% | under 5% |
| The hub's GitHub requests for a repository over the trailing day, against `observability.spend_baseline` | over 1.2 times | over 2 times |
| The sweep (hourly) or the re-validation (every 10 minutes) | late by half its cadence | late by a whole cadence |

A row with nothing in its window to judge is green, and the spend row is
judged only for a repository the baseline names. The spend row's window
is the cost ledger's whole hours covering the trailing day — the ledger
keeps one row per hour — so the count includes the part of the hour
before the day began and never undercounts.

### Logs

The hub writes one JSON line per event, metric sample, span and defect to
standard error, and the resident job's scheduler keeps it: the systemd
journal on Linux (`journalctl --user -u jig-hub.service`), and
`~/.jig/hub/job/scheduler-error.log` under launchd on macOS. A line
carries codes, ids, counts, durations, target names and versions; a body,
a header, a token, a URL's credentials or comment text never reaches it.
A failure's line carries its code and its reason, a sentence the hub
writes, with any secret in it replaced; a defect's carries its message and
stack the same way.

Keep the logs 14 days:

- **Linux**: set `MaxRetentionSec=14day` in `/etc/systemd/journald.conf`
  (or a file in `/etc/systemd/journald.conf.d/`), with
  `Storage=persistent`, then `sudo systemctl restart systemd-journald`.
- **macOS**: rotate the log daily and keep 14, with a line in
  `/etc/newsyslog.d/jig-hub.conf` (the hub user's own path):

  ```text
  /Users/jig-hub/.jig/hub/job/scheduler-error.log  jig-hub:staff  600  14  *  $D0  N
  ```

### Metrics

The metrics are declared in
[`telemetry/metrics-registry.yaml`](telemetry/metrics-registry.yaml), each
with the code that emits it, and the events in
[`telemetry/event-schema.yaml`](telemetry/event-schema.yaml): webhook
intake per source (received, verified, each outcome, the acknowledgement's
latency, apply lag, deliveries coalesced per target, redriven), the sweep
and the re-validation (targets checked, the share unchanged, drift, each
walk's duration), reads per host from the copy or through, the change
feed (calls held, wake-ups, wake latency, expired cursors, the polls each
host's drive passes did not make), change-to-host latency, the host
protocol's latency and coded failures per call, repository owner lease
decisions and release and undo outcomes, defects per kind of
boundary, each job's runs, quota spent per credential, repository and
operation from the outbound cost ledger, each budget's remaining share,
and each enrolled host's report age. Each sample is a log line, and
`health` keeps the last hour of them.

### A collector and a monitor

Both are off unless the settings name them:

```yaml
observability:
  collector:
    endpoint: https://otel.example.com   # /v1/logs and /v1/metrics are added
    headers: { authorization: "Bearer …" }
  monitor:
    url: https://heartbeat.example.com/ping/abc
  spend_baseline:                        # one host's GitHub requests a day
    owner/name: 2400
```

- **The collector** receives the hub's logs and metrics as
  [OTLP](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md#opentelemetry-and-otlp)
  over HTTP with JSON bodies, every 30 seconds and at once when the hub
  starts and after each sweep (a test record when nothing is waiting). It
  receives the same lines as the log, without a failure's reason or a
  defect's message.
- **The monitor** receives a `GET` to its address when the hub starts and
  after each sweep, so it hears from the hub about once an hour; set it to
  alarm after about two hours of silence, which notices a hub that stopped
  entirely.
- Each address is `https:` to a public host, or `http:` on the loopback
  host for a collector on the same machine; the collector's carries no
  credentials, which go in its `headers`. The settings file is the hub
  user's alone, so a header or the monitor's address, which is often its
  credential, sits there and nowhere else.
- Each request is bounded (10 seconds), recorded in the hub's outbound
  cost ledger under a hash of its address, and held after a refusal like
  any other outbound call.

What the collector holds afterwards is the operator's to manage: its
labels and records name hosts and repositories, and the hub keeps no copy
of what it exported. An operator who must limit that evidence classifies
it, minimizes or pseudonymizes those identifiers where the collector
allows, configures the collector's retention or expiry, and verifies the
deletion at the destination — the hub's own fourteen-day log retention
says nothing of the collector's.

A sink that is set is a claim that the hub's signals arrive there, so
`health` is degraded while its last attempt failed, and `jig doctor hub`
fails until one has succeeded.

### What `jig doctor hub` checks

Beside the checks of [Setting it up](#setting-it-up), it reads
`health.json`:

- `hub:health`: the hub's class and what is not green; a record the
  running hub stopped refreshing fails;
- `hub:collector` and `hub:monitor`: skipped when unset; when set, failed
  until an export or a heartbeat has succeeded and while the last one
  failed;
- `hub:sweep`: the sweep's job class and how late its walk is;
- `hub:subscriptions`: the change feed's calls held, wake-ups and expired
  cursors, warned or failed with its wake latency;
- `hub:delivery-applied`: the apply job's class and the apply lag.

The sweep and delivery checks are skipped where no webhook source is
served. A `health.json` that is there but cannot be read or parsed fails
`hub:health` with the reason, fails each sink that is set, and leaves the
other checks unable to tell; remove the file and the running hub writes it
again.

## Upgrading

When first adopting [repository owner leases](#repository-owners), upgrade
the dispatchers first and drain their old ticks and owner-only passes
before upgrading the hub.
Keep a single explicit owner per repository until each candidate verifies
support for leases.

For other upgrades, upgrade the hub before its hosts. The host and hub
agree on the protocol by plugin version. As the hub's user, `jig upgrade` moves the plugin to the
new release; the resident job notices the new installed copy within a
minute, stops and starts again on it, building the new release's image
first when it runs in a container. Run `jig install hub --yes` again after
an upgrade when you want the image built before the job restarts.

## Backups

The hub backs up its identity key, enrollments, their audit trail, the
claims it granted and the repository owner rows daily. Run
`jig hub backup` as the hub's user to write a backup immediately.
The command prints the path to `enrollment-backup.sqlite` in the configured
database directory. Keep a copy off the hub in storage accessible only to
its operator. The backup holds the private identity key and credential
hashes. The settings file is backed up separately, encrypted. Preserve the
latest owner disable file beside the settings when moving or restoring the
hub. The enrollment backup leaves that file outside its restore.

Tick receipts expire 7 days after the hub accepted them. Other copied
report bodies expire 30 days after their last accepted revision, including
active copies whose bodies have stayed the same. A host's previous
incarnation's report rows expire 7 days after its replacement begins
reporting. The hub keeps each incarnation's acknowledgement and the
latest revisions of other active records for replay handling. A restored
hub requests a replay of retained records, and grants no new claim for 6
minutes after it starts ([Claims and leases](#claims-and-leases)).

## Rotation

Rotate the webhook secrets and the forge App's private key once a year, and
at once on suspicion. The hub takes two webhook secrets per source while one
replaces the other, and GitHub holds two App keys at once, so neither
rotation drops a delivery. As the hub's user:

1. For GitHub, `jig hub rotate webhook github` adds a fresh secret beside
   the live one and prints it once; paste it into the GitHub App's
   settings. For Linear, which makes a webhook's secret itself, create the
   replacement webhook in Linear, copy its signing secret and pipe it to
   `jig hub rotate webhook linear --secret-stdin`, which adds it beside
   the live one. The running hub takes deliveries signed with either from
   its next delivery on; no restart.
2. Once GitHub signs with the new secret, or the old Linear webhook is
   deleted, `jig hub rotate webhook <source> --finish` drops the older
   secret.

The command refuses a third secret while two are live, and `--finish`
while only one is. For the App's key, generate a new private key in the
App's settings, replace the file `webhooks.github.app.private_key` names
(mode 0600), restart the hub's job so it reads the new key (on Linux,
`systemctl --user restart jig-hub.service`), then delete the old key in
GitHub.

## Recovering from a compromise

Stop a suspected hub with `jig uninstall hub --machine --yes`; it removes
the job and stops the running process while keeping the database for
investigation. Preserve the database, settings file and enrollment audit
trail as evidence. Rotate the webhook secrets (`jig hub rotate webhook`,
with `--secret-stdin` for Linear, then `--finish` at once), the App's
private key, and any other credentials in the services that issued them,
then reinstall the hub after the affected settings have been replaced. If
the hub identity key was exposed, enroll every host against a freshly
initialized hub and verify its new fingerprint through a trusted channel.
