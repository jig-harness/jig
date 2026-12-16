# Ordering, identifiers and recovery

This chapter specifies the complete identifier taxonomy, ordering invariants,
expiry boundaries, reconnect rules, restore quarantine, grant-revision
propagation, lost-reply reconciliation (`D2`) and cutover migration rules for
the [hosted hub protocol](README.md).

## Identifier taxonomy

Every identifier in the protocol has one authoritative owner, one monotonicity
or uniqueness rule, one syntactic bound and one lifetime. Never reuse one
identifier for two purposes or infer authority from a display name.

| Identifier | Layer | Owner | Scope & ordering rule | Format & bounds | Lifetime |
| --- | --- | --- | --- | --- | --- |
| `instanceId` | Layer 1 header (and signed grants/cursors) | Hub provisioning | Globally unique per [hub instance](../../GLOSSARY.md#hub-instance); constant across authorized moves and key rotation | `^[A-Za-z0-9._-]{1,128}$` | Permanent for the instance |
| `workId` / `subject` | Layer 3 payload | Hub work partition | Stable logical identity of one work item (e.g., `(trackerInstanceId, namespace, issueId, assignmentOccurrence)` or `(forgeId, repoId, pullId, workKind)`); preserved across retries | `^[A-Za-z0-9._:-]{1,128}$` | Until work closes/merges and retention expires |
| `id` | Layer 2 envelope | Message sender | Unique per logical message within `(instanceId, sender, kind)`; reused unchanged across retries | `^[A-Za-z0-9._-]{1,128}$` | Retained through deduplication/replay window |
| `idempotencyKey` | Layer 3 payload | Requesting client / dispatcher | Unique per logical mutation within `(instanceId, caller, op)`; bound to canonical `SHA-256` payload digest | `^[A-Za-z0-9._:-]{1,128}$` | Retained across restarts through replay horizon |
| `evidenceRevision` | Layer 3 payload | Hub source/work partition | Strictly increasing integer (`>= 1`) per target (`workId`, PR or issue) within one `instanceId` | Safe integer `1..9007199254740991` | Monotonic per target; never resets |
| `hostSampleSeq` | Layer 3 payload | Enrolled dispatcher | Strictly increasing integer (`>= 1`) per `(hostId, incarnation)` for `host.status` samples | Safe integer `1..9007199254740991` | Monotonic per incarnation; resets only on new `incarnation` |
| `requestRevision` | Layer 3 payload | Hub work partition | Strictly increasing integer (`>= 1`) per durable `requestId` (`work.retry`, `work.hold`, `work.release`, `work.stop`) | Safe integer `1..9007199254740991` | Monotonic per request |
| `streamSeq` | Layer 3 payload | Hub feed writer | Strictly increasing integer (`>= 0`) per feed partition or subscriber stream | Safe integer `0..9007199254740991` | Monotonic per stream; reset on restore/re-snapshot |
| `evaluationGeneration` | Layer 3 payload | Hub work partition | Strictly increasing integer (`>= 1`) per `workId`; incremented on every source change, request, result or due deadline | Safe integer `1..9007199254740991` | Monotonic per `workId`; older evaluations discarded in full |
| `attempt` | Layer 3 payload | Hub work partition | Strictly increasing integer (`>= 1`) per `workId`; incremented on every new granted attempt | Safe integer `1..9007199254740991` | Monotonic per `workId`; never reused on retry |
| `leaseId` | Layer 3 payload (hub ↔ dispatcher only) | Hub work partition | Random 128-bit lowercase hex identifying one attempt lease; **never passed to local worker (`D3`)** | `^[a-f0-9]{32}$` | 5-minute renewable lifetime (+ 60s drain margin) |
| `offerId` | Layer 3 payload | Hub work partition | Random 128-bit lowercase hex binding one `work.offered` / `duty.offered` to `(workId, evaluationGeneration, hostId, incarnation, grantRevision)` | `^[a-f0-9]{32}$` | Short bounded expiry (default 60s) or invalidated on next `evaluationGeneration` |
| `reservationId` | Layer 3 payload | Hub work partition | Random 128-bit lowercase hex identifying one `effect.reserve` record bound to `(workId, attempt, effectKind, effectDigest)` | `^[a-f0-9]{32}$` | 60s unconsumed; permanent through reconciliation once consumed |
| `invocationId` | Layer 3 payload | Dispatcher / trusted publisher | Random 128-bit lowercase hex identifying one single handoff attempt for `effect.consume` | `^[a-f0-9]{32}$` | Single-use; burned locally before handoff or tombstoned unused for `effect.reconcile` |
| `grantRevision` | Layer 3 payload | Hub directory partition | Strictly increasing integer (`>= 1`) per viewer grant and (separately) per host grant; persisted across restarts | Safe integer `1..9007199254740991` | Monotonic per principal; mirrored to partitions |
| `authorityGeneration` | Layer 1 header (and signed grants / local work orders) | Source owner / protected registry | Strictly increasing integer (`>= 1`) per managed source binding; advanced on cutover, restore transfer or mode removal | Safe integer `1..9007199254740991` | Monotonic per source; persisted outside hub backups |
| `recoveryEpoch` | Layer 1 header + `POST /v1/epoch` | Hub external recovery anchor | Strictly increasing integer (`>= 0`) per `instanceId`; incremented outside backup set on every restore before opening listeners | Safe integer `0..9007199254740991` | Monotonic per instance; invalidates all pre-restore signed proofs |
| `incarnation` | Layer 1 header (and grant terms) | Enrolled host / integration runtime | Unique identifier of one local process-state boot/enrollment; changes on host reboot or state reset | `^[A-Za-z0-9._-]{1,128}$` | Constant while process state lives; new incarnation requires fresh enrollment or crash reconciliation |
| `cursor` | Layer 3 payload | Hub feed writer | Opaque base64url HMAC-signed token (max 4096 chars) binding `(instanceId, audience, caller, filters, grantRevision, streamHeads)` | `^[A-Za-z0-9_-]{1,4096}$` | Expires on retention trim, restore or grant narrowing; confers zero authority |

## Persistence-before-ack and write-ahead recovery log

Every boundary enforces durable persistence **before** acknowledging intake or
releasing an external effect:

1. **Hub write-ahead recovery log (`hub-data.md § Storage and retention`).**
   For every consequential transition—access revocations and narrowings, stops,
   holds, retry requests, retry-budget debits, `work.claim` grants,
   `effect.consume` admissions (`possibly-started` / `possibly-sent`),
   `effect.reconcile` settlements and outbound delivery identities—the hub
   executes a strict two-step commit:
   - **Step A:** Allocate the next contiguous partition log sequence (only when
     the local applied sequence equals the anchor's highest sequence), persist
     any referenced immutable payload independently with verified digest, and
     append the versioned state-change record to the independent append-only
     recovery log outside the SQLite backup set. Wait for durable
     acknowledgement.
   - **Step B:** Commit the local SQLite partition transaction advancing the
     state and local applied sequence. Only after Step B commits may the hub
     sign and return the reply.
   - **Failure / uncertainty:** If Step A is unacknowledged or Step B fails,
     the hub fences further allocations and admissions (`503 recovery-paused`)
     until it reconciles every sequence from `applied + 1` through the anchor's
     highest sequence in order and idempotently. No later operation may skip
     an unapplied sequence.
2. **Inbound webhooks (`OP-SRC-01`, `OP-SRC-02`).** Acknowledge `202` only
   after the delivery ID and raw/normalized event commit durably in the
   repository or tracker partition.
3. **Host feed (`OP-HOST-01`, `OP-HOST-02`).** The dispatcher durably writes
   received `pr.changed`, `tracker.changed`, `work.offered` and `duty.offered`
   entries to its local journal **before** sending `host.ack` or advancing its
   local cursor. A message that fails schema validation or version checks is
   never acknowledged.
4. **Viewer feed and CLI watch (`OP-VIEW-03`, `OP-VIEW-06`).** The browser
   applies all `updates` and `removals` across Work, Merge, Inbox and Health
   in one state transition before saving `cursor`. `jig hub watch --cursor-file`
   writes and flushes the complete JSON Lines batch to stdout before atomically
   renaming the cursor file.
5. **Dispatcher worker results and leave intents (`OP-HOST-07`, `OP-ID-08`).**
   The dispatcher persists worker exits/results and pending leave intents in
   local durable storage and retries until receiving a hub-signed
   acknowledgement.

## Expiry rules

| Object / Check | Lifetime / Bound | Expiry behaviour |
| --- | --- | --- |
| Work attempt lease (`leaseId`) | 5 minutes, renewed ~every 60s; + 60s drain margin | Expiry stops new `effect.reserve`/`effect.consume` admissions. **Does NOT release exclusivity** if any `possibly-started` or `possibly-sent` effect remains unresolved. |
| Owner lease (`ownerLeaseId`) | 5 minutes, renewed ~every 60s; + 60s drain margin | After 6 minutes without renewal, another `ownerEligible: true` host may acquire the owner lease (unless quarantined). |
| Work/duty offer (`offerId`) | Default 60s (bounded `offerExpiresAtMs`) | Unclaimed offers expire automatically; any `evaluationGeneration` bump invalidates earlier offers immediately. |
| Unconsumed `effect.reserve` | Default 60s (`reservationExpiresAtMs`) | Unconsumed reservations lapse cleanly and release their provisional lock; consumed reservations never auto-expire until reconciled. |
| Signed admission receipt (`effect.admitted`) | `min(leaseExpiresAtMs, evidenceDeadlineAtMs)` | Local host adapter must verify `now < receiptExpiresAtMs` (using monotonic elapsed time since request start, rejecting observed suspend/clock jump) before marking `invocationId` used locally. |
| `RFC 9421` request signature | `expires - created <= 60s` (±30s clock skew) | Rejected with `401 signature-expired`; consumed nonces retained across restarts until `expiresAtMs`. |
| Merge readiness evidence | 10-minute active bound (`readinessExpiresAtMs`) | Applied to every in-scope open PR candidate (including facts-route PRs with no drive). Browser/CLI removes rank and merge command at `readinessExpiresAtMs` even offline and shows **Checking** until refreshed. |
| Delegated merge admission window (`ADR-0030`) | 60 seconds (`evidenceCheckedAtMs`) | Every admission fact (head, base, checks, labels, tracker state, merge policy) must be from reads started within 60s before send. |
| Viewer/host feed cursor | Retention window (or restore / grant change) | Expired cursor returns `410 cursor-expired` (or `reset: true` on grant change); client reloads fresh snapshot. |
| Enrollment join code (`OP-ID-02`) | 10 minutes; 5-failure lockout | Expired or locked-out joins cannot be approved or redeemed; post-restore cancels in-flight joins. |
| Host credential (`OP-ID-05`, `OP-ID-07`) | 90 days; final 14-day rotation window | Expired credentials cannot refresh and require fresh enrollment. |
| Startup / post-restore quarantine | Minimum 6 minutes (`quarantineUntilAtMs`) | Accepts `POST /v1/epoch`, `host.hello`, `host.status`, `effect.status`, `effect.reconcile`; refuses `work.claim`, `owner.lease.acquire`, `effect.reserve`, `effect.consume` with signed `503 quarantine-active` + `retryMs`. |

## Reordering and staleness rules

1. **Deterministic evaluator generation guard (`evaluationGeneration`).**
   Every source change, durable operator request, attempt result or due
   deadline increments the target's pending `evaluationGeneration` in the work
   partition and immediately marks prior eligibility unclaimable. The evaluator
   reads inputs at generation `G`, computes eligibility/blockers/offers/next
   deadline, and commits only if `currentGeneration === G && pending === true`,
   clearing `pending` atomically. If the guard fails, the entire evaluation
   result is discarded.
2. **Per-fact-family source ordering.** Source revisions and timestamps
   (`sourceUpdatedAtMs`, `observedAtMs`, `confirmedAtMs`) are tracked per fact
   family (`pr-core`, `mergeability`, `checks`, `reviews`, `threads`, `labels`,
   `tracker-issue`). A check webhook cannot overwrite or refresh review-thread
   freshness. Observations older than the stored family revision are rejected;
   observations with future timestamps (`observedAtMs > hubClock + 30s`) are
   rejected; ambiguous ordering triggers one governed source read (`OP-SRC-03`
   / `OP-SRC-04`) and marks the disputed fact unknown until confirmed.
3. **Host reports vs source facts.** Delayed host `work.result` or
   `host.status` samples can append historical telemetry/usage but can never
   overwrite newer source facts, settle a newer `attempt` or reopen closed/merged
   work.
4. **Base-branch move invalidation.** When base branch advances from `B` to `C`,
   the hub immediately invalidates every affected comparison, clears the Merge
   rank/command even if `headSha` is unchanged, emits `viewer.batch` showing
   **Checking**, and discards any late forge answer computed against `B`.
5. **Viewer late-response rejection.** Every viewer response carries
   `grantRevision` and `grantExpiresAtMs`. The browser/CLI discards any
   out-of-order HTTP response whose `grantRevision` is lower than its latest
   observed `grantRevision`, and hides protected rows locally when
   `now >= grantExpiresAtMs`.

## Reconnect and cursor expiry

- **Viewer feed (`OP-VIEW-03`):** On phone foreground or network recovery, the
  client resumes from its last committed `cursor`. If the cursor expired
  (`410 cursor-expired`), was tampered (`400 invalid-cursor`), or was issued
  before a restore or grant change (`reset: true`), the client clears stale
  actions immediately, drops any `scopeInvalidation` rows without marking their
  occurrences settled, and reloads a fresh `OP-VIEW-02` snapshot.
- **Host feed (`OP-HOST-01`):** On reconnect, the dispatcher first checks
  whether `recoveryEpoch` changed (receiving `409 stale-recovery-epoch` triggers
  `OP-ID-01` `POST /v1/epoch` and `OP-ID-06` `host.hello`). On `410 cursor-expired`
  or `reset: true`, the dispatcher reconciles its full authorized scope from a
  fresh cursor, collapses repeated hints and re-evaluates only live targets.
- **Thundering-herd protection:** On consecutive unreachable failures `k`, hosts
  wait with full-jitter exponential backoff uniformly in
  `[0, min(300s, 15s * 2^(k-1))]` and honor signed `503 hub-busy` `retryMs`
  (ignoring unsigned HTTP `Retry-After`).

## Restore, recovery epoch and quarantine

After a hub database restore or replacement from backup:

1. **Fence old coordinator/replicas** so no previous instance can emit signed
   replies or append to the recovery log.
2. **Verify and replay the independent recovery log and authorization ledger.**
   Read the external anchor's highest sequence for every partition and replay
   all entries from `restoredApplied + 1` through the anchor's highest sequence
   in order and idempotently (re-applying revocations, narrowings, stops,
   pending requests, retry-budget debits and `possibly-started`/`possibly-sent`
   effects). If the anchor is missing, unreachable, behind the restored
   database, non-contiguous or missing a referenced immutable payload, **stay
   permanently paused** (`503 recovery-paused`) until operator intervention.
3. **Advance `recoveryEpoch` outside the restore set** before opening any
   listener. Cancel all in-flight joins and challenges and invalidate all
   existing feed cursors. Any signed request created before the restore fails
   closed with `409 stale-recovery-epoch` even if its `nonce` was never seen.
4. **Open listeners under startup quarantine (minimum 6 minutes).** During
   quarantine, hosts fetch the new `recoveryEpoch` via `POST /v1/epoch`, run
   `host.hello`, report `host.status`, and reconcile unresolved effects via
   `effect.status` and `effect.reconcile`. No new `work.claim`,
   `owner.lease.acquire`, `effect.reserve` or `effect.consume` is admitted until
   quarantine ends, `authorityGeneration` is verified and external effects are
   reconciled. Elapsed time alone never proves an unresolved process exited or
   a write failed.

## Grant-revision propagation order

Access changes span the directory partition and all affected work, repository
and host partitions (`OP-EFF-07`):

```mermaid
flowchart TD
  Start["Grant narrowed or revoked"] --> L["1. Append write-ahead authorization ledger"]
  L --> D1["2. Block new admissions in directory; reject credentials & close held polls"]
  D1 --> P["3. Disable old grantRevision & leases in every affected partition"]
  P --> D2["4. Confirm revocation in directory"]
  D2 --> F["5. Emit grant.changed (host) & scopeInvalidation + reset (viewer)"]
```

- **Narrowing / revocation:** Always closes the directory first, disables the
  old `grantRevision` in every affected partition second, and confirms
  revocation in the directory last. Any in-flight launch or write that passed
  its directory check under revision `R` is refused inside the work partition
  transaction because the partition's enabled revision no longer equals `R`
  (`403 grant-stale`). If `effect.consume` committed before local disable,
  exclusivity stays held until reconciled (`OP-EFF-04`).
- **Enabling / widening:** Runs in reverse—approve the new higher `grantRevision`
  in the directory first, then enable it in affected partitions. Out-of-order
  revision updates are rejected. Incomplete propagations stay closed and resume
  from durable progress across restarts.

## Lost-reply-after-admission reconciliation (`effect.reconcile`)

When the dispatcher sends `effect.consume` (`OP-EFF-02`) for `launch`,
`git.push`, `forge.write`, `tracker.write` or `pr.merge` and the HTTP reply is
lost or times out:

1. **No retry, no local handoff.** Automatic retries on `effect.consume` are
   disabled. Without the authenticated `effect.admitted` reply in the original
   invocation, the host must not start the worker or send the remote mutation.
2. **Inspect state via `effect.status` (`OP-EFF-03`).**
   - If the hub still shows `reserved` (never committed consumption), the
     reservation never took effect and can lapse or be abandoned cleanly.
   - If the hub shows `possibly-started` (for `launch`) or `possibly-sent`
     (for writes/merges), branch or shared-item exclusivity is now **locked
     past lease expiry** until `effect.reconcile` settles it.
3. **Gather reconciliation proof (`D2`).**
   - **Case 1 — Applied at destination (`confirmed-applied`):** For remote
     writes, check the forge/tracker by target and `effectDigest` (for example,
     branch head equals the pushed commit SHA, comment marker exists, or PR
     merged at `certifiedHeadSha`). Submit `effect.reconcile` with
     `resolution: "confirmed-applied"` and the observed source evidence.
   - **Case 2 — Automatic absent clear (`confirmed-absent`):** Permitted **only**
     when the host supplies **both**:
     - **(a) Signed local-burn attestation on the same `incarnation`:** The
       dispatcher durably tombstones `invocationId` as unused in its local
       admission journal (preventing any delayed local handoff from ever using
       it) and signs `(instanceId, reservationId, invocationId, incarnation,
       burnedAtMs, "local-burn-unused")` with its enrolled Ed25519
       [host signing key](../../GLOSSARY.md#host-signing-key); **or**
     - **(b) New host `incarnation`:** The host crashed/restarted under a fresh
       Layer 1 `X-Jig-Incarnation !== admittedIncarnation` after verifying
       local crash recovery;
     - **plus runtime/source absence confirmation:** Fresh runtime process/workspace
       absence proof (for `launch`) or fresh forge/tracker read with
       `checkedAtMs >= admittedAtMs` proving the intended write is absent (for
       writes/merges).
   - **Case 3 — Uncertain / Escalated:** If neither Case 1 nor Case 2 can be
     proved (for example, the host is unreachable, its local journal is
     unreadable, or the source check is inconclusive), the hub rejects
     auto-clear (`409 reconciliation-proof-invalid`), keeps branch/item
     exclusivity held **indefinitely past lease expiry**, marks the effect
     `escalated` and raises a human need. Only an authenticated human operator
     (`resolution: "operator-resolved"`) can clear an escalated effect after
     verifying the real machine/source state.

## Pending-record cutover migration

Switching a team from the legacy plugin/dispatcher to the hosted hub cutover is
a single coordinated drained migration (`hosted-hub.md § Changing mode and
recovering authority`):

1. **Freeze updates and pin rollback copy.** Stop all automatic updates
   (marketplace auto-updates, channel promotions, scheduled upgrades) and retain
   a verified offline copy of the last full plugin release for draining and
   revocation.
2. **Disable new starts and drain.** Stop new launches across all participating
   hosts, undo every active offline `OwnerReleaseProof` while previous peers
   can acknowledge revocation, and wait for active drives/pickups/follow-ups to
   settle. Stop legacy cron/systemd timers and cached launchers.
3. **Fence previous automation identities.** Revoke old host credentials and
   disable every previous automation publisher identity at the forge and
   tracker; confirm exclusion against source access rules (an installation list
   proves nothing). Any disconnected writer that could still publish blocks
   cutover.
4. **Migrate or explicitly settle every pending record.** Inspect all open
   forge/tracker claims, pull request ledger checkpoints, pending human
   decisions, active stops (`jig:hold` / human stops), retry budgets and unsent
   host results:
   - Map surviving stops, retry counts, open PR/issue links and unresolved
     parked decisions into the cutover hub's work partition and independent
     recovery log.
   - Explicitly settle or reconcile every unfinished local launch or write.
   - Any missing evidence or unrepresentable obligation blocks activation.
5. **Advance `authorityGeneration` and activate.** Snapshot the settled state,
   advance `authorityGeneration` in the owner-controlled forge/tracker mode
   registry outside the hub backup cycle, install the signed tested package set
   (thin plugin + standalone harness + hub/app + dispatcher), verify manifests
   locally (`OP-WORK-01`), enroll hosts afresh (`OP-ID-02`–`OP-ID-05`) with
   `RFC 9421` keys and `POST /v1/epoch`, rebuild snapshots and enable managed
   automation. Mixed legacy/cutover protocol overlap is prohibited.
