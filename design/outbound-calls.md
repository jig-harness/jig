# Outbound calls: design

**What problem this solves.** Jig calls systems it does not control: a
forge, an issue tracker, a store for what sessions learned. Each limits its
callers by a count of requests, by a cost per query and by the time it
spends on one request, and every process that uses a credential shares its
limits. Without one way to make these calls, each integration handles limits
and outages on its own. A query's cost goes unmeasured until it spends a
credential's whole allowance, a read that fits one repository times out on a
busier one, and a refusal that would clear by waiting fails a
[tick](../GLOSSARY.md) and asks a person. With this built, every call goes
through its system's governed transport, which reuses an answer before it
sends, stays inside a budget the whole machine shares, records what each
operation cost, and tells a reader exactly how a call failed.

This is the design of [plan.md](plan.md) item 55, decided in
[ADR-0021](../docs/adr/ADR-0021-outbound-calls-are-governed.md), which
model providers join by its amendment ([§ Model providers](#model-providers),
built by [plan.md](plan.md) item 59). Built so
far: the shared budget record for the tracker adapters and the forge
(`plugin/shared/outbound/budget.ts`, with GitHub's profile and the forge
client's admission in `github-budget.ts`, documented under `outbound_share`
in the [configuration reference](../plugin/CONFIGURATION.md)), conditional requests
for some forge reads (`plugin/shared/gh-conditional.ts`), among them the paged
REST reads a drive pass observes, revalidated page by page and shared within
an evaluation (`plugin/shared/outbound/observed-pages.ts`), trusted
automation's cold-path package manifest blob reads, fetched through the same
`ghApiJson` transport under one read deadline, bounded in count and size and
kept with the automation read (`packages/harness/src/skills/drive-pr/lib/trusted-automation-read.ts`), a deadline on
every call, the page that shrinks (`paging`), and the ledger with its command, tick reports and low-quota need, and the failure classes with
one retry for a read (`failure`, `retry`, `hold`): the tracker transports
and the forge client's `ghCall` wrappers fail as the classes, and the tick
and the passes follow the policies below.

## How it works

### What each system limits

A transport declares its system's limits in a
[transport profile](../GLOSSARY.md). A profile never
holds a number the system reports: the limit, the balance and the reset are
read from each answer, since they differ by credential and plan. The
figures below are what the systems state or what a host measured, and say
what a profile has to model.

| System | What it limits | How a limit refills | How an answer reports it | How it refuses |
| --- | --- | --- | --- | --- |
| GitHub, REST | Requests an hour (5,000 for a person's token); searches a minute | Whole, at the reset | `x-ratelimit-limit`, `-remaining`, `-reset` and `-resource` headers | 403 or 429 with no requests remaining |
| GitHub, GraphQL | Points an hour, a query's points by the nodes it may return; about 10 seconds a query | Whole, at the reset | `rateLimit { cost remaining resetAt }` in the query | An error of type `RATE_LIMITED`; 502 or 504 for a query out of time |
| GitHub, secondary limits | Requests at once, points a minute, content created a minute | Not stated | Not reported | 403 or 429, or a 200 with an error body; `retry-after` when the system sends it |
| Linear | Requests an hour and complexity points an hour for a key (2,500 and 3,000,000 measured), shared by all of one person's keys; an OAuth application's client-credentials token has its own (5,000 and 2,000,000); 10,000 points for one query; a list with no page size is priced at 50 items | Continuously: the reset an answer names is a full refill away | `x-ratelimit-requests-*` and `x-ratelimit-complexity-*` headers, `x-complexity` for the query | 400 or 429 with the error code `RATELIMITED` |
| Jira Cloud | Request and cost limits that differ by authentication mode (OAuth or API token) and by endpoint | Not stated | Limit, remaining and reset headers and a reason header, where the system sends them; the profile lists which ones each authentication mode gets | 429 with `Retry-After`; the reason header tells an endpoint's throttle from a wider quota |
| Notion | A budget per connection over a fixed 60-second window, sized by plan; a limit shared across the workspace; some endpoints with limits of their own | Whole, when the window ends | Not reported | 429 with `Retry-After`; the workspace limit refuses every connection at once |
| Webhooks: ntfy, Slack, Discord | ntfy: requests and messages per visitor (a burst, then a steady rate, and a daily message count on the public server), a message's size (4,096 bytes before it becomes an attachment). Slack: about one message a second per incoming webhook, short bursts allowed. Discord: requests per webhook over a few seconds, and messages per channel a minute | Continuously (ntfy's and Discord's buckets), not stated (Slack) | Not reported (ntfy, Slack); Discord sends `x-ratelimit-*` headers, which the transport does not read | 429; Slack and Discord with `Retry-After` |

A local tool Jig runs (a workspace application's command, `git` against a
remote) has no rate limit. It gets a deadline, the failure classes and the
reader's policy, and no budget.

An incoming webhook (`plugin/shared/outbound/http.ts`, the `webhook`
notification channel's transport) has a deadline of 10 seconds a post,
within the tick's remaining time, and the failure classes. Its address is
the credential, so the ledger and the budget record key it by a hash of
the address. The record keeps no balance, since none of these systems
reports one the transport reads: it keeps only the hold a 429 sets, until
its `Retry-After` or, naming none, for a minute doubled with each 429 in a
row up to fifteen, and while it holds no process on the machine posts to
that address. A post costs one request, and a tick sends at most one post
per notice per channel per send (the first, and one each
`dispatch.renotify_after` while the cause stands), so its rate is bounded
by the causes the tick notifies. With no answer, the notice stays due: a
failed post backs off in the failure ledger, a held one waits, and the
dispatch dashboard lists the cause either way.

### The library

`plugin/shared/outbound/` holds the obligations once. Each part is moved
from code that already runs for one system where such code exists; a moved
module leaves its old path in the same pull request.

| Part | What it does | Moved from |
| --- | --- | --- |
| `profile` | A system's limits: which exist, how each refills, how an answer reports them, what a refusal looks like, and who owns the quota | Constants in each transport |
| `budget` | Admits and reserves per credential and limit, with a share for the dispatcher | `shared/outbound/budget.ts` |
| `ledger` | Totals of requests, cost and time per operation and caller | New |
| `failure`, `retry` | The closed classes; jittered backoff inside the call's deadline that honours `Retry-After`, for reads only | `tracker/read-retry.ts` and each transport's own classification |
| `cache` | Answers kept by update time or by the system's validator, stable absences included | `shared/gh-conditional.ts` (with its paged reads, `shared/outbound/observed-pages.ts`), the served queue's kept readings |
| `coalesce`, `batch` | One request for identical reads in a run; reads by key in chunks | `dispatch/lib/tick-reads.ts`, the Linear read by key |
| `paging` | Page caps, and a page that shrinks when the system runs out of time | `shared/outbound/paging.ts` |
| `hold` | A system that did not answer is not asked again in the run; the next run probes it once first | `shared/outbound/hold.ts`; the hold moves into `budget` once GitHub joins it |

The library's portable parts run on any platform, the hub's included: the
failure classes, retry, paging, the conditional request (`cache.ts`), the
budget's arithmetic (`budget-governor.ts`, with its record's shape and
snapshots), how GitHub's answers report its limits (`github-answer.ts`)
and the operation names (`operations.ts`). They import no runtime module,
read no file and run no program; an error one drops on purpose goes to the
reporter the platform installs (`shared/dropped.ts`). The machine's stores
are apart from them: the budget database and the ledger's tables
(`budget.ts`, `ledger.ts`), the `gh` runs and the `gh` client's
configuration. `scripts/check-portability.ts` holds the split.

GitHub has two transports. The `gh` command-line client carries the
dispatcher's and the skills' calls. A transport over `fetch`
(`github-fetch.ts`) carries the calls of code that runs no program: it is
given the platform's `fetch`, a token, the budget's governor, the held
bodies and the ledger's recorder, and keeps each obligation through them.
Both pass the same contract tests
(`shared/__tests__/outbound-transport-contract.ts`).

A transport supplies its profile, how to send one request
(an HTTPS request or a run of a command-line client) and how to read a
call's cost and the limits from an answer. It names every operation it
sends (`TrackerAssignmentHistory`, `DispatchRepository`), which is the
ledger's key. The tracker interface and the forge reads keep their shapes:
the callers of an adapter do not change.

### Reuse before sending

- **Cache by what makes an answer stale.** An item's answer is kept under
  the item's update time, and a stable absence is an answer: an item whose
  history names no user is not read again until it changes. A failure that
  can clear by waiting (`unreachable`, `server-fault`, `rate-limited`,
  `too-costly`) is never kept; the caller retries it as the policy says.
  Where the system offers
  a validator (GitHub's `ETag` on REST reads), the transport sends it, and
  an unchanged answer does not count against the hourly limit.
  An answer with no update time or validator is kept for a bounded time
  instead: a comment author's repository permission is reused for 15
  minutes under the credential key, the repository and the login
  (`shared/permission-cache.ts`), so a changed permission takes effect
  within that bound. Merge readiness reuses no kept permission: it asks for
  the pull request author's at each read, since the answer can waive an
  approval. The answer is the same whichever account reads it, so
  a client that picks its account per repository does not need a key of its
  own for each, and a login no request could make a writer (an app's
  `[bot]` account) is not asked at all.
- **Ask what changed first.** A reader that keeps a reading asks the system
  for what changed since, and reads everything only on a schedule or when
  the probe cannot tell. The dispatcher's change probes ask each service on
  a cadence of its own, inside the budget
  ([Probes in the budget](#probes-in-the-budget)).
- **One request for one question.** Two callers in one run that ask the
  same read share one request. Two repository configurations that read the
  same tracker team with the same credential share one queue reading.
  The dispatcher reads **trackers first, repositories second**: before a
  repository derives its pickups, it groups the tracker scopes and people
  its repositories need. A scope identifies the adapter, instance,
  credential and team or project (the target repository for GitHub).
  Its reading holds the tracker's own states, labels and fields. Each
  repository applies its own state and facet configuration to that reading;
  different configurations never require another queue read. Assignment
  history, relations and open children are shared facts of the scope too.
  The kept queue reading is per scope and person, with one change probe
  and scheduled full read, and every repository shows the age of that
  reading when the scope cannot be reached.
  Native queue queries ask for the union of the repositories' needed
  states, so sharing does not pull in historical completed assignments.
  Where an adapter cannot identify an opaque command-line credential,
  its scope and cache stay in process memory: repositories share within
  the tick, and no queue, item or pool reading is written to persistent
  storage for a later login to reuse.
- **Read by key in one request.** Many items go into one request, in
  chunks the system's single-request cap allows, never one request an item.

### The budget record

One record per quota owner and limit, shared by every process on the
machine (`~/.local/state/jig/tracker/budget.sqlite`, keyed by the system
and a hash of the quota owner). The profile defines the owner for its
system: the credential where each credential has its own allowance, the
user a key belongs to where a system shares one allowance across that
user's keys (Linear does). The credential's own hash stays on ledger rows
for authentication and reporting. `admit` reserves a request before it is
sent and refuses, with the time the limit clears, while the credential is
refused or the caller's share is spent; `observe` records what each answer
said of the limits. A limit that refills continuously is credited as it
refills.

GitHub joins the record with a window for each of its limits (core,
GraphQL, search). A secondary-limit refusal holds the credential until its
`retry-after`; with no header, until the wait an exhausted primary window
names, and with neither, for at least a minute, longer with each repeat
refusal. The command-line client shows headers only for `gh api`
calls. For the other subcommands the wrapper counts each request it sends
and records its cost as an estimate, marked as one; the `rate_limit`
endpoint sets the balance, and spending the counts do not explain goes to
an unattributed row, never to an operation. That endpoint costs nothing
against the primary allowance but can count against secondary limits, so
it is read at most once a tick and its requests are counted. The tick then reads
the record in place of asking `rate_limit` itself, and asks only when no
answer has reported the core window in the last minute, whatever answers
reported the other windows; `load.forge_floor` reads the same record. A
GraphQL request sent over HTTPS instead of through the client (with
`JIG_GITHUB_GRAPHQL_URL` set) is admitted and recorded as a `gh api graphql`
call is, under the record of its token's quota owner once the machine knows
it, else under the token's own. It never asks who the owner is; what the
token's own record holds is carried into the owner's before the request is
admitted. A local run's reads of GitHub's API (`packages/harness/src/local/github.ts`)
find their record the same way.

**GitHub's quota owner.** GitHub counts its primary limits per user across
every personal token of that user (classic or fine-grained), and per
installation across every token of an installation, so the record is the
owner's, never the token's. A credential keeps two keys:

- the credential's own, a hash of the token, or for the client's stored
  login of the host, the configuration directory and the account the
  client's `hosts.yml` names as active there (a local read, no request),
  so an account switch starts from nothing the previous account learnt.
  It keys ledger rows and every cache of answers: two tokens of one user
  may read different repositories, so neither reads the other's cached
  answers;
- the quota owner's, a hash of the host and `user:<numeric id>` or
  `installation:<numeric id>`; the numeric id, since a login can be
  renamed. Admission and observation use it.

A user's credential is asked once who it is (`GET /user`, run directly with
a 10-second deadline so it is not governed against the owner it is finding,
admitted against the unverified record below and counted in the ledger).
The machine keeps the answer in the budget database for every process: a
week for a token, whose user never changes, a day for a stored login. An
installation token cannot name its installation (no request answers its
id), so its owner is the installation its issuer declares beside it
(`JIG_GITHUB_INSTALLATION_ID`), on the host it is used on: a replacement
token after expiry keeps the record and its hold.

**Several GitHub accounts on one machine.** A token per repository, or a
client configuration directory per repository, is keyed apart already: each
is its own credential and is asked who it is. A client that picks its
account per repository with the stored login (a `gh` wrapper that, with no
token in the environment, chooses among the stored logins by the repository
a command addresses) sends one credential as several accounts, so the
stored login's owner is asked and kept per repository a call addresses: the
`-R`/`--repo` value, else a positional repository-page URL, else a `gh api`
route under `repos/<owner>/<repo>`, else `GH_REPO`, else the repository
`gh repo set-default` chose, else the `origin` remote, of the call's working
directory (two local `git config` reads, each bounded at 2 seconds and
reused for 30 seconds). The pages of a paged read keep the first page's
repository. The question
is asked with `GH_REPO` set to that repository and from the call's working
directory, so the client picks the account it picks for the call; it costs
one `GET /user` a day for each repository the stored login addresses. A
call that addresses no repository keeps the credential's own mapping, and a
token's mapping has no repository, since a token names its own user. A
call made outside the repository's checkout that is about a repository but
names none in its route (a node-id GraphQL query, such as a parked drive's
review thread) therefore runs as the default login, which cannot see another
owner's private repository and is answered `not-found`: its caller passes
the repository as `GH_REPO` (`ghRepoEnvFor`). A
rate-limit refusal whose text names another user than the owner the call
was admitted against ("rate limit exceeded for user ID N") is held on that
user's record, the call's reservation given back to the other, and the
mapping is asked again at the next call. A call the record refuses says
whose allowance is spent: the GitHub account, the installation, or the
host's shared record below.

**When the owner cannot be established** (the question failed or waits to
be asked again, an installation token with no declaration, an answer that
does not read), the credential is kept under one record per host that every
such credential shares. Those credentials can then only spend less than
their allowances together, never more, and a hold seen there holds every
one of them on the host. A failed question is asked again after 15
minutes, never on every call; an owner verified before stays in use while
it is asked again. There is no record of the credential's own to fall back
to: a rotated installation token would otherwise start with a fresh budget
and no hold.

**Records an earlier release kept.** Records kept under a credential's own
key stay as they are, readable by the release that wrote them; nothing is
deleted. The first time an owner's record is used, it is seeded from the
credential's earlier record (for the stored login, the earlier key had no
account in it), and an existing owner's record has it merged in, once a
process. Merging is conservative and never drops an active hold: the later
hold, the higher count of refusals in a row, and for each window the lower
balance when both name one reset, else the one with the later reset.

**A paged `gh api --paginate` read** is charged per page. When its output
is captured whole and the budget is on, the wrapper sends the pages itself
(`plugin/shared/outbound/gh-paginate.ts`): each page is admitted, observed
and recorded in the ledger as a request of its own, the next page named by
the answer's `Link` header (REST) or the first `pageInfo` cursor (GraphQL),
and the output assembled as the client prints it. A page the record
refuses ends the read as `rate-limited`, the pages already sent staying
charged, so a long read cannot pass the dispatcher's floor; a failing page
ends it with that page's failure; the pages share the call's one deadline,
unless the caller names a longer bound for the whole read (`pagedWholeSec`,
which a head's check-runs listing does), when each page keeps that deadline;
past 100 pages the read fails as `too-costly`. A form the wrapper does not
reproduce (streamed output, GraphQL with `--jq` or `--template`, the
caller's own `--include`, `--input`, or REST fields without `GET`) is left
to the client to page, after reserving 10 requests (or points) above the
floor; it keeps them and is charged them as an estimate.

The dispatcher's reads may use a share of each limit and leave the rest to
passes and people. One setting covers every system; `tracker_share` stays
readable as its older name.

### Probes in the budget

The dispatcher's [change probes](dark-factory-dispatch.md#refresh-cadences)
(one per service: the forge, Linear, Jira) are callers of the budget like
the tick. Each request goes through its service's transport, is admitted
before it is sent, is recorded in the ledger under the caller `probe` and
the operation's name, and fails as one of the classes below. A probe that is
refused or gets no answer wakes nothing, says why and leaves the next sweep
to find the change.

**What one run costs.** Each probe's cost is stated in its service's own
unit, from the service's published limits where they state it and from the
host's measure where they do not. A figure marked *derived* is checked
against the first live answer's own report (`rateLimit.cost`, `X-Complexity`,
a points header) when its step lands, and a difference replaces the figure
here.

| Probe request | Unit | One run | An hour at the default interval | Against the limit | Basis |
| --- | --- | --- | --- | --- | --- |
| Forge: pull requests updated, open checks, and issues updated in served pickup repositories (one GraphQL request) | GraphQL points | 2 before pagination | 120 | 2.4% of 5,000 | Measured in the [issue search comparison](#issue-search-comparison). The open-check search's nested connections account for most of the cost. |
| Linear: items and comments updated since a time, for the scope's served people and the items its reading names (one request, `first: 1` for each) | Requests; complexity points | 1; about 5 | 60; about 300 | 2.4% of 2,500; 0.01% of 3,000,000 | Derived from Linear's formula (0.1 a property, 1 an object, a connection multiplies by its page size): about 60 at the `first: 50` the in-tick read asks for today |
| Jira: issues updated since a time, for the scope's served people and named items (one search, one result) | Requests; points | 1; about 2 | 12 at 5 minutes; about 24 | About 0.04% of the 65,000 points an hour Atlassian publishes for apps on the global pool | Derived from Atlassian's formula (1 point a request, one more for each object returned); the search's own cost is not in Atlassian's table, and the quota of a person's token is not stated as an hourly figure, so compare with a live measurement after release |

Both a service's units can bind; the floor below is taken from the one that
does.

### Issue search comparison

On 2026-11-30, the majordomo dispatch host read Jig's own GitHub repository
using the governed forge transport. Both reads used an update window starting
at 01:40:47 UTC. The final comparison ran from 13:42:33 to 13:42:35 UTC.
The REST listing and the issue search inside the pull-request GraphQL request
each reported 48 issues, with identical issue numbers and update timestamps.
Neither read needed another page. The GraphQL request that included the
pull-request and open-check searches cost 2 points, and the REST listing
cost 1 core request for the repository.

Timeline events and issue edit timestamps in the sampled window covered
comments, label changes, closes and body edits. An earlier comparison
returned the same issue numbers with one timestamp that advanced between the
two reads. The sample measures agreement on a historical window. The probe
continues to overlap windows to catch updates that reach the index late.

**How a probe is admitted.** Each request, each page of a paged read
included, in this order, at the transport (for the forge, the `gh` client's
governed path, `shared/outbound/probe-share.ts`):

1. The service's hold. A credential the service is refusing, or a request
   that would pass the dispatcher's floor (`1 - outbound_share` of a window,
   as for the tick; the probe's process takes the machine file's share as
   the tick's does), is refused with the time it clears.
2. The **probe share**: probes together may spend at most `probe_share` of a
   limit's hourly allowance (default `0.1`), counted from the ledger's
   `probe` rows of the current clock hour on the quota owner's record. A
   request whose likely cost (the most one probe request of that window
   cost this hour, at least 1) would take the hour's spending past it is
   refused until the next clock hour, with nothing sent, and so is one
   whose hour of `probe` rows the ledger cannot give: the share is never
   taken as unspent. The
   ledger keeps hourly totals, not the time of each request, so the window is
   the clock hour, for the count, the reset and the share alike, and the floor under each interval keeps spending even
   through it; a finer window would need finer ledger rows.
   Keeping probes inside a share of their own is what keeps a probe, which
   runs whether or not anything changed, from using the room the woken ticks
   and the passes need.

A refused request ends its run: that run's repositories wake nothing and
keep what the last run saw, the probe prints why and when the refusal
clears, and it exits as a run that went as meant (a refusal is the budget
working, not a fault), so the next run, or the sweep, finds the change.
Where the forge's probe reads with several credentials (below), a refusal
ends only that credential's run; the others decide and wake as usual.

Each probe's interval has a **floor**, the smallest interval at which its
requests stay inside the probe share: its cost per run times 3,600 seconds,
over the share of the limit it binds against, summed over every probe that
spends against the same quota owner (several Linear teams on one person's
allowance count together, and a Jira scope joins them once its window is
known). A run's cost is its observed one: each page a run reads is charged,
and a run that grows past its estimate raises the floor from the next run
rather than spending past the share unseen. The forge's probe keeps what its
last applied run cost in GraphQL points on each quota owner's allowance
beside what it saw, and the floor takes each owner's cost where it is above the
figure in the table, computes each owner's floor on its own (the runs that
share an owner summed) and binds on the largest; where that floor is above the configured interval, an
applying probe that starts less than three quarters of it after the last
run asks nothing and says when it may, so a grown run slows the next
whatever timer runs it, and a timer's own slack never skips a run the
installed interval allows. With the figures above: the
forge's combined search floors at 14.4 seconds (one minute after rounding),
Linear's at 15 seconds for one scope (a multiple of that for several scopes on one allowance), and
Jira's five minutes until the transport reads an hourly point quota.
Jira reports that quota in `RateLimit-Policy` and reports the reset and,
when available, the remaining points in `RateLimit`. The transport also
reads the beta-prefixed forms. Jira's per-second request limits describe
a separate allowance. The app quota shares one probe budget across sites
using the same credential. A tenant quota is recorded for its site. After
release, compare the ledger's estimate with Jira's quota telemetry where
available. If Jira reports the remaining balance, measure the difference
between two probes in one hourly window while other requests to those quota
owners are paused. See [Jira Cloud rate limiting](https://developer.atlassian.com/cloud/jira/platform/rate-limiting/).

Each service's probe runs as its own job on its own timer, so an interval
is whole minutes and the floor rounds up to one; where the scheduler is cron,
the floor rounds further up to an interval a crontab line expresses (one that
divides an hour, or a whole number of hours that divides a day). A configured interval under its
floor is raised to the floor, and install and the tick's report say so:
install prints each probe's configured interval, its floor and the
interval it installed, with why it was raised, and, where the forge's probe
reads with more than one credential, each quota owner's floor beneath it; the tick's report prints
the same line for every raise, saying the probe runs at most that often,
since a host on `main`'s release keeps the timer an earlier install wrote until it runs
`jig dispatch install --yes` again. The dashboard shows a host need
(`probe-floor`, Probe interval raised to its floor, act Investigate) only
where the machine file names that service's interval (the map form) and
the floor from the estimate in the table above, not the last run's
observed cost, is above it: a floor a grown run raised comes and goes with
the runs, and is the report's to say. The need keeps its age while that
stands, is withdrawn once it does not, and is kept as it was by a tick that
cannot read the probe's state. An interval is never refused, so a host that
sets 1 minute everywhere gets the fastest the budget allows. On cron, an
interval longer than the longest a crontab line runs, 12 hours, runs at
12 hours, more often than configured, and install says so. The floor protects the
probe's spend, not the woken ticks': a repository's tick is started at most
once a minute whatever the probes see, and what a woken tick reads is what a
sweep would have read for the same change, so the probe's own spending stays inside the
share. A tick woken earlier reads for the change that woke it, and changes
that a sweep would have read together may wake several ticks, each at most a
minute apart, so the woken ticks' reads can grow; the dispatcher's report
counts them so the sweep interval grows on the evidence.

**Each credential a host serves.** A host may serve several forge
credentials (the machine file's `serve` entries, each person's own
account), and the forge client may pick its account by the repository a
command addresses. The forge's probe therefore runs once for each forge
credential the repositories it reads are read with: for each repository it
asks which quota owner a run addressing it spends (the budget's own owner,
found and kept per repository once a day and shared with the tick, so one
`GET /user` a day for each repository at most) and groups the repositories
by it. A run for an established owner names one of its repositories
(`GH_REPO`), so the client picks that account and the run is admitted
against that owner's probe share and recorded there: its ledger rows are
kept under that repository's credential, so one stored login's runs on
different accounts keep apart. The repositories whose owner is not
established, and every repository of a client that sends a token (whose
user is the same whatever the repository), are read in one run that names
no repository, as the signed-in account; a client that picks one account
for every repository makes one run. A repository whose owner lookup failed
is read in that run too, and the report says so with the lookup's reason.
Each further credential costs one more GraphQL search, 2 points before
pagination, on its own allowance.

Each owner's run reads from its own last read: the probe keeps, per quota
owner, when its run last read, and starts that owner's window the overlap
(10 minutes) before it, never more than an hour back. An owner the kept
state holds no time for (one never read, or whose key changed, or a state
that keeps no time per owner) reads from the last probe's time, and a first
probe, with no state, reads the last minute. A run refused for a rate limit
leaves that owner's
repositories exactly as the last probe kept them (every update time and
every open pull request's head and checks), its last read time and its last
cost (the estimate's, for an owner with none, so the floor counts its
allowance); its next run reads the whole gap, so an update made while it
was skipped wakes then, and an hour-long gap leaves the rest to the sweep.
The probe's own time, which the floor's wait counts from, is the time of
the run.

The probe's report gives each credential's run (its account, where its
window started, the repositories it read, its calls, cost and remaining
balance, or why it was skipped) and names each repository not visible to
the account its run read with, whose changes wait for the sweep.

**On an enrolled host** the probes are replaced by the hub's change feed while
the hub answers, so they spend none of the host's budget; when the hub does
not answer they run again and spend the host's share of any budget the hosts
share, pausing while it is spent, the ticks reading at their interval ([control-plane.md](control-plane.md#the-world-view-events-first-reconciled)).

### The cost ledger and what is reported

Every call adds to a ledger row: the hour, the system, the credential's
key, the operation, the caller (a tick, a pass and its stage, a person's
skill), and for that row the requests, the cost in the system's own unit,
the time and the count of each failure class. Rows are totals for an hour,
kept 7 days, in the budget database.

Where a transport knows the repository a call addressed, the row's part
that repository took (its requests, cost, unknown costs and
`304 Not Modified` answers) is kept in a table beside the row,
`outbound_cost_repository`, for the same reason as the quota table. The
`gh` path reads the repository from the command line alone: its
`-R`/`--repo`, a `repos/<owner>/<repo>` route, a GraphQL request's
`owner` and `name` variables, else `GH_REPO`; the `fetch` transport takes
it from the call or its route. What a row holds beyond its repositories'
parts, and a row without any, is spending on no known repository.

A GitHub row also names the quota owner's key and the window of the
owner's record it spent (core, GraphQL, search, none, or unknown), in a
table beside the rows so a release that writes the row's columns by
position still writes it. The window is taken from evidence: the limit the
answer's `x-ratelimit-resource` header names, else the `gh api` route,
else a table of the subcommands Jig runs and the API each mainly spends
(`gh pr view` and `gh issue list` GraphQL, `gh run list` and `gh label
create` core); a subcommand the table does not know is unknown, never
guessed. The forecasts and reports read each row's window and match it to
its owner's balance; a row written before owners were kept is matched by
its credential, or the owner the machine has since learnt for it, and its
window is inferred from its unit and operation and marked as such.

- The tick report has one line per system: the balance, what the tick
  spent, and its costliest operations.
- `jig budget` prints the same over the last hours, per operation, per
  caller and per repository, with `--json`. A call with no credential to send
  with (no Linear key, and a `linear` client holding none) spends nothing and
  is kept under no credential, with no requests; `jig budget` lists such calls
  apart, under "no Linear key configured" with their callers, and labels a
  logged-in client's identity as that client's own login, so neither reads as
  a key that keeps failing. A Linear application's token, which the Linear
  adapter reads on beside the personal key, keeps its own rows under a key
  derived from the application's client id, and `jig budget` names it.
- A quota the last hour's spending would empty before it refills raises one
  [need](../GLOSSARY.md#need-class), a class of its own in the needs registry, naming
  the operations that spend it.
- The dispatch dashboard reads the same ledger once the page shows quotas.

### Failure classes and their policies

A transport returns an [`Outcome`](../docs/adr/ADR-0012-failures-as-values.md)
whose failure code is one of these. No caller reads a status or a message
to tell them apart.

| Class | What it means | Retried inside the call | A person is told |
| --- | --- | --- | --- |
| `rate-limited` | The system refused the credential, or the budget record says the caller's share is spent; it carries the time it clears | No: nothing is sent before that time | Never for the wait itself; the low-quota need says why |
| `local-contention` | A scoped service read could not acquire the host’s request budget lock, so it sent nothing | Admission waits up to 100 ms or a quarter of the remaining read deadline, whichever is shorter | No. The read can fall back directly and the hub receipt skips this failure |
| `unreachable` | No answer: the name did not resolve, the connection failed, or the deadline passed with nothing received | Reads, once, after a jittered backoff; writes never | After the failure ledger's count in a row |
| `too-costly` | The system ran out of time on the request, or priced it above what one request may cost | A paged read asks again at half the page | When the smallest request fails: the query is the defect |
| `server-fault` | The system answered at once with a 5xx status | As `unreachable` | After the failure ledger's count in a row |
| `unauthorized` | The credential is missing, expired or refused | No | At once, once per credential |
| `not-found` | What was asked for does not exist or is not visible | No | No: an absence is an answer |
| `invalid` | The system refused the request as malformed | No | Yes: a defect in the request |

A `local-contention` refusal counts as zero requests and zero cost under its
own class. The ledger retries that write for up to one second if the same
lock also prevented recording it.

For a model provider, `too-costly` also means the account's credit is
spent, and its policy differs: see [§ Model providers](#model-providers).

A write whose answer was lost is `unreachable` with a mark that the request
was sent: the caller reads the item again before it writes again.

### Model providers

A model provider is the fourth kind of system under the rule: it limits its
callers, charges for use and refuses a caller whose credit is spent. It is
unlike the forge and the trackers in one way that shapes everything below.
**Jig does not send the model requests.** A harness
([ADR-0026](../docs/adr/ADR-0026-the-agent-harness-is-an-interface.md))
sends them, many to a pass, from inside a session Jig started. What Jig
governs is the *launch*: whether a pass may start on a provider account, what
it may spend, and what it cost. Jig sends two requests to a provider itself:
the [offline measurement](provider-accounts.md#measuring-a-fast-decision-model)'s
call, and the read of an OpenCode Go account's
[usage windows](provider-accounts.md#usage-windows) before a launch. Each goes
through a transport built from the library like any other.

**What a provider limits.** The limits differ by provider and by the account's
plan, so a profile models them and holds none of their numbers.

| System | What it limits | How a limit refills | How an answer reports it | How it refuses |
| --- | --- | --- | --- | --- |
| A model provider, by API key | Requests and tokens a minute; for a prepaid provider, a credit balance; for a postpaid one, a spending limit the account holder set | A rate limit refills continuously or at a window's end; a balance refills only when a person adds credit | Rate-limit headers where the provider sends them; a usage block in each answer, with the cost where the provider reports it | 429 with `Retry-After` or a reset header for a rate limit; 402 for credit spent |

**The failure classes, for a provider.** A harness implementation maps what
its program reports of a provider's refusal to the closed classes, so the
dispatcher never reads a status or a message to tell them apart:

- **402 is `too-costly`: the account's credit is spent.** It is not retried,
  since waiting does not clear it. The dispatcher parks that provider account,
  raises one [need](../GLOSSARY.md#need-class) that names the account, and starts no pass
  on it until a person clears the park. A second account of the same provider
  keeps launching: the park belongs to the account, never to the provider or
  the host.
- **429 is `rate-limited`, with the time it clears.** It is retried: a pass
  that meets it before it changed anything records that it waits until the
  time, and the dispatcher starts it again then, as for any rate-limited
  class. It is never an unknown wall, and it raises no need for the wait
  itself. Where the provider names no time, the wait is the library's, at
  least a minute and longer with each repeat.
- **The account's own spend cap is a `rate-limited` refusal too.** The
  [cap](provider-accounts.md#the-spend-cap) is the caller's share, and a
  spent share is refused with the time it clears: the next day boundary for
  the daily cap. The need raised when the cap is reached says which cap.
- `unauthorized`, `server-fault`, `unreachable` and `invalid` mean what they
  mean for any system. A stop the harness implementation cannot classify
  is a pass failure and is never recorded as a wall.

**Admission happens per launch.** A launch on a provider account is admitted
before it starts, in this order, and the first refusal ends it:

1. The repository's [provider allow list](provider-accounts.md#the-provider-allow-list)
   names the account's provider. A launch that would send a repository's
   code to a provider the list lacks is refused, and nothing is reserved.
2. The account is not parked, and its credential reference resolves.
3. The day's remaining cap covers the reservation: the per-run ceiling when
   the account has one, else the account's mean pass cost over its last 20 passes, read from
   its launch records, else one tenth of the cap. The budget record holds
   the reservation, as it holds a request's.

A pass that ends gives back its reservation and the budget record takes the
cost the harness reported. A pass that ends with no report keeps the full
reservation for the day and is recorded as unknown, never as free.

**A usage report becomes a ledger row.** Each harness implementation reads
its program's usage output at the end of a pass (and a transcript's usage
blocks where the program writes no summary) and returns the input and output
tokens, the cost the program or the provider reported, and the model. One
ledger row is then added or increased, in the same shape as every other
system's:

- the system is `model-provider:<provider>`, the credential's key is the hash
  of the account's identity ([provider-accounts.md](provider-accounts.md#the-identity-of-each-kind-of-account)),
  and the operation is the stage that ran (`Pickup`, `Rearm`, `Followup`,
  `Steward`, `Measurement`), the key the cost report groups by;
- the caller is the dispatcher's tick, or the person's skill that started the
  pass;
- the requests are the model requests the program reports, else 1 for the
  launch; the cost is in micro-dollars (millionths of a US dollar), as whole
  numbers like every other unit; the time is the pass's own.

**Where the provider reports no cost, the cost comes from a configured
price.** Each `models` entry's `price` gives dollars per million input tokens and per
million output tokens for each model it may run, and the row is marked as an
estimate, as the `gh` wrapper marks its own. For example, Gemini 4 Neon costs
$3 per million input tokens and $15 per million output tokens on the Gemini
API (blog.google, read 2026-11-20): a pass that read 400,000 tokens and wrote
40,000 is $1.20 for the input and $0.60 for the output, $1.80 in all. The
price is a conservative estimate of the token charges: it does not separate
cached input, which a provider may bill far lower, so the row says so and the
real cost replaces it where the provider reports one. It is not an upper bound
on the total: a charge that is not per token, such as a provider's paid search
or map grounding, is outside it, so an account's configuration lists a model
with such a charge only when the pass turns the feature off, and a pass that
bills one anyway is recorded at the cost the provider reports. Where only
some of a pass's requests report a cost, those costs are kept and the price
covers the other requests' tokens alone. A model
with neither a reported cost nor a price is recorded with an unknown cost and
the account's day counts it at the reservation; where some of its requests did
report a cost, the budget record keeps it and the day counts it beside the
reservation, while the hourly row counts the pass as one of unknown cost. An
OpenCode pass started on no model chooses its own, so where its usage names
none no entry prices it, a list of one included. The
dispatcher shows the account as `cost unknown` so a person adds the price.

**A caller whose calls all fail.** The ledger records every caller, but the
tick's receipt and the failure ledger speak only of the tick's own calls and
its passes'. A caller outside them (a skill a timer or a person runs) that
sends calls which never succeed, such as one started with a configuration
directory holding no login, would otherwise repeat them unseen: each run is
a new credential, so no single key shows a count. The tick reads the ledger
it already reads for the quota forecast and raises one `calls-failing` host
need per caller and system with credentials whose every call to it was
refused, as `unauthorized` or `invalid` (at least 20 calls in all), naming the
caller, the classes and the number of credentials. A credential is judged by
its own calls, so another credential of the same caller that works does not
hide it: a skill is the caller of every run that uses it. The cure is the caller's: a login, or not running.
A caller of the forge asks once who the client is and, when it cannot say,
sends nothing more (ADR-0021: reuse an answer before sending). The drive
doctor asks once per run, whatever it was asked to do: the recovery of every
leftover record and the diagnosis of every CI hold share the answer, and a
run whose client names no login ends with that one failing call, one line on
standard error and exit `4`.

**What is reported.** `jig budget` and the tick report add a line per
provider account: the day's spend against the cap, the passes it paid for and
the costliest stages. A cap the last hours' spending would pass before the
day ends raises the same low-quota [need](../GLOSSARY.md#need-class) the other systems
raise, naming the stages that spend it.

**A plan's usage windows, read before a launch.** An OpenCode Go account's
launch reads the plan's rolling, weekly and monthly windows in its wrapper,
once its key resolves (`plugin/shared/outbound/opencode-go-usage.ts` over
the governed HTTP transport, `plugin/dispatch/lib/usage-windows.ts`): a
`GET` of the base URL's origin and `/zen/go/v1/usage`, with a deadline of
10 seconds. It costs one request, recorded in the ledger under
`model-provider:opencode-go`, operation `UsageRead`, keyed by a hash of the
account's identity. What it found is kept for 5 minutes, a failure as well,
and a launch on the account in that time decides on it, so an account costs
about one request every 5 minutes (some 288 a day) and an idle one none;
nothing locks the read, so launches that start together after a reading
expires may each send one. A reset more than 32 days ahead is an answer
that does not read, so no answer parks an account longer. The
endpoint's own rate limit is not published; its 429 holds the address for
the account in the budget record until its `Retry-After`, or a minute doubled
for each in a row up to fifteen. A spent window (`rate-limited`, or 100% or
more) parks the account until the latest reset of the spent windows; a 401,
a 403, an `AuthError` or an `EntitlementError` is `unauthorized` and holds the
account as a refused credential does; any other failure parks nothing and
the launch goes ahead, the failure kept where `jig budget` and the dashboard
show it.

**What a reader sees of an account.** A pass whose account is parked or
over its cap does not start, and the dispatcher's reading shows the account's
state and the time it clears. A pass is never moved to another provider's
account on its own: only an account of the same provider and harness, which the
repository's list already allows, takes a launch an account's park or cap
refused.

### What a reader does without an answer

- A reader that keeps a reading shows it with its age, as the served queue
  does while its tracker is rate limited.
- A system that returned `unreachable` or `server-fault` is held for the
  rest of the tick (`hold`, kept in the dispatcher's state directory for
  the next tick). The next tick sends one probe request, and reads on only
  when it is answered. Linear's OAuth token endpoint and GraphQL API have
  separate holds. When token issuance is unavailable, the adapter can
  still use the personal key to read through GraphQL.
- A tick exits 0 when every failed read is of a class that clears by
  waiting and under its threshold, or is a parked drive's review thread
  answered `not-found`. The failure ledger counts in a row per cause, and a
  `rate-limited` read does not count before its reset. A read a turn makes
  for one item (a pull request's comments, a parked drive's thread, a base
  branch's head, a claim marker) carries its call's class on the item's row
  and counts the same way; one that answered but does not parse carries
  none and fails the turn.
- **An absence is an answer, for a parked drive's thread.** A thread read
  that the system answers `not-found` (the credential the tick reads with
  cannot see it) is not waited out, since waiting does not change it, and is
  not a failure of the turn either. Its row keeps the class on the
  repository's report, and the park stays unanswered: nothing it would have
  decided is decided. The repository's other items are planned as usual,
  the tick's exit is not changed by it, it adds no row to the failure ledger
  and nobody is told; a turn it leaves otherwise successful settles as any
  successful turn does, retiring the repository's and the sweep's earlier
  failure rows. A read of another class beside it decides the failure's class
  and its waiting policy; the absence never outranks it. So one thread that a
  credential cannot see does not mark every tick of a host failed or grow
  into a host-wide need. Any other `not-found` stays a failed read: an item
  that should exist and does not (a base branch's head, a repository's own
  record) says the repository is not as the tick needs it, and fails the
  turn. Every other class that does not clear by waiting (`unauthorized`,
  `invalid`) fails the turn as before.
- A pass that meets `rate-limited` before it changed anything records that
  it waits until the reset, and the dispatcher starts it again then.
- A process with no credential for a system at all (no Linear key, and a
  `linear` client that is not logged in or not installed) learns it at its
  first call, and every later call through that client fails
  `unauthorized` before it leaves (`shared/outbound/missing-credential.ts`);
  until it knows, its calls through the client go out one at a time, and
  the knowledge holds for a few minutes. A tick names the missing
  credential once on its receipt and, when nothing else failed, exits with
  the class's status, `9`, its failure ledger row told at once; a repository whose reading the missing credential cut keeps its tracker
  part of the line from the last reading that had a credential (one read
  before the credential was lost keeps its fresh reading, and a launch
  without a credential cuts none), and no account is probed or held for it.

### Bounding what a call can cost

- Every call has a deadline, shared by its retries.
- Every list a query selects has a page size. Each query is declared with
  its name and a **cost ceiling** with a declared unit. The unit is
  objects: a path's size is the product of the page sizes along it, and the
  query's size is the sum over all its paths, sibling selections, fragments
  and repeated selections included. Where the system charges in its own
  unit (points) and its formula is computable from the query text, the
  query declares that unit and the gate computes the formula, scalar
  charges and rounding included. A ceiling is only compared with a
  quantity of its own unit, and a query costing exactly its ceiling
  passes.
- A paged read goes through `paging`: on `too-costly` it asks again for
  half the page, down to one item, and keeps the size it ended at for the
  next run.

### The gates and the lens

- `scripts/check-outbound-boundary.ts` widens `check-tracker-boundary.ts`
  to every system: a request to an outside host, or a run of a system's
  command-line client, outside that system's transport fails. The calls
  that predate the rule are listed and counted, and the count may only
  fall.
- `scripts/check-query-cost.ts` reads every declared query: a list with no
  page size fails, and so does a query whose total passes its declared
  ceiling.
- The review skill gets an integration lens, the obligations as
  questions, owed by an `integrations` area of the change-area catalog that
  matches the transports and the library.

## Build order

The remaining work is:

- **The gates and the lens.** Add the outbound-boundary and query-cost gates,
  then the review integration lens they require.

The change probes' share of the work is built and tracked in the dispatcher
design's [build order](dark-factory-dispatch.md#build-order): the probe caller
in the budget (step 15), the Linear probe (step 16), the Jira probe (step 17)
and the forge's issue search (step 18).

## Left out

- **A practice module** for the repositories Jig audits. Jig runs under the
  rule first; a module follows when a repository has validated it.
- **Priorities among callers beyond the dispatcher's share.** Reserving
  part of a budget for writes or for a person's skill waits for a host that
  shows one starving the other.
- **A queue.** A refused call returns at once with the time it clears. The
  callers are short-lived processes that run again; nothing holds requests
  in memory to send later.
- **Webhooks to each host.** Being told of a change costs less than asking,
  and needs an address the system can reach, which a host does not offer.
  The hub takes the forge's and the tracker's webhooks as its main feed for
  every enrolled host, and its forge and tracker calls go through these
  transports over `fetch`, with the library's portable parts split from
  its machine stores
  ([control-plane.md § The world view](control-plane.md#the-world-view-events-first-reconciled)).
