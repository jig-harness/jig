# What the hub can show and what a team can learn

**What problem this solves.** A pull request opens while every execution
host is asleep. A person should see it as soon as the source reports it.
Later the team wants to know why small changes took all week, which
checks helped and what the work cost.

This chapter of the [hosted hub proposal](hosted-hub.md) describes the
live dashboard and the evidence behind comparisons. Today the
[hub](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/hub/README.md) already keeps source facts, but its
[dashboard reader](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/hub/core/feed-world-load.ts) looks up
targets named in host reports. The proposed page starts with the sources.

## The live inventory

Keep a current row for each in-scope item and pull request. Key it by
source instance, repository or tracker namespace, kind and stable source
identifier. Keep names and numbers as aliases. Record explicit links
between items and pull requests, including who supplied each link.
Allow several on either side. An ambiguous branch name leaves rows
separate.

| Who knows | What the page can show |
| --- | --- |
| Tracker | Title, state, priority, assignee, estimate, dependencies and source update time |
| Forge | Open, draft, closed or merged, labels, head and base commits, checks, reviews, conversation count, unresolved threads, files, additions and deletions |
| Drive records | Review rounds, verified commit, stops and gaps in the history |
| Hub in [managed mode](../GLOSSARY.md#managed-mode) | Eligible or waiting work, reasons, decisions, attempts and acknowledged results |
| Execution host | Session, occupied slots, progress, usage and last report time |

Keep source revision, source update time, hub observation time and latest
successful confirmation per fact family. A check delivery cannot refresh
reviews. Reject older revisions. When order is uncertain, request one
[governed read](outbound-calls.md) and mark the disputed fact unknown.
Show the age and extent of incomplete inventories. Apply a confirmed
removal only to its source and scope. Absence can remove a row only
after a complete, consistent snapshot of that same scope. Record the
row revision before the scan. Remove only if the row has not changed
since and the snapshot covers that revision. If pages can shift during
enumeration, confirm each absence individually at the source. A failed
read or lost permission proves no deletion.

Work shows the source state beside the execution state. For an offline
host, show when it last reported, exclude its slots from current capacity
and label its spend “through last report”. Keep counting any costs
reported independently, such as a hosted review. Opening a page spends
no upstream reads. Replaying host reports cannot reopen closed work.

In Merge, use every in-scope open pull request as a refresh candidate, not as
a merge candidate. The configured ready or converged labels can prioritize its
refresh; a candidate appears as **Checking** until the [shared readiness rule](../docs/adr/ADR-0029-merge-readiness-is-read-from-facts.md)
places it. A confirmed conflict is removed from Merge before the readiness
command is shown, while its refreshed inventory remains visible in Work. Bind
comparisons to both commits. A change to either
invalidates dependent evidence and clears the command, including while
the forge recomputes mergeability. Recheck affected comparisons centrally.
Apply the [ten-minute active bound](control-plane.md#how-fresh-each-fact-is)
to **every** readiness candidate, including facts-route candidates with
no drive. Read the complete thread inventory within that bound even if
no delivery arrived and other resources stayed unchanged. Budget the
reads centrally. Expire the rank and command on the page at the earliest
required evidence expiry, even offline. Show **Checking** until all
required evidence is current. A confirmed conflict updates Work in the same
[viewer feed](../GLOSSARY.md#viewer-feed) batch. A phone resuming after
a missed base change must clear stale actions before showing fresh data.

## Measurement and comparison

The [Delivery Unit](../GLOSSARY.md#delivery-unit) and
[managed review](../GLOSSARY.md#managed-review) studies share a question.
How much work reached acceptance, what did it cost to check and correct,
and which problems still escaped? Trace a result back to its original
scope, revisions, reviews and charges. The
[evidence review](hosted-hub.md#evidence-before-generating-validators)
identifies what each source must supply. Preserve facts independently of
any proposed score or choice of reviewer.

From [cutover](hosted-hub.md#what-to-review-before-planning-delivery),
capture facts that later queries cannot recover. Include observed
transitions, event and observation times, outcomes and available usage.
Keep source, identity, revision and coverage with each fact. Apply
permission, retention and deletion rules from intake. Mark missing
history explicitly. Later comparisons and exports can use only the
evidence still available to the viewer.

At pickup, preserve the original forecast of elapsed time, effort and
cost for the item or change, including the source, revision, time, units
and any range. Capture type, area, size, expected complexity and the
[routing rules](agent-routing.md) in force.
Keep subsequent estimates as revisions. A default routing tier cannot
supply a missing estimate. Compare points within their own scale and
numeric forecasts only against observations in the same units. Show
actual scope changes, touched areas, files and review rounds alongside
the original classification.

Count one forecast per estimated item even when several pull requests
deliver it. Measure from pickup until the tracker confirms delivery and
every required pull request has merged, using the later time. Require
an explicit set of deliverables. Missing or ambiguous links leave the
item open for this comparison. Show cancellations separately. A pull
request with its own forecast belongs to a separate comparison ending
at its merge. Never copy the item's estimate onto its pull requests.

Join the [work order](../GLOSSARY.md#work-order), attempt and
[authority generation](../GLOSSARY.md#authority-generation) to the
host's launch and any child runs. Preserve each attempt's actual model,
effort setting, harness, procedure version, start, end and outcome.
Key observations by source and stable event identifier. A newer revision
replaces the prior contribution. Count each provider charge once across
reporters, even on replay. Count an actual retry even if it failed.
Count a merge once per repository and pull request. A shared launch counts
once overall and stays unallocated across affected items unless its
parts are measured independently.

| Question | Measurement |
| --- | --- |
| Where did time go? | Plot active intervals and waits for checks, capacity and people on separate tracks. Count concurrent slot hours separately from elapsed time. Clip waits to the window and flag open ends. Report outstanding age, arrivals, completions and observation gaps. |
| What did it cost? | Report [pass usage](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/dispatch/lib/pass-usage.ts) to the hub before local pruning. Separate metered charges, rate-based estimates with price version, subscription tokens, reservations and missing bills. Keep outbound request quotas separate. Exclude child tokens already in parent totals and [overlapping worker records](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/dispatch/lib/capacity-workers.ts) from additional charges. |
| What did verification buy? | Show runs, retries, independently confirmed findings by severity, false alarms, unresolved claims, reverts and defects confirmed after merge with their observation window. A resolved thread establishes disposition alone. |

Follow [M11](../modules/M11-process-observability/README.md#measure-the-work-behind-a-review-finding)
and the [review finding cost study](review-finding-cost-study.md)
([#3427](https://github.com/jig-harness/jig/pull/3427)). The study uses
locally assembled evidence. Where supplied, join repeated findings by
change and normalized cause. Keep reviewer spend, responding agent
investigation and repair, observed human effort and elapsed wait distinct.
Withhold cost per confirmed finding for incomplete measurements, unmatched
changes or zero confirmations. Show observed totals, sample sizes and
coverage. Keep simulations and controls separate.

### Review and approval waits

Use [review events](hub-protocol/catalog-identity-and-sources.md#reading-pull-request-approvals)
to time each request or renewed request to the first response from that
reviewer. End unfulfilled requests separately on withdrawal, replacement
or closure. Time a required approval from when the requirement became
outstanding until it was satisfied. Keep forge and Jig intervals separate.
Use effective transition times. A poll establishes only an observation
bound. Split at head or policy changes and reopen a wait after dismissal
only if approval is again due. Count elapsed overlap once and report time
blocked solely by approval only where all other blockers were known clear.

Show changes requested, dismissals, supersessions and reapprovals per pull,
separating repeated review on one head from review after a push. Report
open waits and missing endpoints, hidden events or incomplete history
separately. Never substitute zero. Compare like workloads under comparable
approval rules, separating human, automated, mixed and unknown review.
For each cohort show distinct merged pulls with independently confirmed
escaped defects over all eligible merges observed for the same follow-up
window. Report missing follow-up separately. Approval earns no quality
credit and these comparisons cannot establish causation.

## Seeing where the work went

[Analytics, what came of the work](analytics.md) proposes to replace this
section. Until its decisions are made, both are plans and neither is built.

In **Health**, align daily charts of merges, oldest wait, metered spend
by stage and confirmed defects. Shade gaps and show counts under each
point. Plot spend by charge date. Separately, group changes by merge
date and divide the complete spend on those changes, including earlier
charges, by their distinct count. Show open and abandoned costs beside
it. Withhold the ratio if costs are missing or no changes merged.
Compare equal windows side by side. Filter by repository, area, work type, size,
complexity, procedure, version or model where permitted. Show raw changes
beside rates weighted to the baseline's [workload mix](../GLOSSARY.md#workload-mix).
Keep open and unknown cases visible. Withhold comparisons when groups
cannot be matched. For defects, require the same observation time after
each merge. Report newer merges awaiting that window separately. Never
average daily medians.

Select an interval to plot estimates against actuals with a diagonal
for equal values, or distributions per size for categories. Select a
point to open its timeline in Work with the change, review evidence and
cost of each attempt. Offer a table with units and text labels that
supports the same selections by keyboard or touch. A phone loads the
selected detail on demand.

**Worked example.** Of 12 small pull requests estimated at two hours each,
eight merged within two hours, two took six hours and two remain open.
The chart shows 8 of 10 completed on time with two outstanding. Both
late changes spent four hours waiting for the same check. Their
timelines show one paid retry each at three dollars. Human effort remains
unknown. Inspect the failed checks and missing test setup before proposing
a shared fixture and an earlier verification step. Compare matched changes
after the trial for waiting time, retry spend and defects confirmed after
merge. A shorter wait alone cannot establish that the check preserved quality.

Apply [viewer grants](hub-interfaces.md#who-can-do-what) **before**
joins, totals, filter choices, charts and export. Keep public facts apart
from private host measures, including usage, release and capacity.
Never expose a hidden contribution by subtracting visible counts from a
fleet total. Offer a paged, versioned [JSON Lines](../GLOSSARY.md)
download of the selection with definitions, units, window, coverage, approximation and
source revisions. Bind the whole export to a retained immutable revision set
and a fixed observation cutoff. If that view is pruned or corrected before a
later page is served, cancel the export to avoid mixing revisions. Bind pages to a
[grant revision](../GLOSSARY.md#grant-revision). Recheck each page and
cancel on revocation. Exclude credentials, paths, prompts, diffs and
comment bodies. A downloaded copy is under the recipient's control.

## Instance boundaries

A [hub instance](../GLOSSARY.md#hub-instance) belongs to one person or
organization. One organization can include several teams, forge
organizations and tracker workspaces. Access still depends on each
grant. At cutover run one instance per deployment. Hosting unrelated
customers together is outside this release.

Assign a stable instance identity when provisioning the hub. Keep it
across key rotation and authorized moves. Bind the database, backups,
recovery log and signing keys to it. Resolve the [authenticated
instance](hub-interfaces.md#who-can-do-what) to a trusted database
connection before any operation. Check that the store belongs to
that instance. Stop on mismatch. Never open a database named by a
caller.

Within that boundary scope accounts, work, queues, feeds, caches,
integration deliveries, exports, resource budgets and retention.
Include instance identity wherever data crosses stores, waits for a
background job or shares a cache. Back up, restore and delete each
instance independently, including archives and purge records. A backup
cannot activate a second writer.

This routing lets a future deployment use a separate database per
instance without adding a `tenantId` column to every table. Sharing
tables would require separate design and proof of row isolation.

## Storage and retention

Keep high-volume source facts in their repository or tracker
[partitions](../GLOSSARY.md#hub-partition), reports in their host
partitions and grants in the directory.
Keep all [coordinated work](hosted-hub.md#who-may-publish) for one hub
in one work partition. Store eligibility, attempts, leases, stops,
budgets, shared claims, branch reservations and effects there. Apply
source changes to that partition as ordered, replayable inputs.
Enforce [grant revisions](hub-interfaces.md#changing-access-across-partitions)
locally in every affected partition.

Commit a change and the local record of what to refresh together.
Background jobs consume these records in bounded batches, checkpoint
progress and merge authorized results across partitions. Bound concurrent
queries and reserve capacity for webhook acknowledgements, renewals and
live reads. Show how far each chart has caught up.

Keep [existing source limits](control-plane.md#how-long-it-keeps-things)
and separate short-lived operational telemetry from trend data. Proposed
limits for **new numeric observations** run from the end of each period.

| Keep for | Detail available |
| --- | --- |
| 28 days | Individual measurements with restricted evidence links, exact pooled distributions and corrections |
| 400 days | Daily totals, denominators, missing counts and histograms, which count samples in fixed ranges |
| 24 months | Monthly summaries with the same units, definitions and range boundaries |

Before pruning individual charges, keep cumulative amounts, coverage
and charge identities for open work, separated by permission boundary.
At merge, transfer each contribution once to that merge period. Keep
enough identity and revision information to reconcile late bills and
correct both the charge and merge periods. A change that runs for 40
days and costs five dollars on day one and two on day 40 contributes
seven dollars to its merge period. The daily spend chart retains the
two charges on their original days.

Use whole days and months in Coordinated Universal Time. Record late
events against the period in which they occurred. Publish each summary
before pruning its inputs or mark a gap if the job missed expiry.
Read one resolution per interval. Merge compatible range counts
and display the range containing a percentile once samples expire. Never
infer exact values or offer filters lost with detail. Group separately
by permission boundary so a narrower grant can exclude whole groups.
Rebuild affected periods on correction or deletion. Where evidence has
expired, withdraw affected summaries until a verified replacement arrives.
Propagate withdrawal through monthly totals, caches and exports in progress.
Replay must respect expiry and purge markers. Keep deletion records
outside the restore set for as long as a backup could revive the data.

Protect pending and uncertain writes, stops, retry limits, requests,
grants, receipts and delivery identities independently of chart and feed
expiry. For each authority partition, use the [authorization ledger's
write order](hub-enterprise-auth.md#sessions-cookies-csrf-logout-and-revocation).
Serialize changes. Before acknowledging a transition or releasing an
effect, persist the next sequence number and a versioned change record
sufficient to reconstruct its complete effect on state. Include the
partition, operation identity, expected prior revision and new values
or explicit removals. A narrowing must specify the surviving grants.
A pending retry needs its arguments, caller, key, revision, receipt
and remaining budget.

Keep the recovery log outside the Hub database backup. The
[default is a second SQLite file](../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md#2026-12-20--the-recovery-log-is-a-sqlite-file-by-default-v113)
on the Hub's disk. Until a second copy exists, losing the disk loses
both files. If a record refers to a payload, first persist that immutable
payload independently, restrict access and verify its digest. Omit unrelated
personal data. A digest alone cannot restore the change. After the
append is confirmed, commit the state and sequence locally before
acknowledging. An uncertain append or failed local commit blocks
further effects until reconciled.

Back up authoritative records separately from derived views. Retain the
log needed by the oldest supported backup and purge each replay record and its
independent backups once its replay obligation ends, using durable purge
markers that propagate to every copy. A purge may remove sensitive evidence
while retaining the minimum non-sensitive settlement record needed to block or
reconcile an unresolved effect. On restart or restore, verify
each partition against the independent sequence and replay every missing
entry in order, applying each once. Remain paused on a gap, unknown
latest sequence, missing or corrupt payload, unsupported record version
or evidence of rollback. Advancing the generation alone
cannot recover a lost stop or possibly sent write. On restore invalidate
cursors, advance the [signed recovery epoch](hub-interfaces.md#registering-a-dispatcher)
outside the restore set, apply subsequent deletions and revocations,
rebuild from retained evidence and mark missing intervals. Follow the
[recovery rules](hosted-hub.md#changing-mode-and-recovering-authority).
Quarantine grants for at least six minutes, reconcile external effects
and advance the durable authority generation.
For one host, an append-only log on independent storage can hold the
sequence and replay entries. Loss of the only copy prevents automatic
recovery. Keep execution paused pending independent
proof of outstanding obligations and previous authority.

## Database design

During [stage 3a](hosted-hub.md#what-to-review-before-planning-delivery)
design one logical schema with concrete physical designs for SQLite
and PostgreSQL. For every operation record its reads, the rule
it preserves and what must commit together. For each engine specify
types, keys, constraints and indexes for those access paths. For
example, finding the next due offer needs an ordered lookup. Excluding
rival publishers needs a unique claim on the real source branch.
Cover retention, aggregation, archive and deletion, isolation under
concurrency, migrations, backup and restore.

Keep the [storage port](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/hub/core/storage.ts) shaped around
operations such as claiming work or consuming a reservation. The core
asks for the whole decision. One adapter owns the [Drizzle](../GLOSSARY.md#drizzle)
[table declarations](https://orm.drizzle.team/docs/sql-schema-declaration),
queries and [transactions](https://orm.drizzle.team/docs/transactions) for
both engines, and one place in it holds what PostgreSQL needs in other words
([ADR-0016](../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md#2026-12-23--postgresql-runs-the-same-storage-operations-v120)).
Keep generic row edits out of the port. Design for [SQLite's single
writer](https://sqlite.org/isolation.html). For PostgreSQL specify
[isolation](https://www.postgresql.org/docs/current/transaction-iso.html),
locking and retry limits. Both engines must respect
[recovery log order](#storage-and-retention). Persist the independent
entry before the local commit. Even a confirmed database rollback
after that append requires reconciliation before a fresh retry. On
failure or uncertainty, pause conflicting work and compare the log and
store by instance, partition, sequence and operation identity. Apply a
missing recorded change once. Never infer failure from a timeout or
reissue authority on recovery.

Use a small PostgreSQL feasibility prototype in that review. Race two
claims, a stop against admission and a grant narrowing against a writer.
Interrupt a commit, then recover the receipt and reconcile the effect.
Check these cases against the [same behavior](hub-verification.md#checking-storage-adapters)
on SQLite. Record gaps before settling the design. Keep the prototype
out of releases.

Specify a drained transfer between engines. Fence writers and verify
the source against each partition's independent checkpoint and retained
log. Copy the frozen instance. Compare the complete logical contents of
authoritative records at both ends using one canonical encoding across
engines. Include grants, stops, pending work, budgets, purge records and
unresolved effects, even when their original log entries have expired.
Verify every destination partition's checkpoint and retained log.
Apply the [recovery rules](hosted-hub.md#changing-mode-and-recovering-authority)
before activating the destination. Any mismatch keeps work paused.
Returning to the original store requires the same checks.

Assess these other options in stage 3a from their documented behavior.
Record gaps and unknowns. Defer live trials until considering support,
then require evidence from the actual driver, transaction boundaries,
failure behavior, limits and recovery path.

- Distinguish embedded [Turso Database and managed Turso Cloud](https://turso.tech/what-is-turso).
  Assess local [write conflicts](https://docs.turso.tech/tursodb/concurrent-writes)
  and remote commit uncertainty separately.
- For Cloudflare D1, check whether a [transactional batch](https://developers.cloudflare.com/d1/worker-api/d1-database/)
  can enforce the whole decision within [service limits](https://developers.cloudflare.com/d1/platform/limits/).
  A condition matching no rows must leave no dependent writes.
- For [SQLite-backed Durable Objects](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/),
  check that each transaction fits within one object. Model one object per
  partition, including one for all coordinated work.

Serverless execution needs a later design for scheduling, runtime
constraints and failure recovery. Database compatibility alone cannot
establish that a deployment can run the service.

## Deployment and acceptance

The standalone local harness runs `do-item` and `drive-pr` without a hub
for unmanaged work. At [cutover](hosted-hub.md#changing-mode-and-recovering-authority),
mark the start of measurement coverage and leave earlier gaps visible.
Managed automation starts with a hub and one attached dispatcher on the
same machine. More hosts can attach later. Build the [Bun](../GLOSSARY.md)
hub container from the [server release](hosted-hub.md#what-each-installation-includes).
Run it with SQLite under a separate operating system user,
isolated from sessions. A private installation can use a [polling integration](hub-interfaces.md#external-sources-and-chat)
with read-only source access and permission to submit observations alone.
Webhook delivery requires a listener reachable by the sender.

Embedded SQLite is the default for personal and team deployments at
cutover. Production PostgreSQL is the first infrastructure priority
after cutover for larger organizations and teams with an existing
managed database. Its production adapter is outside cutover acceptance.

### Benchmark profiles

Use these proposed workloads to find limits. They make no capacity
claim. Only the existing Team target gates cutover.

| Profile | Repositories | Open targets | Dispatchers |
| --- | ---: | ---: | ---: |
| Individual | 5 | 100 | 2 |
| Team | 30 | 500 | 50 |
| Organization | 300 | 5,000 | 200 |
| Enterprise | 1,000 | 25,000 | 500 |

Record hardware, database settings, data age and traffic mix. Vary
burst size and concurrent claims. Compare unrelated work with many
contenders for one branch. Identify where the shared work partition
saturates. Measure admission latency, lock waits, backlog and feed lag,
storage growth, pruning cost and recovery time. Include analytics
when supported. Report failures and the first bottleneck for each run.

### Required at cutover

At the [target load](control-plane.md#the-size-it-is-built-for), exercise
50 hosts, 30 repositories, 500 open targets, 10,000 deliveries per day
and bursts of 20 per second for a minute. Run ten live pages, usage
reports and pruning together. With [30-second holds](hub-interfaces.md#http-and-reconnects)
even idle clients average two requests a second before renewals.
Check the 95th percentile for snapshots (300 milliseconds) and host reads
(500 milliseconds), and the 99th for webhook acknowledgements (one second).
Measure source delay separately from time between applying a change and
painting it. Track upstream calls, storage growth and telemetry cost.
Replay a usage receipt after reconnect. Record it once, including its
source and time. Restrict its grant and verify that neither a row nor
a total discloses the removed scope.

Restore a backup taken before an access narrowing and an accepted
retry. Verify the removed scope stays denied, one pending request
returns the original receipt and the budget remains debited once.
Remove its independent payload and repeat. Recovery must stay paused.

### Before offering advanced comparisons and export

Repeat the load test with a concurrent export. Replay the billing
receipt in the [example](#seeing-where-the-work-went). Retry costs must
remain six dollars. A corrected charge changes the total once.
Narrow the grant during export and check that neither the next page nor
an older summary discloses the removed repository. Correct or prune a
contributing row after the first page. Require later pages to use the
pinned revision set or cancel the export. Revocation and deletion must
still invalidate it.

The detailed measurement schema, chart designs, retention sizing and
statistical validation belong to a later data design. These comparisons
inform experiments. They grant no authority to change routing or retire
checks.

## Review

On 2026-12-16 an independent Codex reviewer examined the data and
integration contracts at `dd1c23b6ae8711755080ae4415d1893c2b1bfd05`.
An independent Codex architecture reviewer examined the recovery
contract at `e985e886e365e469a349481667fbf0324c2591e2`.
An independent Codex reviewer examined partitioning and replay at
`ba3b5200c86f4a4edf6d854e2c7ac154d6790fe1`.
On 2026-12-16 an independent Codex reviewer examined instance isolation, storage
operations and data transfer at
`47c1ebea823d8a2d5eb3b4a33b732b4cf49ca7cb`.
On 2026-12-17 an independent Codex reviewer examined the measurement and
comparison evidence at `f5df65f6b0ddb20f248889a9456ebc41b3bcef22`.
