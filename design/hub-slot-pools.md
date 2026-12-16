# Sharing one account's slots across hosts

**What problem this solves.** Two or more machines share one concurrency-capped
account that can run 14 agents. A static 8/6 or 7/7 split strands paid capacity
whenever one host is locally compute-bound, load-capped or idle while a peer host
has queued work. Reserving two worker places on each machine also withholds
four places from dispatch instead of two across the fleet. An operator should
set the account's limit once, let any healthy host borrow spare capacity online,
and see why a launch waits.

This design extends
[plan item 49](plan.md#49-the-hub-a-shared-control-plane-for-many-dispatchers)
after
[the hub's second wave](control-plane.md#second-wave-claims-owner-leases-and-silent-host-notice)
under
[ADR-0016 v1.11](../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md#2026-12-16--optional-soft-expiring-slot-pools-across-hosts-v111).
Pooling is strictly opt-in per account: only accounts explicitly bound via
`shared_pool` participate, while every unbound account (the default for
accounts whose billing or usage economics do not benefit from cross-host slot
coordination) keeps its existing local behavior untouched with zero slot-pool
traffic.

**Approved model.** Use a **soft, expiring-lease pool** online while
preserving normal independent host limits offline. With a capacity of 14, a
fleet-wide worker reservation of 2, and generous online shares (for example 12
or 14 per host), a busy host can use up to 12 dispatch places while a peer is
compute-bound or idle. During a hub outage or startup quarantine, each host falls
back to its own local `max_per_account` limit. A silent host's leases expire
automatically after the lease lifetime plus drain margin (six minutes), freeing
its slots without manual intervention. A network partition or lost host can
leave sessions running after expiry, while any host may admit again up to its
fallback cap. The resulting excess includes the still-running online grants as
well as fallback starts; it is not bounded by the sum of fallback caps. That is
a soft guarantee, not a bound; provider backoff and Jig's existing local
[walls](../GLOSSARY.md) limit the operational consequence but do not fence those
sessions.

## Settled decisions

| Choice | Approved decision | Alternative and trade-off |
| --- | --- | --- |
| Online vs. offline concurrency guarantee | Soft expiring-lease ceiling online, normal local `max_per_account` fallback offline. Preserves independent dispatch at 2–50 hosts and lets a healthy host borrow the full pool when peers are compute-bound or idle. | Strict zero-overbooking needs protected offline headroom sized for the configured hosts and their fallback caps. Some configurations retain offline dispatch; generous shares or many hosts can consume that headroom, block online burst capacity, and leave paid slots idle. |
| Reclaiming a silent host's slots | Automatic expiry after `LEASE_MS + DRAIN_MS` (5 minutes + 60 seconds), matching hub claims. No indefinite stranded capacity or manual retirement drills. | Retaining charges for unconfirmed sessions indefinitely strands up to 71% of a 2-host pool until an administrator verifies machine decommissioning or revokes per-host provider keys. |
| Policy and membership changes | Apply new pool limits online via a new policy generation; hosts above a lowered share or capacity drain naturally on exit. | Stop-the-world fleet drains halt all new launches for 45–60 minutes on every share or membership tweak and stall if any host is temporarily offline. |
| Release 1 local trust boundary | Use the host's trusted single-operator boundary with one cross-process lock between `jig dispatch` and `jig worker`. Works for both API-key provider accounts and subscription accounts today. | Requiring an operating-system separate-identity launcher, per-session sandboxes, and credential-injecting forwarders blocks Release 1 across platforms and excludes subscription clients. Kept as optional future hardening for hostile-session confinement. |

## Validation approach

The architecture is selected for its invariants, not an untracked economics
replay. Before implementation proceeds, a checked-in simulator and deterministic
trace inputs must compare pooled, strict, and static admission under load caps,
shifting demand, worker reservations, outages, and host loss. The acceptance
gates below define the required scenarios and the implementation PR records the
seed, parameters, and results. Until then, this design makes no quantitative
throughput, wait-time, utilization, or overbooking-duration claim.

## How it works

### What counts

A [slot pool](../GLOSSARY.md#slot-pool) represents the shared concurrency
ceiling of one account across participating hosts. One
[slot lease](../GLOSSARY.md#slot-lease) covers one live or pending dispatch
session or one concurrent worker brief. A batch running four briefs at once
takes four places; a waiting brief takes none. An agent running a worker on the
same account takes two places together with that worker.

The host chooses the account, checks local policy (including local load gauges,
walls, spend caps, and stage caps), launches the runtime, and establishes exit.
The hub arbitrates online capacity grants and tracks active leases with
expiration deadlines.
It never steers or cancels a running session, grants repository access, or
overrides a local refusal. A provider can separately limit requests, tokens,
spend, or sub-agents inside a session.

Use a separate pool for each independent account ceiling. Deduct expected
outside use (manual sessions, non-enrolled hosts, or independent tools) when
choosing `capacity`. Jig cannot infer that two local account names on different
machines bill the same vendor account; the operator verifies the mapping and
configures an opaque pool name.

### Settings and activation

The [hub settings](../plugin/hub/process/settings.ts) gain an optional
top-level `slot_pools` mapping. Keys under `hosts` are enrolled host IDs:

```yaml
slot_pools:
  blue:
    capacity: 14
    reserve_for_workers: 2
    hosts:
      "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa": { max_share: 12 }
      "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb": { max_share: 12 }
```

- A pool name matches `^[a-z][a-z0-9_-]{0,62}$`. It is opaque and independent
  of any login, key, account name, or digest. No provider metadata or
  credential reaches the hub. Reject duplicate or unknown keys and nulls.
- Require integer `capacity` from 1 to 500, integer `reserve_for_workers` from
  0 to `capacity` (default 0), and a nonempty `hosts` mapping keyed by the
  [host protocol's ID](../plugin/hub/core/host-wire.ts). Each host entry has an
  optional integer `max_share` from 1 to `capacity` (default `capacity`).
- Bound hub work to at most four pool memberships and 500 combined active
  leases per host, and validate encoded payload sizes on every route.
- Listing a host in `slot_pools` requires an approved host enrollment in the
  directory partition. Reusing a host ID, self-enrolling, or holding a
  repository owner lease grants no pool rights. Verify repository scope on
  every new `slot-acquire` and `slot-sync`.

A host binds an existing subscription or provider account in `dispatch.yaml` by
adding `shared_pool`:

```yaml
accounts:
  - name: local-blue
    vendor: claude
    config_dir: /home/me/.claude-blue
    identity: me@example.com
    shared_pool: blue
    max_per_account: 7
    stage_caps: { rearm: 6 }
```

Require an explicit non-negative safe integer `max_per_account` on every bound
account (this sets the host's offline fallback cap). Allow at most one account
binding per pool per host across all roles and state roots. Reject local
`reserve_for_workers` on a bound account (the pool's `reserve_for_workers`
holds the fleet-wide worker headroom instead). Keep existing usage-window
`reserve` and `outside_consumers` meanings unchanged. Extend
[the common account fields](../plugin/dispatch/lib/account-fields.ts) and
machine-local overlays; no repository configuration may supply `shared_pool`.

- **Connected.** The hub-approved `max_share` replaces `max_per_account` as the
  host's online ceiling (for account weighting, full-account waits, and worker
  candidate selection), bounded by any stricter local override in
  `dispatch.local.yaml`. Zero always closes admission immediately.
- **Local control.** In `dispatch.local.yaml`,
  `accounts: { local-blue: { max_per_account: 3 } }` caps both online and
  offline admission at 3 even when the hub has free capacity. A positive local
  override can only narrow admission; removing it restores normal limits. No
  local rebinding to another pool. A zero base or local maximum stops all new
  starts (dispatch, workers, takeovers, and pending replays) while continuing
  to renew and end running work. Retain the
  [overlay](../plugin/dispatch/lib/machine-local.ts) rules for stage maps.
- **Stages.** Keep [stage caps](../plugin/dispatch/lib/account-stage-caps.ts)
  absolute per host. Setting `rearm: 6` on each host bounds re-drives locally
  without preventing another stage from bursting into spare pool capacity.
  Normalize `drive` to `rearm`.

### Online admission and offline fallback rules

Write `C` for pool `capacity`, `R` for `reserve_for_workers`, and `S[h]` for
host `h`'s `max_share`. Let `T[h]` count host `h`'s live (non-ended,
non-lapsed) leases in the pool and `D[h]` count its `dispatch` subset.

- **Online grants.** Workers may fill any free place up to `S[h]` and `C`.
  Dispatch cannot exceed `C - R` even when workers are idle. Grant a request
  from host `h` only if the post-grant counts satisfy:

```text
T[h] <= S[h]
sum over all hosts of T[i] <= C
sum over all hosts of D[i] <= C - R    (for kind = dispatch)
```

- **Offline fallback.** When the hub is unreachable or returns a signed
  startup quarantine (`503`), each host admits independently up to its local
  `max_per_account` (and any `dispatch.local.yaml` cap), applying local
  `stage_caps`, load gauges, spend caps, and walls as usual. No pool grant is
  implied, and no reduced offline ceiling clips a host to zero at 3+ hosts.
  Once the hub answers again, the host reconciles its active local leases with
  `slot-sync` before requesting new online grants.
- **Fairness.** Serve eligible requests in transaction order. Defer explicit
  wait queues, priority aging, and minimum-share reservations until measured
  multi-host wait traces show starvation under generous shares.
- **Transient partition overlap.** If Host A holds 10 places online and contact
  fails while Host B falls back to its local cap of 7, total concurrent
  sessions can briefly reach 16–17/14 until sessions exit or contact resumes.
  The hub never cancels running sessions; provider backoff and local
  [walls](../GLOSSARY.md) absorb any brief throttling. Operators requiring
  lower offline overlap simply set a smaller local `max_per_account` (for
  example `6` and `4` on two hosts).

### One transaction per pool

Extend [partition parsing](../plugin/hub/core/partitions.ts) with
`pool:<name>`. One pool spans repositories, hosts, and workers, so one
partition per pool serializes only competing admissions for that pool. The
process adapter stores pool tables in its shared write-ahead-log SQLite database (with
chunked trims and short write transactions so webhook intake and other
partitions stay within latency budgets). A future Cloudflare adapter gives each
pool its own Durable Object. Keep all pool logic behind named
[storage operations](../plugin/hub/core/storage.ts) in the portable core
(`plugin/hub/core/`).

Declare these tables in
[the Drizzle SQLite schema](../plugin/hub/storage/schema.ts). Every primary key
and index starts with `partition`. Times are integer milliseconds from the hub
clock. Ship generated `drizzle-kit` migrations and register each table in
[the records registry](../plugin/shared/records/registry-hub.ts).

| Table | Primary key after `partition` | Fields and constraints |
| --- | --- | --- |
| `slot_pools` | none | Policy generation, policy digest, `capacity`, `reserve_for_workers`, `updated_at` |
| `slot_members` | `host` | Enrollment revision, mutation `revision`, current incarnation, `max_share`, `enabled`, `heartbeat_at`, `lease_until`, `last_sync_at`, and whether re-enablement requires a successor incarnation |
| `slot_member_incarnations` | `host`, `incarnation` | Every incarnation ever accepted for the member, its successor fence, and whether it is retired; the live database indexes this history, but it is not the restore authority |
| `slot_leases` | `host`, `lease_id` | `generation`, `repository`, `kind` (`dispatch` or `worker`), `stage` (canonical stage or null), `granted_at`, original grant `revision`, `lease_until`, and `server_at`, `ended_at` (or null), `expiry_observed_at` (or null) |
| `slot_sync_receipts` | `host` | Current `sync_id`, immutable request digest, accepted incarnation and revision, and the original `lease_until` and `server_at` reply fields. Keep at most one receipt per member: replace it atomically on the next successful sync and delete it when its inventory ceases to be live, so a lost current response remains retryable without unbounded receipt growth. |

- **Per-host liveness without lease resurrection.** Store the host's renewable
  deadline (`lease_until`) on `slot_members` rather than updating every
  individual `slot_leases` row every minute. A row in `slot_leases` is active
  only when `slot_leases.ended_at IS NULL` and `slot_members.lease_until +
  DRAIN_MS > now`. Disabling stops new admission but does not erase occupancy.
  This cuts steady-state renewal
  writes from `O(active_slots)` to `O(active_hosts)` per minute (one row update
  per active host per pool) and keeps SQLite write-ahead-log and Durable Object
  write costs flat as slot counts grow. To prevent resurrecting pre-lapse rows:
  `renew` advances `slot_members.lease_until` only while `enabled = 1`, the
  member's `incarnation` matches, and `lease_until + DRAIN_MS > now`, otherwise
  leaving `lease_until` unchanged and returning `sync-required`; `slot-acquire`
  returns `sync-required` on an `incarnation` mismatch or atomically closes any
  pre-lapse `ended_at IS NULL` rows (stamping `ended_at` and `expiry_observed_at`)
  inside the grant transaction before checking bounds and advancing
  `lease_until`.
- **Covering index, lapse observation and trimming.** Keep a single covering
  index on `slot_leases` over `(partition, ended_at, host, kind)`, which serves
  active-count aggregation, lapsed-row lookup, and ended-row trimming without a
  redundant leftmost-prefix index. Stamp `expiry_observed_at` conditionally
  once on first lapse observation (during `slot-acquire`, `slot-sync`, or trim)
  to emit `slot.lapsed` and increment `slot_lapses_total` at most once per
  lapsed lease. The same observation sets `ended_at` for a permanently lapsed
  row, so the retention job can delete it after 24 hours. Delete ended rows in
  resumable chunks of at most 500 rows per scheduled job step, scheduled
  frequently enough to outpace peak churn.
- **Atomic guards and revocation.** Read authentication, repository scope, and
  common [quarantine](../plugin/hub/core/claims.ts) before granting. No
  cross-partition join or read-then-write across an `await`: enforce `T[h] <=
  S[h]`, `sum(T) <= C`, and `sum(D) <= C - R` inside one atomic storage
  transaction. Directory credential revocation takes effect immediately at
  request authentication and rejects every authenticated pool route (`hello`,
  `slot-acquire`, `renew`, `slot-end`, and `slot-sync`); any already-held
  leases for a revoked host expire after `LEASE_MS + DRAIN_MS`. Repository
  scope narrowing takes effect immediately on `slot-acquire` and `slot-sync`
  for removed repositories. An administrator pool-member disable rejects new
  grants and renewals but preserves the member's current charged leases until
  they end or lapse; it does not reclaim capacity from sessions the hub cannot
  stop. Re-enabling requires a fresh, never-before-accepted incarnation and
  `slot-sync` before admission resumes, so an old inventory cannot become live
  again. Record every accepted incarnation atomically with the member mutation;
  while the re-enablement transition is pending, reject the current or any
  retired incarnation rather than allowing a stale host to supply a matching
  revision.
- **Restore-safe incarnation fences and recovery.** Give every accepted
  incarnation a monotonically increasing, per-member successor fence. Write
  each transition through a portable fence-record operation outside the
  point-in-time hub backup: the process adapter uses an append-only companion
  record beside its machine file, and a Cloudflare adapter uses its own
  durable key-value store. On startup and restore, take the highest valid
  fence from that record and the restored partition; a restored database with
  an older fence admits no acquire or renew until a full sync has re-established
  the fenced successor. A dispatcher database recreated on a live host gets
  the current fence from `hello` and submits a full-inventory `slot-sync`
  naming the current incarnation and fence it succeeds. That transaction
  consumes that exact fence, records the new incarnation and its retirement
  of the predecessor, replaces the inventory, and advances the revision.
  Concurrent or delayed successors lose the compare-and-swap and must read
  the new fence before retrying. A current or retired incarnation can never
  become a successor again, even after restore; an old host or retry receives
  `sync-required` and cannot recover an old grant. This is the ordinary
  fenced recovery path, not an administrator disable/re-enable procedure.

### Host protocol

Extend the private [host protocol](control-plane.md#the-host-protocol) behind
capability `slot-pools-v1` negotiated in `hello`, using the existing signed
responses bound to the request nonce and pinned hub key. Only the host
credential may call pool routes; reject watch credentials, viewer cookies, and
non-member hosts with identical opaque refusals before reading pool counts.
Derive host identity from authentication. All routes are HTTPS `POST /v1/` JSON
calls.

| Call | Added request and reply |
| --- | --- |
| `hello` | `slotPools: [poolName, ...]` (bounded to at most 4 pools). Return approved pool entries with `generation`, `capacity`, `reserveForWorkers`, `maxShare`, `incarnation`, `successorFence`, and `quarantineUntil` (no peer identities). Existing `slots` stays the host's free target-claims declaration. |
| `slot-acquire` | `{ pool, incarnation, revision, leaseId, repository, kind, stage }`. First rejects a disabled member or a pending incarnation transition with `outside-scope`, then validates the repository against the member's current directory scope before checking a duplicate `leaseId`. A live row with identical immutable request fields returns its stored original grant reply even when the caller lost that response; an ended or conflicting ID is rejected. The duplicate exception bypasses only revision freshness, never current scope, enabled state, or incarnation-transition fencing. For a new `leaseId`, validate `incarnation` and the member's current revision (returning `sync-required` with the current revision when either is stale), then validate `kind: dispatch` + canonical stage or `kind: worker` + null stage, and atomically close and require sync for any pre-lapse rows before a new grant. Each successful mutation advances the revision. Returns `{ granted: true, leaseId, leaseUntil, revision, serverAt }` or a closed denial code. |
| `renew` | Add optional `slotPools: [{ pool, incarnation, revision, activeLeaseIds? }]` beside existing claim and owner renewals. A disabled member receives `outside-scope`; otherwise this is a sequence-checked per-host heartbeat updating `slot_members.lease_until` only while the incarnation and revision match and `lease_until + DRAIN_MS > now`. A restored database requires `slot-sync` before renewal can extend liveness. Returns per-pool `{ status: "renewed" | "sync-required" | "outside-scope" | "busy" | "unavailable", leaseUntil?, revision? }`. |
| `slot-end` | `{ pool, leaseIds: [...] }` (up to 500 IDs). Marks only this host's matching leases ended (`ended_at = now`). Idempotent: repeating an ID returns `absent` and frees nothing extra. |
| `slot-sync` | `{ pool, incarnation, revision, syncId, leases: [{ leaseId, repository, kind, stage }], successorOf?, successorFence? }` (capped at 500 and the host-wide configured maximum, not the current share). `syncId` identifies one attempted replacement. A repeated `syncId` with identical immutable fields returns the original reply from `slot_sync_receipts` only while that receipt's accepted incarnation and revision are still current, its inventory digest still represents the live rows, and its member liveness has not lapsed; otherwise it returns `sync-required` and never reports a stale inventory as reconciled. A new `syncId` validates every `repository` against the host's approved directory scope and requires the current member revision before replacing the set; a stale revision returns `sync-required` with the current incarnation and revision and changes nothing. `slot-sync` is the only authorized incarnation-transition operation: routine sync requires the current incarnation, while a pending re-enablement or recreated dispatcher may install only a fresh incarnation absent from the restore-safe fence record. The latter supplies the current `successorOf` and `successorFence` from `hello`; the transaction compare-and-swaps that fence before recording the successor, retiring its predecessor, and replacing the inventory. On success it records valid existing work even above a reduced share, blocks new grants until it drains below that share, stores the receipt atomically, advances `last_sync_at` and the revision, and sets `lease_until = now + LEASE_MS`. It returns `{ status: "synced", incarnation, revision, successorFence, leaseUntil, serverAt }`. Used on reconnect after offline fallback, after re-enabling a member, after recreated dispatcher state, or whenever `renew` or `slot-acquire` answers `sync-required`. |

Use [the host client](../plugin/hub/host/client.ts) exclusively under
[ADR-0021](../docs/adr/ADR-0021-outbound-calls-are-governed.md):

- Coalesce identical reads per turn, batch `slot-end` calls, and never cache a
  grant for a second launch.
- Enforce the shared 1 MiB body limit, 2-second ordinary call deadline, and
  10-second tick budget (plus a shared 10-second per-minute worker allowance).
  Because admission takes a single `slot-acquire` RPC (rather than two-phase
  acquire + start), a tick can acquire up to ten slots comfortably within
  budget.
- Run `renew` strictly before `slot-end` and `slot-acquire` on each turn so a
  transient end failure cannot skip live-lease heartbeats.
- Cache a `pool-capacity` or `pool-share` denial locally with short jittered
  expiry (10–20 seconds, cleared immediately on a local `slot-end`) rather than
  aligning all hosts to a wall-clock minute boundary, preventing thundering
  herds while keeping waits short.
- Preserve `signature-invalid` as a distinct typed detail in `client.ts` rather
  than classifying it as `unreachable`: signature failures, expired
  credentials, and explicit denials close the pooled path instead of silently
  entering offline fallback.

### Lease lifecycle and quarantine

Reuse [the claim constants](../plugin/hub/core/claim-operations.ts):
`LEASE_MS = 300_000` (5 minutes), `DRAIN_MS = 60_000` (60 seconds), and
`QUARANTINE_MS = 360_000` (6 minutes). Derive occupancy from storage on every
grant and health read; no background timer decides capacity.

| State | What the hub counts and what the host does |
| --- | --- |
| Active | Charged immediately on `slot-acquire`. A signed grant is one-use and the host launches only while its `leaseUntil` is fresh against the original monotonic request start; after suspend or an expired grant it re-requests admission. The host refreshes the pool heartbeat on each tick or probe (~once a minute). |
| Draining | Between `lease_until` and `lease_until + DRAIN_MS` (60 seconds). Still counted toward `C` and `C - R`; a heartbeat before `lease_until + DRAIN_MS` restores Active cleanly. |
| Lapsed | Past `lease_until + DRAIN_MS` with no heartbeat. Automatically excluded from active counts so a crashed or silent host frees its slots within six minutes. On reconnect, the host calls `slot-sync` to re-register any still-running sessions. |
| Ended | Host sends `slot-end` after definite non-start, failed open, or session exit. Freed immediately. |

**Startup and restore quarantine.** Reuse
[startup quarantine](../plugin/hub/README.md#claims-and-leases) (6 minutes on a
new or restored database). During quarantine, the hub accepts `slot-sync` and
`slot-end` so live hosts re-establish occupancy, but requires a completed sync
before a renewal can extend liveness. It refuses new `slot-acquire` grants with
`503 quarantine` (hosts use their normal local `max_per_account` fallback
during the 6-minute window). The host serializes its local lease inventory with
the admission lock. Every fallback start marks that inventory dirty; before a
renewal can extend liveness or the host can resume online admission, it takes a
fresh snapshot under that lock and receives a successful `slot-sync` reply for
that snapshot. A sync earlier in quarantine does not clear dirtiness created by
later fallback starts.

### Unified local admission for dispatch and workers

Today [dispatch](../plugin/dispatch/lib/accounts.ts) counts
[holds, live drivers](../plugin/dispatch/lib/slot-holds.ts), and active worker
leases (including local `reserve_for_workers`), while
[worker leases](../plugin/worker/leases.ts) inspect dispatcher state read-only
and both sides run a publish-then-verify guard
([launch-worker-guard.ts](../plugin/dispatch/lib/actions/launch-worker-guard.ts),
[pool.ts](../plugin/worker/pool.ts)).

Add a lightweight cross-process local admission lock beside dispatcher state
shared by `jig dispatch` and `jig worker` so checking local counts, recording a
provisional intent, and tracking a `leaseId` serialize cleanly for the last
slot:

1. Never hold the local lock across a network call or runtime spawn. Lock order
   is fixed: dispatch act lock (when held by dispatch), local admission lock,
   worker lease lock. Workers never acquire the dispatch act lock.
2. Track worker child process-group liveness (not only the parent `jig worker`
   PID) so a killed parent cannot cause the reaper to free a lease while a
   detached harness child still runs.
3. On a publish-then-verify or contention tie, retry once after a short bounded
   backoff instead of immediately refusing a worker brief when `inFlight === 0`.
4. Before calling `slot-acquire`, check local eligibility, provider allow list,
   walls, spend caps, load gauges, stage caps, and local overrides (`max_per_account: 0`
   bars every start).
5. Integrate with
   [launch.ts](../plugin/dispatch/lib/actions/launch.ts): acquire the slot
   lease before opening or launching (or immediately before spawn once local
   workspace readiness is checked), then obtain hub target claim and
   forge/tracker fence. Unwind in reverse order on refusal; a lost slot never
   releases a forge claim.
6. Attach a same-account takeover (`sharesAnySlot`) to the replaced record's
   existing `leaseId` so takeovers never double-charge a slot; release only
   when the final holder exits.
7. On definite refusal, failed launch, or proven exit, remove the local holding
   and enqueue `slot-end` (sent promptly when a host caller is present,
   otherwise on the next tick).

**Release 1 trust boundary and optional future hardening.** Release 1 operates
within the host's existing single-operator trust boundary (consistent with
today's dispatcher and `jig worker`), keeping deployment simple on both Linux
and macOS and supporting both API-key provider accounts and subscription
accounts. Split host and watch hub credentials into separate permissioned files
so read-only drive passes never read the host credential. If a future
deployment requires confining untrusted agent sessions from copying API keys or
forging worker slot calls, layer that orthogonally via (a) credential
injection inside the per-launch loopback forwarder
([provider-forwarder.ts](../plugin/dispatch/lib/provider-forwarder.ts)) and
(b) OS-level separate-user and Linux control group (cgroup) session confinement.

### Walls, costs and a possible gateway

Keep [walls](../GLOSSARY.md), account parks, daily spend reservations, and
settlement local. A 429 on Host A pauses Host A until reset; a 402 parks the
account locally. A slot lease never clears a wall or spend cap. Later versions
may add a short-lived advisory wall/reset hint on `hello` and `slot-acquire`
replies so peers avoid launching straight into an already-walled account.

A compatible API-key harness can also route through a host-configured gateway
such as [LiteLLM](../GLOSSARY.md#litellm). Its virtual keys constrain parallel
requests and spend at the request layer, whereas a slot pool governs concurrent
agent sessions across hosts. No gateway dependency or hub access to prompts is
required.

### What operators see

- `jig dispatch line` extends
  [worker slot reporting](../plugin/dispatch/lib/line-worker-slots.ts) to show
  pool mode (`leased`, `fallback`, `syncing`, `closed`), effective share and
  local fallback cap, held counts by kind and stage, last heartbeat age, and
  wait reason code (for example `blue  leased  10 dispatch + 2 worker / 12  pool 14`).
- `jig worker check --role <role> --json` stays read-only and reports `mode`,
  `share`, `fallback_cap`, `held`, `as_of`, and `pool_code` beside existing
  `capacity-exhausted` refusals.
- Tick receipts and dashboard Health show pool mode, last heartbeat, and active
  vs. capacity totals. Fleet-authorized viewers see total charged versus `C`,
  dispatch versus `C - R`, workers, and reporting host count. Owned-host
  viewers see only their own host's limits and outcomes; scrub peer counts from
  narrower [feed paths](hub-enterprise-auth.md) and omit pool data from public
  repository views.

### Failures and measurements

Use [Outcome](../docs/adr/ADR-0012-failures-as-values.md) with closed codes.
Normal capacity denials return a signed protocol envelope with a discriminated
denial code so they never trigger transport backoff.

| Code | Response |
| --- | --- |
| `pool-capacity`, `pool-share`, `worker-reserve` | Wait with jittered local denial cache (10–20s, cleared on local `slot-end`) or try another eligible account. Do not fall back offline on an explicit denial. |
| `quarantine`, verified transport `unreachable` | Apply local `max_per_account` offline fallback and mark host inventory dirty for reconnect `slot-sync`. |
| `sync-required` | Serialize a fresh local inventory and complete `slot-sync` before a renewal can extend liveness or the host requests new online grants. |
| `outside-scope`, `unauthorized`, `pool-policy`, `slot-state-unreadable`, `signature-invalid` | Close pooled admission and report the repair to the operator. |
| `local-contention`, `busy`, `unavailable`, remaining [transport classes](outbound-calls.md#failure-classes-and-their-policies) | Defer under the shared retry/backoff policy. |

Wire [M11](../modules/M11-process-observability/README.md) through the
observability port:

- Emit structured events and spans on state transitions only: `slot.granted`,
  `slot.denied`, `slot.ended`, `slot.lapsed`, `slot.reconciled`, and host-side
  `slot.fallback-admitted`. Record routine successful heartbeats as metrics
  only (no per-minute events or spans), and summarize partial renewal failures
  once per batch by reason code.
- Derive counters `slot_decisions_total` (by kind, mode, outcome),
  `slot_lapses_total`, `slot_heartbeats_total` (by result), and
  `slot_fallback_admissions_total`, plus gauges/histograms for admission wait
  latency, budget deferrals, host lock wait, and untrimmed `slot_leases` rows.
- Emit no lease IDs as metric labels, and no secrets, account names, or brief
  text in exports. Raise the existing silent-host notice past cadence.

## Build order

Each step ships independently after Wave 2 host claims (`#3218`). Keep pool
activation opt-in via `slot_pools` and `shared_pool`:

1. **Local admission serialization (`#3410`):** Add the lightweight local
   cross-process admission lock between `jig dispatch` and `jig worker`, track
   worker child process-group liveness, and add one bounded retry on last-slot
   ties. Preserve existing ordinary-account and `reserve_for_workers` behavior.
2. **Hub pool partition and host protocol (`#3411`):** Add `pool:<name>` in
   `partitions.ts`, Drizzle SQLite tables/migrations and registry entries,
   portable storage operations with per-host heartbeat renewal and covering
   indexes, `/v1/slot-acquire`, `/v1/slot-end`, `/v1/slot-sync`, and `hello` /
   `renew` extensions, plus M11 observability.
3. **Host binding, fallback and reconciliation (`#3412`):** Add `shared_pool`
   settings, split host/watch credential files, preserve `signature-invalid` in
   `client.ts`, bind dispatch and worker launches to `slot-acquire` / `slot-end`
   with local fallback and reconnect `slot-sync`, and attach same-account
   takeovers to existing leases.
4. **Operator views, load and rollback verification (`#3413`):** Extend
   `jig dispatch line`, `jig worker check`, tick receipts, and dashboard Health
   with feed-scope redaction; run the acceptance suite and document enabling
   and removing `shared_pool`. Binding or removal first closes local new starts,
   synchronizes the live inventory, and waits for every locally tracked session
   to exit definitively; a lease lapse alone is not evidence that a session
   ended. Until exit is confirmed, the account remains in its existing admission
   mode and the operator sees the blocking sessions. Only then may the account
   change between pooled and ordinary local admission.

### Acceptance gates

- **Storage contracts:** Run with injected time against process SQLite (and
  later Durable Object SQLite). Assert covering index plans, partition
  rejection, atomic capacity/share/worker-reserve enforcement, idempotent
  `slot-acquire`/`slot-end`, and automatic expiry at `LEASE_MS + DRAIN_MS`.
- **Interleaving and failure injection:** Test 2-host and 5-host pools across
  load-capped asymmetry (one host capped at 3 while peer bursts to 11–12),
  asymmetric partitions, hub restart/restore during 6-minute quarantine (live
  heartbeats survive without lapsing), lost replies, revoked host scope,
  `max_per_account: 0` overrides, takeovers, and crashed worker parents with
  live detached children.
- **Security and portability:** Prove watch credentials, viewer cookies, and
  unapproved hosts receive identical opaque refusals; prove `slot-sync`
  enforces per-member caps and directory repository scope; verify feed
  redaction, M11 metric emission, records registry, and
  [`scripts/check-portability.ts`](../scripts/check-portability.ts).
- **Load and scale:** Verify 50 hosts contending on a pool (30 repositories,
  500 targets, 10,000 deliveries/day) with 50 per-host heartbeats/minute,
  ordinary call 95th percentile below 500 ms, webhook ack 99th percentile
  below 1 second, jittered denial caching without minute-boundary thundering
  herds, and chunked 500-row trimming keeping `slot_leases` bounded under
  24-hour churn.

## Left out

- Hard zero-overbooking guarantees during network partitions (operators who
  want lower offline overlap configure lower local `max_per_account` caps).
- Mandatory OS-level separate-identity sandboxing or credential-injecting
  forwarders in Release 1 (deferred as optional orthogonal hardening).
- Fleet-wide stage caps, priority wait queues, shared monetary spend pooling,
  advisory cross-host wall hints, gateway integration, and hub-controlled
  session cancellation.

## Adopted ADR-0016 amendment

This design is governed by
[ADR-0016 v1.11](../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md#2026-12-16--optional-soft-expiring-slot-pools-across-hosts-v111),
which adds the optional `pool:<name>` hub partition for online concurrency
sharing while preserving ADR-0016's independent offline dispatch, host
credential ownership, and automatic lease expiry rules.

## Review

On 2026-12-16 independent fresh-context reviewers examined the design,
ADR-0016 v1.11 amendment, and build order at commit `b4eaf304cbb96ed54a0f1b86da1e4e0ddda30e97`.
