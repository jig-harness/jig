# Operating the hosted Hub across repositories and hosts

**What problem this solves.** A developer wants to keep working when a
machine goes offline. A second machine can run the same job, but a second
publication could open a duplicate pull request or spend the user's budget
twice. Operators need to know which work can move and how to prove a safe
recovery before expanding beyond the first repository.

This proposal extends [the hub](control-plane.md) (retired plan item 49), the retired standalone dispatcher (retired plan item 33), [plan item 42](plan.md) and the
[hosted Hub](hosted-hub.md). The [existing process adapter](control-plane.md)
and the [replacement design](hub-storage/README.md) have different storage
and authority boundaries. Integration tests on the replacement branch do
not establish production activation, a qualified PostgreSQL primary or
multi-host readiness. The checks below apply to expansion after cutover.

## How it works

### Preserve first activation

Keep the publication, setup and first action in the existing order.

| Step | Evidence the installation owner keeps privately |
| --- | --- |
| [O3](https://github.com/jig-harness/jig/issues/3580) | Explicit release approval, signed package identities and enrolled tool pins |
| [O4](https://github.com/jig-harness/jig/issues/3581) | Fresh SQLite instance, verified source bindings, rebuilt inventory and host enrollment |
| [O5](https://github.com/jig-harness/jig/issues/3582) | Explicit scope approval, one co-located [dispatcher](../GLOSSARY.md) under a separate operating-system account and supervisor, first authorized action, receipt and matching dashboard result |

Begin solo development through the Hub on verified scopes immediately
after activation. Include Jig itself and consumer repositories. Expand
individual scopes as they qualify. Keep unrelated work moving when one
scope has a disputed binding. Do not import an old dispatch database.

The first implementation after Hub 1.0 ships is
[bounded registry verification](https://github.com/jig-harness/jig/issues/3770).
A verification that walks to the root can exceed the 10,000-commit limit
even when other subjects account for most changes. Extend the trusted
registry reader behind `OP-ID-11`. Have a protected registry authority
validate the history once, then attest the registry identity, covered tip,
previous checkpoint, subject states and versions. Pin the accepted
checkpoint independently of the branch. Verify continuity and every change
in a bounded first-parent suffix before advancing it. Refresh checkpoints
before exhausting that bound. If evidence expires or diverges, hold the
scope for verified reconstruction. Never trust a marker from a checkout.
Test reads and updates beyond the limit under the same deadline, including
an unrelated busy subject, rewritten prefix, forged signer and rollback.

### Reconcile the fleet

For the [installation inventory](https://github.com/jig-harness/jig/issues/3806),
start with every repository on the original host. Compare checkout
discovery on all intended hosts, prior registrations and the target
inventory in both directions. Keep missing checkouts, duplicates and
unregistered repositories visible to the operator. Resolve aliases by
stable forge instance and repository ID. Record tracker instance and
namespace separately since a project can span repositories.

Each private row records binding revision and verification time, initial
writer, allowed publisher per destination, eligible hosts, account and
payer references, admission or hold reason, trial scope, rollback owner
and receipt references. Show changes against the last approved inventory.
An operator approves an exact revision for a limited first run. A changed
binding invalidates that approval. Require the applicable
[production verification guarantees](https://github.com/jig-harness/jig/issues/3769).
A repository mounted twice still has one effective authority per scope.

For example, the same hosts can serve a GitHub Issues repository through
one publisher and a Linear project through another. An unregistered clone
waits for verification. A developer sees only currently granted resources
and selects a working set within them. Use the
[two-developer scenarios](https://github.com/jig-harness/jig/issues/3809)
to change the assignee, revoke access during work and distinguish the
developer from the payer and publisher. Host access grants no application
rights. Developers need no shell access to execution hosts.

### Run and recover an attempt

Follow [ADR-0016](../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md).
The Hub records workflow decisions. Each supervised Linux dispatcher
controls execution and may refuse work locally. Reuse the
[protocol](hub-protocol/README.md) for claims, effects and receipts.
Inventory comparison is an operator report. Keep workspace details and
credential references local. Require a demonstrated missing operation
before changing the execution protocol.

1. Recheck assignment, grants, holds, publisher, account, model and payer.
   Reserve shared capacity against the [account ceiling](hub-slot-pools.md).
   Apply local processor, memory, disk and validation limits as additional
   constraints. Report the binding limit and last observation. Never add
   together advertised slots for the same account on different hosts.
2. Hosts may clone or mount the entire served set. A trusted supervisor
   creates an isolated identity, writable workspace and temporary home per
   attempt. Expose only selected content and approved pinned dependencies.
   Exclude other repositories, shared writable Git metadata, host sockets,
   credential helpers and other attempts' caches. Restrict network access
   to authorized services. Refuse launch if isolation cannot be established.
3. Give the attempt only scoped execution credentials. Keep publication
   credentials with the authorized publisher. Before sending, verify the
   current claim, authority generation, destination, revision and grant,
   then consume the existing effect authorization. Record the remote
   identifier and result against the attempt. Revoke temporary access,
   terminate descendants and remove private files on exit or recovery.
   Quarantine a host whose cleanup cannot be confirmed.
4. On disconnect stop new effects. A missed heartbeat alone cannot prove
   that a send failed. Block the old writer externally, reconcile outstanding
   requests against remote evidence and preserve uncertain reservations.
   Accept a late receipt for reconciliation without restoring old authority.
   Allow another host to claim only after exclusion and safe settlement.
   Escalate ambiguous outcomes with the affected scope locked.

For the [failover drill](https://github.com/jig-harness/jig/issues/3807),
take each example through pickup, draft pull request, drive and receipt.
Run concurrent jobs and verify isolation during execution and after exit.
Interrupt a host before send and after remote acceptance with a lost reply.
Reconnect it and require one effective publication and one usage settlement
per completed action under the shared limit. A hold, stale grant or wrong
publisher must explain the refusal without sending. Keep redacted results
per scope for [fleet expansion](https://github.com/jig-harness/jig/issues/3805).
On failure freeze that scope, drain and reconcile. Returning authority
requires [separate reversal approval](https://github.com/jig-harness/jig/issues/3583).

### Prepare persistent service

[PostgreSQL and verified transfer](https://github.com/jig-harness/jig/issues/3584)
are the first infrastructure priority after O5. Prefer a fresh PostgreSQL
primary for the persistent pilot to avoid moving live state later. Run the
same storage contract, concurrency races and recovery replay on both
engines. A PostgreSQL recovery log alone proves none of these primary
storage properties.

| Owner | Proposed [deployment contract](https://github.com/jig-harness/jig/issues/3808) |
| --- | --- |
| Jig | Supply a runnable container or reproducible build tied to a signed release. Publish supported schema and client versions, upgrade procedure and readiness probes. |
| Jig | Document environment variables for instance identity, listener, public origin, engine, primary connection and schema, independent log connection, trust roots and secret references. Require explicit identities and destinations. Default admissions to closed. Reject missing or incompatible settings before serving and redact credentials. |
| Consumer platform | Own Helm charts, Kubernetes manifests, deployment procedures, network routes, Kubernetes Secrets, rotation, managed PostgreSQL backups and restoration. Keep staging and production on distinct schemas with separate roles, keys, origins and one active writer each. |
| Recovery operator | Verify a dedicated log database per trust boundary, expected schema, separate writer and operator roles, synchronous standby and independent backups and failure domains. Primary schema separation alone cannot supply this independence. |

In staging replace a process under load, rotate credentials and upgrade
with admissions closed. Reject overlapping writers and unsupported schema
versions. Back up before migration and verify version compatibility before
reopening. Revert binaries only when compatible with the resulting schema.
Otherwise perform a verified restore. Audit administrative actions with
actor, scope, revision, time and result. Keep recovery evidence independent
of the audit trail.

For subsequent package changes see the [rolling upgrade proposal](hub-rolling-upgrades.md).
It preserves these storage and recovery checks.

Follow [restore and transfer](hub-storage/README.md#restore-and-transfer).
Freeze a drained source and compare canonical typed row counts and digests
in primary-key order per table, including pending work, deletions, grants
and budgets. Check both ends against the independent log. Apply the same
proof in reverse after any destination writes. On restore advance the
recovery epoch before listening, invalidate cursors and challenges,
observe at least six minutes of quarantine and reconcile outstanding
effects and bindings. Prove revoked access stays revoked and pending work
settles once. Missing continuity or unavailable recovery prerequisites
keep persistent admission closed. If PostgreSQL slips, rehearse on
disposable SQLite with synthetic work and test teardown and fresh setup.
Preserve any durable state through verified transfer. Never silently reset it.

### Qualify the pilot

Exercise up to 10 developers across about 15 repositories including two
large mature histories. Use GitHub Enterprise Cloud and two Jira Cloud
projects including epics. Bind Jira three-legged OAuth (3LO) consent to
the verified user and site. Exercise expiry, revocation and renewal.
Use [explicit external identity links](hub-enterprise-auth.md) with Okta,
including different names across providers. Team membership is optional.

Receive authenticated GitHub and Jira webhooks through approved ingress
to the private network. Deduplicate deliveries by source and delivery
identity. Reconcile missed, late and conflicting events through
[governed reads](outbound-calls.md). Compare Jenkins and GitHub Actions
results by repository, exact commit and configured check identity.
Unknown or stale required evidence blocks dependent work.

Before the run agree on time and request budgets for initial inventory,
incremental freshness and recovery. Record dataset sizes, date and
measurement method. Page through [source inventory](hub-data.md) with
durable per-scope cursors. Prioritize current work over history backfill.
Interrupt pagination, drop events, throttle reads and restart. Compare
against a complete authorized scan. Require no lost changes, duplicate
actions or removals inferred from partial pages. Measure time to first
usable view, completion, request cost and 95th percentile source-to-view
delay under concurrent use. Show stale scopes and repeat after recovery.
Publish the measured limits before scaling beyond the pilot.

On a Mac laptop use a real private [Model Context Protocol](../GLOSSARY.md)
client to sign in, inspect an assignment, submit an allowed request,
reconnect and read its receipt. Verify denial after logout or revocation.
Train developers using this walkthrough and the pinned shared scaffolding.
Have administrators follow the installation, mapping, audit and recovery
guides without maintainer assistance. Record gaps and repeat failed steps.

## Build order

1. Land registry checkpoints and continuity tests first.
2. Start the production storage adapter and transfer tests as the first
   infrastructure change. Inventory reconciliation can proceed independently.
3. Qualify overlapping Linux execution after verified inventory. Exercise
   staging upgrades and recovery separately once storage is ready.
4. Qualify source adapters, developer clients and training against the
   pilot workload. Record each result against the release tested.

## Left out

Hosted execution at [level 3](../GLOSSARY.md) targets Linux. Mac clients
need no hosted worker. Native Windows laptop use remains an optional
level 1 track. Platform-specific manifests and private installation
records stay with the operator.
