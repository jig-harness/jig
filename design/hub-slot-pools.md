# Sharing one account's slots across hosts

**What problem this solves.** Two machines share an account that can run
14 agents. An 8/6 split leaves six places empty when only the first machine
has work. Saving two places for workers on each machine also withholds four
from dispatch. An operator should be able to set the limit once, let either
machine use spare capacity and see why a launch waits.

This is a post-cutover extension proposal extending
[plan item 49](plan.md#49-the-hub-a-shared-control-plane-for-many-dispatchers)
after [the hub's second wave](control-plane.md#second-wave-claims-owner-leases-and-silent-host-notice).
It needs the [draft amendment below](#draft-amendment-to-adr-0016).
No setting here is enabled today.

> **Alignment with [ADR-0016](../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md) v1.11 and Stage 2 protocol ([hub-protocol/](hub-protocol/README.md)).**
> Under managed mode after the hosted-hub cutover, `ADR-0016` v1.11 supersedes
> offline starts (`F[h]`/`G[h]`) for managed work—including workers—so loss of
> hub contact pauses new managed admissions regardless of pool policy. All new
> `slot-pools-v1` wire fields use [lower camel case](../GLOSSARY.md#lower-camel-case)
> and integer epoch milliseconds (`*AtMs`), authenticate over `RFC 9421` +
> [recovery epoch](../GLOSSARY.md#recovery-epoch), and remain a post-cutover
> extension (`OP-EXT-05`–`OP-EXT-07`).

**Recommended first release.** Lease spare places online across participating
hosts while protecting hard pool ceilings. With a ceiling of 14 and host limits
of 10 and 8, the busy host can use ten places while its peer keeps four. Under
`ADR-0016` v1.11 managed-mode rules, loss of hub contact pauses new managed
admissions (zero offline managed starts or refills) while keeping already
started sessions and pre-existing uncertain occupancy accounted for until their
end is established.

## Decisions before implementation

| Choice | Recommendation | Alternative and cost |
| --- | --- | --- |
| What can start while cut off? | Zero offline managed starts or refills (`ADR-0016` v1.11). Keep counting already started sessions and pre-existing uncertain occupancy until settled. | Pre-v1.11 local offline headroom (`F[h]`/`G[h]`) is retired for managed work; use static local splits only on unmanaged repositories. |
| When can a silent host's place be reused? | Expire the permission automatically. Keep counting any session that could still run until its end is established. | Free every place after six minutes only with an independent, enforceable bound on session lifetime or a provider that fences further use. Otherwise a lost host can cause overbooking. |
| Who can start pooled workers? | Only a trusted host launcher that can isolate its state from agents. Keep ordinary accounts available elsewhere. | Giving sessions a worker-only credential would let them hold places or claim exits outside local admission. Waiting for the next host tick adds up to a tick of startup delay. |

## How it works

### What counts

A [slot pool](../GLOSSARY.md#slot-pool) represents the part of one account's
concurrency limit assigned exclusively to participating hosts. One
[slot lease](../GLOSSARY.md#slot-lease) covers one potentially running
dispatch session or one concurrent worker brief. A batch running four briefs
at once takes four places. A waiting brief takes none. An agent running
a worker on the same account takes two places together with that worker.

Count pending, live and uncertain starts. The host chooses the account,
checks local policy, launches and establishes exit. The hub can refuse a
place. It cannot certify an exit, steer a session, grant repository access
or override a local refusal. The guarantee assumes one authoritative hub,
trusted cooperating launchers and one durable admission record per host.
It covers simultaneous sessions. A faulty or dishonest allocator can
overbook the pool, even with signed answers. A provider can separately
limit requests, tokens, spend or agents inside a session.

Use a separate pool for each independent ceiling. Deduct the **maximum**
outside use before choosing capacity, including manual sessions, hosts
without enrollment, old clients and independent tools. For example, reserve
two of 16 for those callers and configure 14. An
[outside consumer](../GLOSSARY.md#outside-consumer) with unbounded use
defeats an account-wide guarantee. Jig cannot discover that two names on
different machines bill the same subscription without sharing identity. The
operator verifies the mapping and prevents bypass.

**Admission test for a profile.** From an admitted session try to open
another client, copy the login for later use and leave a child running
after exit. Require evidence that the trusted harness confines account
access to the counted execution, or an independently enforced upper
bound on every bypass charged to outside headroom. Exclude a profile
with reusable session-accessible secrets and no such bound. This can
exclude subscription clients. Pooling alone cannot make them safe.

### Settings and activation

The [hub settings](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/hub/process/settings.ts) gain an optional
top-level mapping. Keys under `hosts` are enrolled host IDs, shown as A and B
in the examples that follow.

```yaml
slot_pools:
  blue:
    capacity: 14
    reserve_for_workers: 2
    hosts:
      "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa": {max_share: 10}
      "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb": {max_share: 8}
```

- A pool name matches `^[a-z][a-z0-9_-]{0,62}$`. It is opaque, chosen
  independently of any login, key, account name or digest. No provider
  metadata goes to the hub. Reject duplicate or unknown keys and nulls.
- Require integer `capacity` from 1 to 500, integer `reserve_for_workers`
  from 0 to capacity (default 0), and a nonempty `hosts` mapping keyed by
  the [host protocol's ID](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/hub/core/host-wire.ts). Each value
  is a mapping with optional integer `max_share` from 1 to capacity
  (default capacity). For the first release bound renewal work to four
  pool partitions and 500 combined places per host. Validate encoded
  sizes too. Confirm both bounds under load before release.
- Listing a host requires administrator approval of its current enrollment
  and dispatcher incarnation. Bind that approval in the pool. Reusing an
  ID, joining a repository, self-enrolling or becoming its owner grants no
  pool rights. Credential rotation preserves the enrollment. Verify normal
  repository scope separately on each new start. Bind each reservation
  to its repository and approved scope revision. Recheck both at
  `slot-start`, including for restored reservations. Reject a mismatch.
  Narrow scope through the same disable and drain as a policy change
  when it affects offline rights.

A host adds `shared_pool` to an existing subscription or provider in
`dispatch.yaml`. Here is the relevant part of A's entry.

```yaml
accounts:
  - name: local-blue
    vendor: claude
    config_dir: /home/me/.claude-blue
    identity: me@example.com
    shared_pool: blue
    max_per_account: 6
    stage_caps: {rearm: 4}
```

Require an explicit non-negative safe integer `max_per_account` for bound
accounts. Require one binding per pool per host across all roles and state
roots. Reject local `reserve_for_workers` on a bound account, including an
overlay. The existing usage-window
[`reserve`](../GLOSSARY.md#shared-account-reserve) and
[`outside_consumers`](../GLOSSARY.md#outside-consumer) retain their
separate meanings. An absent `shared_pool` keeps today's behavior.
Extend [the common fields](../packages/harness/src/shared/machine-file/account-fields.ts) and
both account key lists. No repository may supply these fields.

- **Connected.** A positive base maximum sets the fallback cap. The
  approved share replaces it for online capacity calculations, including
  account weighting, full-account waits and worker candidate selection.
  Zero always closes admission. A host that needs a lower hard ceiling
  sets it in the local file.
- **Local control.** In `dispatch.local.yaml`,
  `accounts: {local-blue: {max_per_account: 3}}` caps both modes at 3,
  even with free hub capacity. A positive override can only narrow the
  online share and base fallback. Removing it restores the base rules.
  No local rebinding. Retain the [overlay](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/dispatch/lib/machine-local.ts)
  rules for replacing stage maps and clamping inherited caps. For pooled
  accounts a local settings problem closes starts even if a saved overlay
  exists. Read again before committing each start. A zero base or local
  maximum stops **all** new starts, including workers, takeovers and
  pending replays. Keep accounting, renewing and settling running work.
- **Stages.** Keep [stage caps](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/dispatch/lib/account-stage-caps.ts)
  absolute per host, validated against the base fallback as today. A
  missing stage cap allows bursting. Zero bars even a shared-slot replay
  of that stage. Use `pickup`, `rearm`, `followup`, `steward` and normalize
  `drive` to `rearm`. Setting rearm to 4 on A and 3 on B bounds it to 7
  fleet-wide. Without caps a stage can consume the whole dispatch allowance.
  Show that exposure at setup. Add fleet stage policy only if local bounds
  demonstrably strand work.

### Limits and the outage proof

Write `C` for capacity, `R` for the worker reservation, and `S[h]` for a host's
online share. Check the following independently. Workers may fill any free
place. Dispatch cannot use more than `C - R` even if workers are idle.

| Limit | A | B | Rule |
| --- | ---: | ---: | --- |
| Online total on host | 10 | 8 | `S[h]`, subject to pool and local checks |
| Managed offline starts | 0 | 0 | Zero new managed admissions during hub outage or quarantine |

During a hub outage or restore quarantine, managed hosts start **zero** new
pooled dispatches or workers. Existing in-flight work finishes or cancels at
its lease deadline while previously admitted and uncertain occupancy remains
charged until settled. No offline start rights are signed or delegated in
managed mode; local unmanaged work continues only outside managed scope after
passing `OP-ID-11` (`mode.verify`).

For online grants, let `T[h]` and `D[h]` count the host's distinct charged
slots and its dispatch subset, **including all previously admitted and
uncertain occupancy** until explicitly settled via `slot-end` / `slot-sync`.
Grant only if the **post-grant** counts pass

```text
T[h] <= S[h]
sum over h of T[h] <= C
sum over h of D[h] <= C - R
```

Because managed hosts cannot start new pooled work offline, every active or
uncertain slot is already accounted for in `T[h]` and `D[h]` before the hub
admits another slot. When a host reconnects after an outage or restart, it
reconciles its full inventory (`slot-sync`) before requesting new online grants
so uncertain occupancy stays charged until verified exited or settled.

**Fairness.** Serve eligible requests in transaction order. Shares `S[h]` cap
how much of `C` any single host can consume under sustained peer load while
letting online hosts burst cleanly up to their share without stranding capacity
in unused offline reservations. Warn when shares sum below `C`. Defer minimum
shares, queues, priority and aging until measured waits justify sacrificing
burst capacity.

**Outage safety example.** A holds eight dispatches and two workers (`T[A] =
10`), B holds four dispatches (`T[B] = 4`, total `14/14`). During a
three-minute hub outage, neither A nor B starts any new managed slot, so total
occupancy never exceeds `14/14`. Even if a host restarts during the outage,
`T[A]` and `D[A]` keep A's previously admitted and uncertain occupancy charged
until A reconnects and settles or releases them. The starting fleet holds 12
dispatch slots, the `C - R` ceiling, and 2 worker slots. Once A reports two
completed workers (`T[A] = 8`), B can acquire two worker slots up to `T[B] = 6`
but no dispatch slot. Once A reports two completed dispatches instead, B can
acquire two dispatch slots, without ever exceeding `C` or, for dispatches,
`C - R`.

### One transaction per pool

Extend [partition parsing](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/hub/core/partitions.ts) with
`pool:<name>`. One account spans repositories, hosts and workers. A single
writer per pool serializes only competing admissions. The process adapter
uses the shared SQLite database. A future adapter can give each pool its
own Durable Object. Keep all decisions behind named [storage operations](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/hub/core/storage.ts)
in the portable core.

Declare these tables in [the Drizzle SQLite schema](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/hub/storage/schema.ts).
Every key and index starts with `partition`. Times are integer milliseconds
from the hub clock. Use generated, checked-in migrations and register
each table in [the records registry](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/shared/records/registry-hub.ts).

| Table | Primary key after partition | Fields and constraints |
| --- | --- | --- |
| `slot_pools` | none | Unique random generation, policy digest, capacity, worker reserve, state (`recovering`, `open`, `draining`) |
| `slot_members` | host | Enrollment revision, incarnation, share, approved base, enabled flag, inventory confirmed flag, last command number, request digest and last result |
| `slot_leases` | host, incarnation, lease ID | Generation, repository, scope revision, kind, canonical stage or null, grant time, lease expiry, start authorized flag, end time or null, expiry observed time or null |

Index unended rows by host and kind and by expiry within the pool.
Index ended rows by end time. Trim at most 500 indexed rows per
resumable job step under the existing job lease.
Constrain kind, stage pairing, positive shares and valid time ranges.
A random lease ID identifies a single holding lifetime. A new lifetime
gets a new ID. Keep ended and expired unused rows for one day for diagnosis,
then trim them. Preserve command numbers across trimming. Never age out
uncertain starts. Keep disabled memberships until safely retired.

Read authentication and the common [quarantine](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/hub/core/claims.ts)
before granting. No cross-partition join, remote call inside a transaction
or read-count-then-write across an await. Use a conditional insert with
indexed counts in its predicate, or a prepared atomic batch whose changes
all depend on the same successful guard. Include policy generation, member
revision, incarnation and command number in the guard. Update the command
result atomically. Read denials from that transaction. Close membership
in the pool before completing revocation in the directory. Enabling does
the reverse. Partial changes withhold permission. Credential revocation
immediately blocks authenticated calls and prevents all new managed starts
while keeping previously admitted uncertain occupancy charged until settled.

### Host protocol

Use the private [host protocol](control-plane.md#the-host-protocol),
`slot-pools-v1` negotiated in `hello` and the existing signed response
bound to the request nonce and pinned key. Only the host credential may
use pool fields or routes. Reject watch credentials, viewer cookies and
unapproved hosts before reading counts. Derive host from authentication.
All routes below are HTTPS `POST /v1/` calls with JSON bodies.

| Call | Added request and reply |
| --- | --- |
| `hello` | `slotPools: [{pool, base}]` alongside incarnation. Return approved entries with generation, member revision, own share, state and quarantine end (zero offline start rights). No peer identities. Existing `slots` remains the host's free **target claims** declaration. |
| `slot-acquire` | One `{leaseId, repository, kind, stage}` with the command fields below. Validate repository scope, `kind: dispatch` and canonical stage or `kind: worker` and null stage. Return `{leaseId, leaseUntil, serverAt}` after reserving one place. |
| `slot-start` | One lease ID. While live, switch the reservation to a possible start before authorizing spawn. Return the ID, expiry and server time. Reject under quarantine or a closed policy. |
| `renew` | Add optional `slotLeases` grouped by pool, each group with command fields and up to 500 IDs in total across groups, alongside existing claim and owner fields. Return ordered per-ID outcomes `renewed` with expiry, `lost`, `outside-scope`, `busy` or `unavailable`. One batch per partition. A partial failure changes no other result. |
| `slot-end` | List of up to 500 IDs in one pool. End only this member's matching holds. Answer each with `ended` or `absent`. Repetition frees nothing extra. |
| `slot-sync` | Read the last command number and this host's outstanding IDs with state, or submit a complete replacement inventory of `{leaseId, repository, scopeRevision, kind, stage, phase}` where phase is `reserved` or `possible-start`. Reply with accepted command number and per-ID disposition. |

For each mutation send `{pool, generation, memberRevision, incarnation, seq}`
with the route fields. Use random 128-bit IDs as lowercase hex, positive
safe integer sequence numbers and strict, bounded decoders. Never send
brief text, run paths or account identifiers. The host privately maps
IDs to launch records or run and brief IDs. Never treat an ID as a bearer
credential.

On activation use `hello` to validate all declared bases against the
approved membership. Enable only after every member has confirmed a
drained inventory. A fresh generation starts at sequence one after
the host verifies its binding. On restore the administrator revalidates
each enrollment against the preserved policy before accepting a new
sequence. Only a full inventory can establish the first command of a
recovered generation. Never reset a sequence within a generation.

Serialize commands per host and pool through a durable pending command.
Accept the next sequence only. A matching repeat returns the recorded
result without extending permission. Reject changed repeats and older
commands. A cached result cannot authorize a second spawn. On an uncertain
write stop sending this turn. Read back on the next healthy turn. If it
never arrived, an inventory at the same next number can supersede it.
If the late request wins, read back and resubmit the inventory at the next
number. Never substitute a second acquire for an uncertain one. The
read-only form of `slot-sync` has no sequence. Fail closed on a reset
counter or lost host state.

Use [the host client](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/hub/host/client.ts) exclusively under
[ADR-0021](../docs/adr/ADR-0021-outbound-calls-are-governed.md). Coalesce
identical reads per turn, batch renewals and releases, never cache a
permission for another use. Apply the shared budget, one MiB body limit
each way, two seconds per ordinary call and ten seconds total per tick
including claims. For workers share one ten-second allowance per
minute across launchers, refreshed even during a long batch. Prioritize
renewal and queued ends over new acquisitions. A host caches a capacity
or share denial across callers for the rest of the minute, a reserve
denial for dispatch alone. Do not retry a refused pool in the same
turn. Consider other eligible accounts immediately. Defer
new work when there is no time for the next step. Track requests, bytes,
elapsed time and caller per operation on the cost ledger. No inline
write retry. Stop after the first transport failure, honor signed
`retryMs` and spread reconnects over 0–60 seconds. Keep the change
poll's deadline separate.

### From reservation to exit

Reuse [the claim constants](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/hub/core/claim-operations.ts),
clock, quarantine row, batched renewal path and silent-host notice.
Derive state on every read and grant. No cleanup timer decides capacity.

| State | What the hub counts and what the host may do |
| --- | --- |
| Reserved | Charge immediately on grant. Valid for five minutes. May prepare a workspace. No spawn yet. |
| Start authorized | Charge continuously. Only a verified start answer permits the host to consume its local one-use start record. |
| Draining | At expiry, stop new starts under the lease. Count for another 60 seconds. Renewal of the same unended hold before lapse can restore it. |
| Lapsed | At expiry plus 60 seconds, an unused reservation is free. A possible start becomes uncertain occupancy, still charged. No late renewal can resurrect a lapsed lease. |
| Ended | An explicit end after definite non-start or last exit frees it immediately. Ignore stale renewals and duplicate ends. |

The distinction at `slot-start` costs a second write. It bounds a stranded
workspace reservation to six minutes after its last grant or renewal,
while avoiding the assumption that a missed heartbeat proves process
death. A lost start answer can strand capacity longer. Renew on each tick
and change probe, about once a minute. Only renew a reservation with a
live opener within its local deadline. Worker-only hosts use the trusted
parent's heartbeat while work runs. Coalesce with a recent tick. Mark
silent after [three tick intervals](control-plane.md#a-stopped-host-noticed)
independently of lease expiry. Report unresolved occupancy to the operator.

### One local decision for both callers

Today [dispatch](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/dispatch/lib/accounts.ts) counts
[holds and live drivers](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/dispatch/lib/slot-holds.ts).
[Worker policy](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/worker/policy.ts) reads dispatcher state and
[worker leases](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/worker/leases.ts) serialize worker acquisition.
The dispatch snapshot precedes the worker lock. Even counting workers
in both directions leaves a race for the last slot. Local worker
headroom is proposed in [#3266](https://github.com/jig-harness/jig/pull/3266).
Stage caps are already present.

Add a host-owned admission journal beside dispatcher state, accessible
through one local interface. Record pool binding, active generation,
pending command, dirty inventory, launch or brief to lease mapping, holder
identities, phase and queued ends. Protect the check and durable insert
with one cross-process lock. Use a single lock order (dispatch act lock
when needed, admission lock, worker lease lock). Never acquire the act
lock from the worker or hold a local lock across a network or runtime
call. Serialize outgoing changes with the pending command, rechecking
the journal revision on return. A contender waits or defers. Account for
host and role limits across pooled and ordinary workers under the worker
lock. Keep dispatch's view of worker files read-only and worker reads of
dispatcher state read-only.

1. Reconcile journal entries with pending, live and unknown launches,
   driver identities and worker files, counting each holding once.
   Unreadable state closes admission. A driver already covered by a
   reservation inherits its mapping. An unexpected unmanaged driver
   closes starts and triggers inventory repair. Require all paths that
   launch on the account, including a pickup arming a driver, to use
   this interface or use separately budgeted capacity.
2. Apply local eligibility, provider allow list, identity, weight, stage
   and tier rules, load, walls, usage checks and worker policy. Record
   the local intent before releasing the lock. Reserve spend before
   spawn and unwind definite failures. Include provisional intents in
   subsequent checks. Failure between local writes leaves a counted
   intent until reconciled.
3. Acquire before the workspace opens. Integrate with
   [holdRecord, openWithinBudget and launchHeld](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/dispatch/lib/actions/launch.ts)
   so no pending record can replay without its slot check. Obtain
   applicable hub target claim, then the existing forge or tracker fence
   at its usual point. A refusal unwinds in reverse order. A lost slot
   does not release a forge claim. A slot never substitutes for an owner
   lease, claim or fence.
4. After open, recheck local state and time, send `slot-start`, then under
   lock check settings, binding, revision and lease freshness again.
   Record the original request's monotonic start time with its pending
   command. On any retry, calculate freshness from that original start,
   not from the retry's round-trip time: a replayed answer cannot extend
   its signed `leaseUntil`. Require a drain margin left. On suspend,
   uncertain time, or a missing original start time, obtain a new,
   independently validated authorization. Persist possible spawn and
   consume the local start once before calling the runtime. Never infer
   non-start from a timeout, lost lock or missing receipt.
5. On a definite refusal, failed open, abandoned preparation or proven
   final exit, durably close local start authority and enqueue the end.
   Send it promptly if a host caller is present, otherwise on its next
   turn. Retry from the journal after read-back. On uncertain spawn keep
   counting until the host proves the outcome. Settle provider spend
   independently, retaining unknown cost under the [provider rules](outbound-calls.md#model-providers).

**Takeovers and replays.** Under the same lock attach a same-account
successor to the original lease when `sharesAnySlot` holds. Keep the
original stage while both records hold, then transfer local stage
accounting to the successor. Only the final holder can release. Recheck
zero caps even for this path. A replay resumes the same intent and
runtime token. Require proof the old execution cannot run concurrently
before reusing a place, otherwise wait or take a separate slot. A released
slot, different host or different account requires fresh admission.
An unrecorded driver without a known lease must be reconciled first.

### Worker trust boundary

A session may itself invoke `jig worker`. A private file owned by the
same user as the session is insufficient isolation. The current
[credential file](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/hub/host/credentials.ts) contains both host
and watch secrets. Neither a filtered environment nor a role name proves
a caller is trusted.

Use a short-lived host launcher behind a local port. A trusted operator
can run it directly. For session callers an operating-system policy must
allow only a fixed, host-installed entry point under a separate identity.
It accepts a bounded worker request, authenticates the local caller,
resolves the registered checkout and role from trusted settings and
applies the usual repository, mode, tool, profile and spend restrictions.
It owns the [brief pool](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/worker/pool.ts), slot calls, liveness
and cancellation. It hands execution to the isolated session identity.
No arbitrary command, module, environment, state root, credential path,
hub address, claimed exit or lease ID from the caller is trusted.
Open inputs safely under the caller's authority. Never run checkout
code, hooks or harnesses with the launcher's privileges.

Only the launcher, tick and probe access host credentials and the
journal. Keep agent processes out of their files, process inspection,
inherited descriptors and environment. Pass a watch credential separately
only where already permitted. A worker child gets no hub grant. A
trusted launcher records child identity and descendants before releasing
the child to execute. A dead parent alone cannot free the place. Reap
only after proving the whole execution ended. Keep unknown holders
charged through signal cleanup and the worker reaper.

Authorize a session using a distinct sandbox identity assigned by the
trusted parent at launch. Bind it in protected state to exactly its
checkout, repository, allowed roles, modes and output directory. Verify
the invoking principal through the operating system on every request.
Never infer it from a working directory, environment or submitted session
ID. Deny an indistinguishable caller, including shared-user sessions
without isolation. Expire the binding on exit. A person acting directly
uses the host operator's own permissions.

No resident broker, inbound listener or new session token. If isolation,
the trusted launcher or authoritative local state is unavailable,
refuse pooled launches even offline. Do not silently downgrade an agent
invocation to ordinary worker admission. Prove the isolation on the first
supported host platform before enabling it.

### Outages, recovery and policy changes

- **Before going offline.** The trusted launcher keeps a protected
  activation record outside host backups. Tie it to the current boot,
  journal revision and approved generation. Update it on each journal
  commit and invalidate it before acknowledging a drain. A crash
  between writes, rollback, cold boot, restored image or missing record
  requires online inventory agreement before requesting new online grants.
  Exclude systems where a snapshot can clone or roll back both records
  together.
- **Outage and quarantine starts prohibited for managed work.** Under
  [ADR-0016 v1.11](../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md)
  and the Stage 2 protocol ([hub-protocol/README.md](hub-protocol/README.md)),
  loss of contact or hub restore quarantine permits **zero** new managed
  starts or refills—even when a pool has previously been activated. Keep every
  pre-existing admitted and uncertain slot counted and bar any new managed start
  until contact resumes, quarantine closes and uncertain effects reconcile.
  Expired credentials, invalid signatures, scope errors, missing capability,
  policy mismatch and explicit denials close the affected path. Preserve
  signature failure as a typed detail even where the client classifies the hub
  as unreachable.
- **Reconnect.** Before requesting new online grants, read back pending
  operations and submit the full inventory (`slot-sync`) under a stable journal
  revision. Include pending, uncertain and live IDs. Prove an omitted possible
  start ended before removing it. Never interpret a partial list, read failure
  or fresh empty state directory as zero. Replace that member's charges
  atomically, matching IDs once and preserving possible starts until settled.
  Do not promote an unconfirmed reservation by sync. End unused reservations
  missing on the hub and require fresh admission. A reconciled possible start
  retains its ID for accounting and renewal only. Refresh live permissions only
  outside quarantine. Clear dirty state only on matching acknowledgement. If
  facts exceed a bound, retain them, block growth and raise a need until
  reconciled. Renewal alone cannot clear dirty state.
- **Restart and restore.** Reuse [startup quarantine](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/hub/README.md#claims-and-leases)
  exactly. An intact database keeps its recorded window. A fresh or
  restored database waits six minutes. Accept inventory and ends during
  the wait. Grant nothing. Fence the old instance before restore. Use
  a fresh generation and the latest approved policy and membership
  kept outside rollback, following the [owner disable precedent](control-plane.md#owner-duties).
  Until each member confirms inventory, charge its full share as possible
  dispatch and total. Those conservative counts may exceed capacity.
  Do not admit above bounds when the timer ends. Missing policy history
  closes the pool until every prior participant is accounted for.
- **Change or leave.** Drain before changing policy, rebinding, switching
  hubs or returning to ordinary static use. Block online grants, have
  each member durably disable new starts, finish pending
  calls, drain sessions and acknowledge zero. Only then install the new
  generation and reactivate. The trusted launcher owns the binding
  independently of the editable account file. Do not let a removed
  setting, restored backup or older binary bypass a binding. Require
  compatible launchers and prevent downgrade while enrolled.
  For an unreachable or revoked
  host retain its possible use until an administrator verifies its
  executions ended and disables further access to the account. Audit
  retirement. Merely revoking its hub key cannot do either. Before
  activation the account administrator rehearses loss of a host.
  Accept a provider-confirmed end of active sessions plus revocation
  of the lost profile, or verified machine decommissioning with no
  surviving remote sessions. If neither can be shown, keep its share
  charged indefinitely. Stay static if that loss is unacceptable.

### Walls, costs and a possible gateway

Keep [walls](../GLOSSARY.md), account parks, daily reservations and
settlement local. A 429 on A waits for its reset on A. B may encounter
the same limit. A 402 parks the affected account. A slot never clears
either. Partition any shared monetary allowance separately. Later,
consider a bounded advisory reset only for a verified account-wide
signal, with expiry, provenance and protection against one member
blocking everyone.

A compatible provider harness could use a host-configured gateway such
as [LiteLLM](../GLOSSARY.md#litellm). Its [virtual keys](https://docs.litellm.ai/docs/proxy/virtual_keys)
can constrain parallel requests and spend. A session can make many
requests or sit idle between them. Request counts cannot establish
session exit, and a subscription client may never use the gateway.
Keep gateway credentials and routing on the provider path. Before any
integration, test downstream provider allow lists, metering, retries and
wall classification under [ADR-0021](../docs/adr/ADR-0021-outbound-calls-are-governed.md).
No gateway dependency or hub access to prompts in this proposal.

### What operators see

- On `main`'s release, `jig dispatch line` extends [the worker counts](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/dispatch/lib/line-worker-slots.ts).
  Show mode, effective online share and its source, held by kind and stage,
  uncertain count, last sync age, paused-since timestamp and exact wait code.
  For example, `blue  leased  8 dispatch + 2 worker / 10` becomes
  `paused  10 held / 0 new  draining  hub unreachable` during an outage.
- `jig worker check --role review --json` stays read-only. Report
  `mode`, `share`, `held`, `uncertain`, `as_of` and `reason_code` beside
  existing candidate fields.
  Label availability an estimate based on a sanitized local snapshot.
  Keep the existing `capacity-exhausted` refusal and add `pool_code`
  for its specific cause. A stale snapshot cannot promise a grant.
  The launcher checks again for each brief and records mode,
  outcome and local correlation ID in its manifest.
- Tick receipts and dashboard Health show leased, paused, reconciling
  or closed, last successful renewal, oldest uncertainty and the action
  needed. Fleet-authorized viewers see total charged versus capacity,
  dispatch versus `C - R`, workers, uncertain occupancy and reporting
  coverage separately. Label stale counts with age. Owned-host
  views get only their own limits and outcomes. Scrub peers and fleet
  counts from all [feed paths](hub-enterprise-auth.md), logs and receipts
  served to narrower viewers. Public repository views get no pool data.

### Failures and measurements

Use [Outcome](../docs/adr/ADR-0012-failures-as-values.md) with closed
codes. A signed admission decision is an answer. Return a successful
protocol envelope with a discriminated denial for normal waits so they
never trigger transport backoff. Preserve the existing transport class
and signed protocol code for failed calls.

| Code | Response |
| --- | --- |
| `pool-capacity`, `pool-share`, `worker-reserve` | Check share, total, then dispatch. Wait or consider another eligible account. No fallback on denial. |
| `quarantine-active`, verified transport `unreachable` without an answer | Pause all new managed starts and refills (`ADR-0016` v1.11); honor the signed quarantine window and keep accounting for already started or uncertain occupancy until reconciled. |
| `slot-lost`, `slot-conflict`, `inventory-required` | Hold starts and reconcile. Never drop uncertain occupancy. |
| `outside-scope`, `unauthorized`, `pool-policy`, `isolation-required`, `slot-state-unreadable`, `signature-invalid` | Close admission and identify the repair to the operator. |
| `local-contention`, `busy`, `unavailable`, remaining [transport classes](outbound-calls.md#failure-classes-and-their-policies) | Defer according to the shared policy. No new offline authority. |

Wire [M11](../modules/M11-process-observability/README.md) through the
observability port. Register typed events `slot.granted`, `slot.denied`,
`slot.started`, `slot.renewed`, `slot.expired`, `slot.ended`,
`slot.reconciled` and `slot.outage-paused`. Record expiry
once per lease lifetime on first observation using a conditional marker,
including on trim. Count transitions separately from requests and retries.
Derive `slot_decisions_total` by kind, mode and closed outcome,
`slot_expiries_total` by possible start, `slot_renewals_total` by result
and `slot_outage_pauses_total` when contact loss pauses new managed starts. Sample charged,
uncertain and oldest uncertainty age from storage on health reads.
Summarize successful renewals once per batch with exact counts and
record failures individually. Use host-protocol latency by operation
and spans with outcome codes.
No IDs as metric labels, no secrets, request bodies, account names or
brief text in exports. Show stale sources past cadence. Raise the existing
host need within 30 minutes of unreachability and surface uncertain holds
on lapse.

## Build order

**Before building**, replay representative admission and duration traces
with shifting demand, workers, local constraints and outages. Compare
with the best fixed split using the same total worker headroom. Include
the cost of grants, lost replies and drains. A can gain only two places
over eight. If A alone is always busy, static 10/4 achieves the same peak.
Proceed only if the replay improves completed work at equal demand and
cost, or reduces the 95th percentile wait without reducing completions,
and the measured saving exceeds the team's launcher and recovery costs.
Record the break-even point and first supported profile before rollout.

### First release

Each step is a separate shippable change. Keep pool activation unavailable
until the safety checks pass. The first release needs one supported
isolation mechanism and the process adapter only.

1. Complete symmetric local counting and the common locked journal.
   Exercise all dispatch and worker start paths against one remaining
   place, including local overrides, crash recovery and reapers.
2. After the claims client and renewal loop, add the pool partition,
   policy, storage operations, wire contract and observability with a
   simulated host. Include restore and generation handling.
3. Add the trusted launcher and host client, dispatch and worker binding,
   outage-pause fail-closed handling and reconciliation together. Require isolation and full
   inventory on every participating host. Exercise activation in tests.
4. Ship operator setup checks, receipts, fleet views and the acceptance
   exercise. Upgrade hub first, then all callers. Drain existing static
   use, verify membership and outside headroom, activate together.
   Reverse through the same drain to roll back.

### Acceptance gates

- Run storage contracts with injected time against process SQLite and
  later Durable Object SQLite. Assert indexed plans, partition rejection
  and atomic conditional writes. Race grants, releases and renewals at
  five and six minutes. Prove no double grants and no late resurrection.
- Model arbitrary interleavings against an independent count of actual
  sessions. Check total, dispatch and host limits after **each** start.
  Include asymmetric partitions, 10/4, 8/6, managed outage pause (zero offline
  managed starts or refills), partial renewals, restart, old backup, revoked
  host, changed policy, delayed replies and a child surviving its parent. Demonstrate that
  dropping uncertain charges or skipping reconciliation breaks the test.
- Inject failure before and after each durable transition, workspace
  open, claim, spawn and settlement. Race a worker brief and a takeover
  with a zero override. Verify no duplicate charges or spend refunds,
  correct final release, and eventual recovery after confirmed exit.
- Prove a watch caller, unrelated enrollment, session child and hostile
  checkout cannot mutate slots or read credentials. Test feed scope,
  redaction, event schemas, metric wiring and emission, portability,
  records registration, outbound budget and compatibility with ordinary
  accounts and older hubs.
- Repeat the [second-wave load](control-plane.md#the-size-it-is-built-for)
  with 50 hosts contending on one pool, 30 repositories, 500 targets
  and 10,000 deliveries a day. Mix workers, ticks and probe renewals,
  then reconnect everyone. Verify about 50 batched renewals per minute
  at minute cadence, ordinary call 95th percentile below 500 ms over
  ten minutes, two-second deadline and ten-second tick budget. Compare
  completed work and idle capacity with a static split under skewed
  demand. Demonstrate 10/4, 6/8 and 12 dispatch plus two workers with
  zero over-admissions.
- At 490 ms per ordinary call, measure time to first and last spawn,
  including claims, against the replay. Require the first eligible
  start in the first tick and all ten by the second with ten ready
  candidates, sufficient local limits and immediate workspace opens.
  Record budget deferrals. Present ten candidates per host against a
  full pool for a minute. Allow at most 50 capacity denials, preserve
  renewal and alternative-account progress, and refill within one
  eligible turn after the denial cache clears.
- Repeat with four pools per host, 500 slots per host, claim and owner
  renewals, long worker-only runs and an indexed trim over a day's
  churn. Require no healthy partial failures or lapses, renewal gaps
  below two minutes and confirmed ends sent within one minute. Check
  latency during trim. Project changed rows and exported bytes per day
  against the operator's storage and telemetry budgets. One full
  500-place pool at minute cadence already renews 720,000 rows a day.

## Left out

Later versions can evaluate transferable offline rights, fleet stage
limits, waiting order, shared reset hints and gateway support using wait
and utilization traces. Automatic recovery of uncertain capacity requires
proof of execution fencing. There is no global spend ledger, new resident
host service or hub-controlled cancellation.

## Draft amendment to ADR-0016

**Amendment required.** [ADR-0016 v1.10](../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md)
enumerates repository, host and directory partitions and makes owner
duties the sole exception to independent dispatch during outages. Pooling
changes both rules and adds an explicit trust dependency for concurrency.
The following text is proposed for the next dated amendment on approval.
Keep the original decision date and update the version and last-updated
date then.

> **Optional shared account capacity.** A host may bind an account to an
> administrator-approved pool. The hub keeps one additional partition per
> pool and arbitrates admission across dispatch and workers. A host trusts
> the configured hub to allocate capacity correctly. The hub learns no
> vendor identity or credential. Only trusted host code holds the host
> credential and consumes start permissions. Watch credentials remain
> read-only. The hub gains no authority over a running session.
>
> Pooled starts for managed work require online hub admission under
> [ADR-0016 v1.11](../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md).
> During loss of contact or restore quarantine, a host admits zero new managed
> pooled starts while preserving accounting for any pre-existing live or
> uncertain execution. Slot leases use the claim lifetime, renewal cadence,
> drain margin and startup quarantine. Expiry ends permission. A possible live
> execution continues to consume capacity until the host establishes its end or
> an administrator verifies retirement. Restore and membership changes
> preserve outstanding obligations. Unbound local accounts outside managed
> authority keep their existing rules.
>
> Extend the partition, portability, host authentication, records and
> telemetry checks. Hold the capacity invariant through concurrent starts,
> loss of replies, isolation and restore in the storage and host contracts.
> Review the launcher's privilege boundary on each supported platform.
