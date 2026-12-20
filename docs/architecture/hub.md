# Hub architecture and access

Can a machine start work when the Hub goes away? **With the released
plugin, pickups and drives can continue. In the proposed managed system,
new launches and writes wait.** Check which system owns the repository
before restarting a dispatcher or retrying a change.

- **Developers** can [trace a pull request](#follow-a-pull-request) and
  [find the implementation](#implementation-map).
- **Administrators** can [grant access today](../runbooks/hub.md#enroll-a-host)
  or [review proposed permissions](#who-can-act).
- **Operators** can [run the released service](../runbooks/hub.md),
  [prepare a migration](../runbooks/hub.md#switch-to-managed-automation) or
  [recover managed work](../runbooks/hub.md#recover-managed-work).

## Identify the system

| Evidence | What it establishes |
| --- | --- |
| Released plugin with `jig hub serve` | An optional service shares source reads, host reports and [claims](../../GLOSSARY.md#hub-claim). The [dispatcher](../../GLOSSARY.md) on each machine decides what to start. Follow the [plugin runbook](../../plugin/hub/README.md). |
| Code on the `hub-1.0` integration branch | The installed Hub can use a [local recovery log](../runbooks/hub.md#choose-a-recovery-log) without PostgreSQL. A successful build, running server or visible dashboard cannot establish authority over a repository. |
| [Hosted Hub design](../../design/hosted-hub.md) | The target for [managed mode](../../GLOSSARY.md#managed-mode). Check the installation's private [activation evidence](../runbooks/hub.md#switch-to-managed-automation) and current source bindings before relying on it. |
| [Expansion design](../../design/post-hub.md) | Proposals for separately qualified scopes after activation. First use of one repository says nothing about another repository or host. |

“Hosted” describes where scheduling lives. The service can share a machine
with an [attached dispatcher](../../GLOSSARY.md#attached-dispatcher). A
[Hub instance](../../GLOSSARY.md#hub-instance) keeps its identity across a
verified move. Installing a second copy gives it no right to take over.

## Released plugin

```text
Forge and tracker ──events and reads──▶ Optional Hub ──filtered feed──▶ Viewer
       ▲                                 ▲       │
       │                                 │       │ facts and leases
       │                         reports │       ▼
       └────────direct operations────── Dispatcher on each host
```

The Hub updates cards from host reports. A new pull request may be
missing while hosts are offline. Check the source before concluding the
queue is empty. A [repository owner lease](../../GLOSSARY.md#owner-lease)
covers duties such as board updates, separate from a claim on one task.
[Outage rules](../runbooks/hub.md#diagnose-the-released-service) differ for
these duties.

## Hosted design

![Relay requests work through the Hub. The dispatcher launches an isolated worker. The publisher sends an admitted change to GitHub and the Hub verifies the result.](hub.svg)

**[Explore the animated flows](hub-flows.html)** — Download the HTML
file and open it locally. Choose registration, issue pickup, a drive
repair, dashboard merge approval or recovery after a lost reply. Use
Play or step through the messages at your own pace.

The walkthrough follows the [integration build at `fd1326ee5`](https://github.com/jig-harness/jig/blob/fd1326ee53d296c2a8b82bdf2a7139b59f953686/packages/hub/README.md#send-dashboard-merges-from-this-host).
Dashboard merges are disabled by default. When enabled, an authorized
person requests a merge and the [host publisher](https://github.com/jig-harness/jig/blob/fd1326ee53d296c2a8b82bdf2a7139b59f953686/packages/dispatcher/src/publisher/merge-send.ts)
checks and sends it. Approval to push a repair does not authorize a merge.

The Hub keeps workflow history and decides eligibility. Hosts initiate
connections and can refuse offers for local policy, capacity or account
limits. The dispatcher controls execution under a separate operating
system account and supervisor even on the Hub machine. Workers receive
isolated tasks. Only the trusted publisher holds the automation credentials
for writes. A private [integration runtime](../../GLOSSARY.md#integration-runtime)
can poll approved sources and submit observations without execution or
publication rights.

[Relay](../../GLOSSARY.md#relay) is the proposed dashboard. It shares authorization and workflow
records with [command-line and private clients](../../design/hub-interfaces.md).
With all hosts offline, authorized people can still browse inventory and
record requests. Execution waits. A person can run the local harness
independently outside managed scope. Automation targeting managed work
must use the same admission path from every client.

## Follow a pull request

In the hosted design, suppose a developer opens a pull request against
`example/widget` while the execution machine is asleep.

1. The Hub reconciles the event with the source. Work shows the pull
   request and linked issue. Merge checks the exact head and base.
   A ready label can prompt a refresh. It cannot certify the change.
2. Check Inbox for a decision and Fleet Health for a silent machine.
   If a source is stale, refresh the evidence. Starting another worker
   cannot establish whether a check passed.
3. When a host returns it can claim an eligible task under a time-limited
   lease. The Hub admits the launch separately. The worker proposes a
   change. The publisher checks the target again before requesting
   permission to send it. A new push invalidates evidence for the old head.
4. The Hub records the result and reevaluates the next task. A drive is
   this history of bounded tasks. If a reply disappears, follow
   [recovery](../runbooks/hub.md#recover-managed-work) before retrying.

### Admission for each launch or write

```text
Host                       Hub                         Runtime or source
  │── reserve intent ──────▶│
  │── consume once ────────▶│ recheck grants, stops, lease and revision
  │                         │ record possible start or send durably
  │◀── signed receipt ──────│
  │ mark used locally       │
  │── hand off once ────────┼─────────────────────────▶│
  │── report result ───────▶│◀── reconcile evidence ───│
```

A reservation holds conflicting work. At [effect admission](../../GLOSSARY.md#effect-admission),
the Hub records that it has consumed permission for one action. Only the
original invocation may use the signed receipt, before its deadline and
after local checks. A stop that wins
before consumption blocks the action. A later stop blocks further
admissions but cannot recall a handoff. A status lookup never grants
another send. See [publication rules](../../design/hosted-hub.md#who-may-publish).

## Who can act

The first managed installation needs explicit source, viewer and host
grants. The following **post-activation proposals** extend those checks.

| Question | Decision |
| --- | --- |
| Can I see a colleague's issue? | [Verify identity](../../design/post-hub-policy.md#sign-in-and-select-work) by provider and stable ID. Intersect source access, organization, repository, team and viewer grants. Tracker details need tracker access too. Filter before counts, search and paging. Withdraw rows on revocation, including during a subscription. |
| Who runs it? | [Route by verified assignment](../../design/post-hub-policy.md#assign-work-once). Issue pickup and pull request assignment can differ. Multiple assignees need one eligible claimant. Unknown assignment waits. Reassignment stops new actions and preserves unsettled obligations. |
| Who pays? | [Check the account and payer](../../design/post-hub-providers.md) separately from the publisher. Require current consent, entitlement, approved destination and budget. A busy personal account gives no permission to charge a colleague. |
| Who changes settings? | The organization Owner controls recovery and delegation. Admins need scoped, expiring capabilities. Managers receive filtered reads. [Locked values and limits](../../design/post-hub-policy.md#resolve-a-setting) constrain preferences. Submit a versioned change, audit refusals and wait for each host to acknowledge its revision. |
| Can a report trigger work? | [Notebook messages](../../design/post-hub-experience.md) preserve context. A note or question cannot start a worker or approve a decision. Recheck access on replay and external delivery. |
| Can an agent enable a merge rule? | [Optional delegation](../../design/post-hub-merge.md) starts disabled. Separate drafting, replay and enabling. Require independent human approval of the exact scope and revision, current default-branch policy and fresh final admission. A rule match alone cannot merge. |

### Extensions and hosting

The [extension proposal](../../design/post-hub.md#independently-distributed-extensions)
keeps optional modules in separate processes. Check a signed manifest,
contract version, destinations and requested capabilities before enabling
one. The Hub brokers writes and budgets. Modules receive only authorized
data. If a required sign-in restriction becomes unavailable, keep access
closed. Drain requests and test restoration before upgrading.

Self-hosting leaves custody with the operator. Dedicated hosting would
isolate keys, storage, queues and support access per instance. A shared
multi-tenant service would need a separate design and isolation tests.
[Technology studies](../../design/post-hub.md#studies-before-adoption)
do not establish deployment support.

## Implementation map

For the released path, start with the [command parser](../../plugin/hub/command.ts),
[SQLite adapter](../../plugin/hub/process/sqlite.ts), [card selection](../../plugin/hub/core/feed-world-load.ts)
and [dispatcher integration](../../plugin/dispatch/lib/hub-tick.ts).

At [the design merge](https://github.com/jig-harness/jig/pull/3855),
the [workspace packages](../../packages/README.md) exercise build boundaries.
Compare the integration snapshot at `2d3c34865` for the
[server](https://github.com/jig-harness/jig/blob/2d3c3486542765ea52d5728295c5e1d8982b4452/packages/hub/src/server.ts),
[SQLite workflow store](https://github.com/jig-harness/jig/blob/2d3c3486542765ea52d5728295c5e1d8982b4452/packages/hub/src/storage/connection.ts),
[default SQLite recovery log](https://github.com/jig-harness/jig/blob/2d3c3486542765ea52d5728295c5e1d8982b4452/packages/hub/src/recovery-log/sqlite.ts),
[optional PostgreSQL recovery log](https://github.com/jig-harness/jig/blob/2d3c3486542765ea52d5728295c5e1d8982b4452/packages/hub/src/recovery-log/postgres.ts)
and [host publisher](https://github.com/jig-harness/jig/blob/2d3c3486542765ea52d5728295c5e1d8982b4452/packages/dispatcher/src/publisher/publish.ts).
The Hub records decisions in the log before committing them to the
workflow database. Restoring that database replays missing decisions
from the surviving log. Either log works with the same SQLite database.
Production PostgreSQL workflow storage needs its own [transfer proof](../runbooks/hub.md#expand-after-activation).

When changing a managed operation, trace its audience and message in the
[protocol catalog](../../design/hub-protocol/catalog.md), find the atomic
decision and retry rules in [storage operations](../../design/hub-storage/operations.md),
then exercise the [verification matrix](../../design/hub-protocol/verification-matrix.md).
Include a stale grant, a changed head and a lost reply. Check both the
visible result and the absence of a second write.
