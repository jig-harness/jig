# Operation catalog: Consequential actions and extensions

Detailed specifications for Boundary 6 (unified consequential action admission,
reconciliation, delegated merge, authority transfer and grant propagation) and
Boundary 7 (cutover Slack preservation and post-cutover extensions). See
[catalog.md](catalog.md) for the master index and field definitions.

## Boundary 6: Consequential actions

Every process launch and every external publication in managed mode follows one
unified four-step protocol (`effect.reserve`, `effect.consume`, `effect.status`,
`effect.reconcile`) parameterized by a closed `effectKind` (`D3`):

| `effectKind` | What it admits | Required target & content binding | Source precondition enforced at destination |
| --- | --- | --- | --- |
| `launch` | One local worker process spawn by the dispatcher | `workId`, `attempt`, `snapshotId`, `workspaceDigest`, `workOrderKind` | Host-local one-use launch record + verified runtime confinement |
| `git.push` | One git branch push by the trusted host publisher | `forgeId`, `repoId`, `branch`, `expectedHeadSha`, `patchDigest` | Git atomic compare-and-swap (`--force-with-lease` / expected old object ID) |
| `forge.write` | One PR comment, label update, review reply, PR create or forge claim | `forgeId`, `repoId`, `pullId` (or branch for create), `action`, `contentDigest` | Fresh source recheck; idempotent marker/occurrence key |
| `tracker.write` | One tracker issue transition, claim, comment or link write | `trackerInstanceId`, `trackerNamespace`, `issueId`, `action`, `contentDigest` | Shared tracker item exclusivity in work partition + fresh source recheck |
| `pr.merge` | One delegated pull request merge (`ADR-0030`) | `forgeId`, `repoId`, `pullId`, `certifiedHeadSha`, `baseBranch`, `policyDigest`, `evidenceCheckedAtMs` (within 60s) | GitHub API atomic `sha: certifiedHeadSha` + dedicated non-bypass GitHub App + post-merge re-read |

If an indispensable destination condition cannot be enforced atomically, the
trusted publisher must refuse the operation before calling `effect.reserve`.

### `OP-EFF-01` — `effect.reserve` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Dispatcher / Trusted Host Publisher → Hub · `host`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · intended effect on `(workId, attempt, effectKind, idempotencyKey)`
- **Permission:** Enrolled `dispatcher` credential + Layer 1 `RFC 9421` + current `recoveryEpoch` + live `leaseId` + current `grantRevision` (+ live `ownerLeaseId` when acting on an owner duty)
- **Preconditions:** Host already rechecked authority binding (`OP-ID-11`), policy, source claims, target revision and all write-gating facts at their sources. Supplies `workId`, `attempt`, `leaseId`, `grantRevision`, `expectedEvidenceRevision`, `effectKind`, `idempotencyKey`, and closed `target` binding (including `patchDigest` for `git.push`). May run **in parallel** with `OP-HOST-07` (`work.result`) bound to `(attempt, patchDigest)` (`D4`).
- **State transition / Durable decision point:** In one work-partition transaction: verify `authorityGeneration`, `grantRevision` enabled locally, live `leaseId`, no active stop/hold, `evidenceRevision === expectedEvidenceRevision`, and no interfering reservation or unresolved `possibly-started`/`possibly-sent` effect on the real source branch (`(forgeId, sourceRepoId, branch)`) or shared tracker item. Atomically creates `reservationId` (bounded expiry, default 60s) bound to the canonical `effectDigest`. Exact repeat under same `idempotencyKey` and digest returns the existing `reservationId`; changed content fails with `409 key-reused`.
- **Allowed effects:** Reserves exclusivity against rival Jig writers. **Grants no permission to launch or send.**
- **Transport / Route & Proof:** `POST /v1/effect/reserve` on `host` · Dedicated non-blocking lane; Layer 1 `RFC 9421`; hub-signed reply (`effect.reserved` or `effect.refused`)
- **Limits, Timeouts & Retries:** Body max 64 KiB; 5s deadline; safe idempotent retry with same `idempotencyKey` and fresh `RFC 9421` nonce
- **Coded failure modes:** `invalid-request`, `signature-invalid`, `signature-expired`, `nonce-reused`, `credential-revoked`, `outside-scope`, `owner-ineligible`, `grant-stale`, `authority-unverified`, `effect-forbidden`, `stale-revision`, `stale-generation`, `stale-recovery-epoch`, `lease-lost`, `exclusivity-held`, `work-stopped`, `budget-exhausted`, `key-reused`, `quarantine-active`, `recovery-paused`, `hub-busy`, `internal-defect`

### `OP-EFF-02` — `effect.consume` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Dispatcher / Trusted Host Publisher → Hub · `host`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · reserved `(reservationId, invocationId)`
- **Permission:** Same enrolled `dispatcher` + `(hostId, incarnation)` that created `reservationId` + Layer 1 `RFC 9421` + current `recoveryEpoch` + live `leaseId` + matching `grantRevision`
- **Preconditions:** `reservationId` is still in `reserved` state and unexpired; `invocationId` is a fresh random 128-bit lowercase-hex identifier bound to this single local handoff attempt; automatic transport retries must be disabled on this call
- **State transition / Durable decision point:** **Irrevocable admission commit.**
  1. Append versioned transition (`effect-consumed`, `possibly-started` for `launch` or `possibly-sent` for writes/merges, `reservationId`, `invocationId`, `incarnation`, branch/item exclusivity lock) to the **independent write-ahead recovery log** and wait for durable acknowledgement.
  2. In one atomic work-partition transaction: recheck `reservationId` still `reserved`, `authorityGeneration`, live `leaseId`, `grantRevision` enabled in work partition, no stop/hold, `evidenceRevision` unchanged, and branch/item exclusivity intact; mark reservation consumed once as `possibly-started` or `possibly-sent`; commit local state and recovery sequence.
  3. Only after step 2 commits, sign and return `effect.admitted` containing one-use admission receipt bound to `(instanceId, reservationId, invocationId, effectKind, effectDigest, hostId, incarnation, authorityGeneration, grantRevision, receiptExpiresAtMs)` where `receiptExpiresAtMs = min(leaseExpiresAtMs, evidenceDeadlineAtMs)`.
  A stop or revocation winning before step 2 returns `effect.refused` and admits nothing. Replay of an already-consumed `reservationId` never returns usable admission—it fails with `409 already-consumed`.
- **Allowed effects:** The trusted host adapter may execute the handoff **at most once**, strictly in the **original invocation** that received the authenticated `effect.admitted` reply, only after checking binding, `now < receiptExpiresAtMs`, monotonic clock sanity (no observed suspend/clock jump), current prerequisites and known cancellations, and **durably marking `invocationId` used locally** before invoking the process runtime or remote transport (with automatic retries disabled). On lost reply, host must not hand off and must call `OP-EFF-03` (`effect.status`) and `OP-EFF-04` (`effect.reconcile`).
- **Transport / Route & Proof:** `POST /v1/effect/consume` on `host` · Dedicated non-blocking lane; Layer 1 `RFC 9421`; hub-signed reply (`effect.admitted` or `effect.refused`)
- **Limits, Timeouts & Retries:** Body max 16 KiB; 5s deadline; **zero automatic retries** (on timeout or lost reply, query `OP-EFF-03` only)
- **Coded failure modes:** `invalid-request`, `signature-invalid`, `signature-expired`, `nonce-reused`, `credential-revoked`, `outside-scope`, `owner-ineligible`, `grant-stale`, `authority-unverified`, `effect-forbidden`, `stale-revision`, `stale-generation`, `stale-recovery-epoch`, `lease-lost`, `exclusivity-held`, `already-consumed`, `work-stopped`, `quarantine-active`, `recovery-paused`, `hub-busy`, `deadline-passed`, `internal-defect`

### `OP-EFF-03` — `effect.status` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Dispatcher / Trusted Host Publisher → Hub · `host`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · `reservationId` (or `idempotencyKey`)
- **Permission:** Enrolled `dispatcher` credential owning the reservation (or hub admin) + Layer 1 `RFC 9421` + current `recoveryEpoch`
- **Preconditions:** Valid `reservationId`
- **State transition / Durable decision point:** Read-only lookup returning `reservationId`, `invocationId` (nullable), `effectKind`, `state` (`reserved | possibly-started | possibly-sent | confirmed-applied | confirmed-absent | refused | escalated`), `admittedIncarnation` (nullable), `admittedAtMs` (nullable), `exclusivityHeld` (`boolean`), and `reconciledAtMs` (nullable). Never returns a signed admission receipt.
- **Allowed effects:** Strictly diagnostic / reconciliation input. **Never reconstructs permission to launch or send from status.**
- **Transport / Route & Proof:** `POST /v1/effect/status` on `host` · Layer 1 `RFC 9421`; hub-signed reply
- **Limits, Timeouts & Retries:** Body max 8 KiB; 2s deadline; safe idempotent retry; allowed even during `quarantine-active`
- **Coded failure modes:** `invalid-request`, `signature-invalid`, `signature-expired`, `nonce-reused`, `credential-revoked`, `outside-scope`, `not-found`, `stale-recovery-epoch`, `recovery-paused`, `internal-defect`

### `OP-EFF-04` — `effect.reconcile` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Dispatcher / Trusted Host Publisher (or Hub Operator) → Hub · `host` (or server admin CLI for human escalation)
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · unresolved `possibly-started` or `possibly-sent` `(reservationId, invocationId)`
- **Permission:** Enrolled `dispatcher` owning `(workId, attempt)` (or authenticated human operator for escalated resolution) + Layer 1 `RFC 9421` + current `recoveryEpoch`
- **Preconditions (`D2` binding proof rules):** Hub accepts reconciliation and releases branch/item exclusivity **only** under one of three closed `resolution` proofs:
  1. `confirmed-applied`: verifiable source/runtime evidence proving the exact intended effect landed (e.g., `newHeadSha` matching `patchDigest` on forge, created comment/PR ID, confirmed merge commit, or confirmed worker process ID/exit record).
  2. `confirmed-absent` (automatic clear): requires **both** sender-impossibility proof and absence confirmation:
     - **Sender-impossibility proof (either (a) or (b)):**
       - **(a) Signed local-burn attestation on same `incarnation`:** host-signed Ed25519 statement over `(instanceId, reservationId, invocationId, incarnation, burnedAtMs, "local-burn-unused")` proving `invocationId` was durably tombstoned unused in the host's local admission journal before any handoff could occur, or
       - **(b) New host `incarnation`:** caller's authenticated Layer 1 `X-Jig-Incarnation` differs from `admittedIncarnation` (proving the prior process incarnation exited and cannot hold an in-flight handoff, paired with local crash reconciliation).
     - **plus runtime/source absence confirmation:** fresh runtime process-table/workspace check (for `launch`) or fresh source read confirming the intended push/comment/tracker/merge did not land (with `checkedAtMs >= admittedAtMs` and observed source state such as unchanged `observedHeadSha`).
  3. `operator-resolved`: explicit authenticated human operator decision (via server admin CLI or human-attested resolution) after investigating an `escalated` effect.
  Any call lacking valid proof fails with `409 reconciliation-proof-invalid`, keeps branch/item exclusivity held **even past lease expiry**, and transitions the effect to `escalated` raising a human need.
- **State transition / Durable decision point:** Write-ahead recovery log append, then atomic work-partition commit updating effect state (`confirmed-applied | confirmed-absent | escalated`), releasing branch/item exclusivity only on `confirmed-applied`, `confirmed-absent`, or `operator-resolved`, and incrementing `evaluationGeneration`
- **Allowed effects:** Releases exclusivity safely so work can advance or be reassigned; a late result from an earlier superseded attempt can inform reconciliation but never settles a later attempt
- **Transport / Route & Proof:** `POST /v1/effect/reconcile` on `host` (allowed during `quarantine-active`) · Layer 1 `RFC 9421` + inner Ed25519 `localBurnAttestation` when using path (a); hub-signed reply (`effect.reconciled`)
- **Limits, Timeouts & Retries:** Body max 64 KiB; 5s deadline; idempotent by `(reservationId, invocationId, idempotencyKey)`
- **Coded failure modes:** `invalid-request`, `signature-invalid`, `signature-expired`, `nonce-reused`, `credential-revoked`, `outside-scope`, `not-found`, `stale-recovery-epoch`, `reconciliation-proof-invalid`, `key-reused`, `recovery-paused`, `hub-busy`, `internal-defect`

### `OP-EFF-05` — `merge.delegate` (`v: 1`)

- **Disposition / Scope:** `replaced` (admission via `OP-EFF-01`/`OP-EFF-02`, retaining `ADR-0030` rules) · `cutover`
- **Owner:** `dispatcher` / `hub`
- **Sender → Recipient / Audience:** Trusted Host Publisher → Hub (`effect.*` `pr.merge`) → Dedicated GitHub Merge App · `host` + `outbound`
- **Hub instance / Subject:** `(forgeId, repoId, pullId, certifiedHeadSha)` under `ADR-0030`
- **Permission:** Only the dispatcher may issue delegated merge (`ownerEligible` or explicitly merge-enabled host); dedicated repository-scoped GitHub App (`Contents: write`, `Pull requests: write`, `Checks: read`, zero ruleset bypass); no active `$JIG_HOME/merge.pause`
- **Preconditions:** Fresh default-branch merge policy (`mode: "merge"`), every required check and AI reviewer green on `certifiedHeadSha`, zero unresolved threads, no hold/HITL/excluded labels or protected paths, and **every admission fact read within the preceding 60 seconds** (`now - evidenceCheckedAtMs <= 60000`)
- **State transition / Durable decision point:**
  1. Reserve (`OP-EFF-01`) and consume (`OP-EFF-02`) with `effectKind: "pr.merge"`, recording `possibly-sent` in hub recovery log and local merge journal.
  2. Issue GitHub merge mutation pinning `sha: certifiedHeadSha` under the dedicated Merge App (`ADR-0021` governed transport, automatic retries disabled).
  3. Execute mandatory post-merge PR re-read to verify merge destination and `certifiedHeadSha`; on mismatch or missing answer, write `$JIG_HOME/merge.pause`, keep unfinished journal fence active, raise human need and call `OP-EFF-04` (`escalated`). Never auto-revert.
- **Allowed effects:** Merges eligible certified head once; triggers normal post-merge follow-up (`OP-WORK-06`)
- **Transport / Route & Proof:** `effect.*` (`host`) + governed GitHub App HTTPS (`ADR-0021`)
- **Limits, Timeouts & Retries:** 60s evidence race boundary; max 3 attempts total per `DelegatedMerge/Journal.lean`; zero inline retry on uncertain send
- **Coded failure modes:** `effect-forbidden`, `stale-revision`, `exclusivity-held`, `authority-unverified`, `dependency-unavailable`, `deadline-passed`

### `OP-EFF-06` — `authority.transfer` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Repository Owner / Operator + Old Hub → Protected Mode Registry → New Hub · `local` + `outbound`
- **Hub instance / Subject:** One or more `(forgeId, repoId)` or `(trackerInstanceId, trackerNamespace)` authority bindings
- **Permission:** Repository/tracker owner + hub server administrators on old and new instances
- **Preconditions:** Ordered drained transfer protocol:
  1. Close admissions in old hub's work partition (persisted across restarts).
  2. Drain active attempts and reconcile **every** `possibly-started` / `possibly-sent` effect (`OP-EFF-04`).
  3. Fence previous publishers at the forge and tracker (revoke/disable old automation credentials).
  4. Advance protected append-only mode registry to `(newInstanceId, authorityGeneration + 1)` (or explicit `unmanaged` removal at `authorityGeneration + 1`).
  5. New hub verifies all required bindings and generations (`OP-ID-11`) before enabling work.
- **State transition / Durable decision point:** Registry compare-and-swap advancing `authorityGeneration` after verified drain and fence; any unreachable writer whose exclusion cannot be proved keeps work paused
- **Allowed effects:** Transfers exclusive coordination authority cleanly (or restores local unmanaged publication) without split-brain writers
- **Transport / Route & Proof:** Server admin CLI + protected append-only forge/tracker registry
- **Limits, Timeouts & Retries:** No time-based shortcut; elapsed time never proves writer exclusion
- **Coded failure modes:** `exclusivity-held`, `authority-unverified`, `stale-generation`, `recovery-paused`

### `OP-EFF-07` — `grant.propagate` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Hub Directory Partition → Work/Repo/Host Partitions & Active Feeds · internal + `host`/`feed`/`auth`
- **Hub instance / Subject:** Authenticated `instanceId` · viewer or host `grantRevision`
- **Permission:** Hub directory policy authority (triggered by admin grant edit, revocation `OP-ID-09`, or live permission re-verification)
- **Preconditions:** Strict directional ordering (`hub-interfaces.md § Changing access across partitions`):
  - **Narrowing / Revocation:** (1) append write-ahead authorization ledger, (2) block new admissions in directory and reject affected credentials/watches, (3) close held polls and recheck scope before releasing any reply, (4) disable old `grantRevision` and affected leases in every affected partition, (5) confirm revocation in directory, (6) emit `grant.changed` on host feed and `scopeInvalidation` + `reset: true` on viewer feed.
  - **Enabling / Widening:** (1) approve fresh `grantRevision` in directory, (2) enable `grantRevision` in affected partitions. Reject out-of-order updates.
- **State transition / Durable decision point:** Every work-partition claim, lease renewal and `effect.consume` compares its checked `grantRevision` against the partition's local enabled `grantRevision` in the same transaction; incomplete changes stay closed and resume from durable progress
- **Allowed effects:** Guarantees a stale grant revision can never launch or publish after revocation even if access is later re-granted at a higher revision
- **Transport / Route & Proof:** Internal partition transactions + write-ahead authorization ledger + `host.feed` / `viewer.changes`
- **Limits, Timeouts & Retries:** Resumable from durable progress across restarts; fails closed (`recovery-paused`) on ledger gap
- **Coded failure modes:** `grant-stale`, `outside-scope`, `credential-revoked`, `recovery-paused`

## Boundary 7: Extensions

Cutover preserves existing Slack notifications and the `ADR-0022` Socket Mode
chat bridge (`OP-EXT-01`, `OP-EXT-02`). All other extensions (`OP-EXT-03`–`OP-EXT-14`)
are explicitly deferred past cutover (`D6`).

### `OP-EXT-01` — `chat.slack.notify` (`v: 1`)

- **Disposition / Scope:** `retained` · `cutover`
- **Owner:** `hub` / `dispatcher`
- **Sender → Recipient / Audience:** Hub or Owner Host → Slack Webhook · `outbound`
- **Hub instance / Subject:** Repository notice or parked-decision alert
- **Permission:** Configured Slack webhook secret under `ADR-0021` governed transport
- **Preconditions:** Valid notice occurrence; secrets, diffs and prompts scrubbed
- **State transition / Durable decision point:** Records notice delivery once per occurrence; read-only notification (no authority granted)
- **Allowed effects:** Posts formatted notification to team channel
- **Transport / Route & Proof:** Outbound HTTPS (`ADR-0021`)
- **Limits, Timeouts & Retries:** 5s deadline; governed retry policy; circuit-broken on repeated failures
- **Coded failure modes:** `rate-limited`, `dependency-unavailable`, `deadline-passed`

### `OP-EXT-02` — `chat.slack.action` (`v: 1`)

- **Disposition / Scope:** `retained` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Slack Socket Mode → Hub Chat Bridge → Checked Request · `outbound` (bridge-initiated)
- **Hub instance / Subject:** One interactive click on a posted decision or work action (`ADR-0022`)
- **Permission:** Outbound Socket Mode connection; verifies Slack workspace ID, linked forge login and live repository rights; named bridge-identity exception applies strictly to this bridge
- **Preconditions:** Valid interactive payload matching an open occurrence
- **State transition / Durable decision point:** Submits one checked durable request (`work.retry`/`work.hold`/`work.stop`) or named bridge comment under `ADR-0022`, deduplicated by Slack trigger/interaction ID
- **Allowed effects:** Translates verified person click into one checked request; never impersonates a person directly
- **Transport / Route & Proof:** Outbound Slack Socket Mode WebSocket + internal hub request submission
- **Limits, Timeouts & Retries:** 3s Slack ack budget; idempotent by interaction ID
- **Coded failure modes:** `unauthorized`, `outside-scope`, `stale-revision`, `key-reused`, `work-stopped`

### `OP-EXT-03` — `outbound.webhook.deliver` (`v: 1`)

- **Disposition / Scope:** `new` · `later`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Hub → Administrator-approved External HTTPS Receiver · `outbound`
- **Hub instance / Subject:** Registered `subscriptionId` + deterministic source transition `deliveryId` (e.g., `(forgeId, repoId, pullId, mergeCommitSha)`)
- **Permission:** Admin-approved service identity, fixed HTTPS URL, repo scope, event filter, permitted fields, cost budget and egress policy
- **Preconditions:** Policy rechecked before every send; DNS resolved immediately before connect and bound to connection; rejects loopback, link-local, metadata, unauthorized private addresses and all HTTP redirects; carry `origin`/`cause` chain to suppress loops
- **State transition / Durable decision point:** Pending delivery committed atomically with triggering source change; first send time, `deliveryId` and receipt persisted outside restore set through replay horizon; receiver must deduplicate by `deliveryId` before starting work
- **Allowed effects:** Notifies external service even when dispatchers are offline; grants no access to isolated Jig procedures (`ADR-0032`) or personal credentials
- **Transport / Route & Proof:** Governed HTTPS (`ADR-0021`) signed with hub integration key over `(destination, timestamp, deliveryId, sha256(body))`
- **Limits, Timeouts & Retries:** Body max 256 KiB; 10s deadline; retries only within receiver's deduplication window under same `deliveryId`; missing send history or expired dedup window surfaces uncertain delivery for reconciliation
- **Coded failure modes:** `outside-scope`, `rate-limited`, `dependency-unavailable`, `deadline-passed`, `recovery-paused`

### `OP-EXT-04` — `outbound.webhook.callback` (`v: 1`)

- **Disposition / Scope:** `new` · `later`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** External Receiver → Hub · `webhooks`
- **Hub instance / Subject:** Listener-bound `instanceId` · `(subscriptionId, deliveryId, externalRunId)`
- **Permission:** Distinct per-subscription callback signing key verified over raw bytes before parse; scoped strictly to its own `deliveryId`
- **Preconditions:** Delivery exists and has not reached terminal settlement; monotonic callback sequence
- **State transition / Durable decision point:** Records progress in order and settles delivery once; rechecks tracker facts before any dependent action
- **Allowed effects:** Updates delivery status in Hub/Health; cannot authorize launches or mutate unrelated work
- **Transport / Route & Proof:** `POST /webhooks/callback/:subscriptionId` on `webhooks` listener
- **Limits, Timeouts & Retries:** Body max 64 KiB; 2s deadline; idempotent by `(deliveryId, callbackSeq)`
- **Coded failure modes:** `unauthorized`, `invalid-request`, `outside-scope`, `not-found`, `stale-revision`, `rate-limited`, `payload-too-large`

### `OP-EXT-05` — `slot.pool.acquire` (`v: 1`)

- **Disposition / Scope:** `new` · `later`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Enrolled Dispatcher → Hub (`slot-pools-v1`) · `host`
- **Hub instance / Subject:** `pool:<name>` partition · new 128-bit `slotLeaseId`
- **Permission:** Admin-approved pool membership bound to current enrollment and `incarnation` + Layer 1 `RFC 9421` + current `recoveryEpoch` + repo `grantRevision`
- **Preconditions:** Command sequence `poolCommandSeq` strictly next; capacity checks `T[h] <= S[h]`, total `<= C`, dispatch `<= C - R`. Under managed mode (`ADR-0016` v1.11), **offline starts (`F[h]`/`G[h]`) are superseded and prohibited**; pool capacity grants no work authority.
- **State transition / Durable decision point:** Single-partition conditional write reserving one slot (5-minute lease)
- **Allowed effects:** Reserves capacity before workspace open; cannot authorize process spawn until `OP-EXT-06` and `OP-EFF-02`
- **Transport / Route & Proof:** `POST /v1/slot/acquire` on `host` · Layer 1 `RFC 9421`; hub-signed reply
- **Limits, Timeouts & Retries:** Max 4 pools/host, 500 places/host; 2s deadline; no inline write retry
- **Coded failure modes:** `invalid-request`, `signature-invalid`, `outside-scope`, `grant-stale`, `stale-recovery-epoch`, `quarantine-active`, `hub-busy` (plus typed envelope denials `pool-capacity`, `pool-share`, `worker-reserve`)

### `OP-EXT-06` — `slot.pool.start` (`v: 1`)

- **Disposition / Scope:** `new` · `later`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Enrolled Dispatcher → Hub (`slot-pools-v1`) · `host`
- **Hub instance / Subject:** `pool:<name>` partition · reserved `slotLeaseId`
- **Permission:** Enrolled pool member + Layer 1 `RFC 9421` + current `recoveryEpoch` + current `grantRevision`
- **Preconditions:** Lease live, pool open, not quarantined
- **State transition / Durable decision point:** Switches slot reservation to `possible-start` (remains charged past expiry until proven exit or operator retirement)
- **Allowed effects:** Records capacity occupancy alongside `OP-EFF-02` (`launch`)
- **Transport / Route & Proof:** `POST /v1/slot/start` on `host` · Layer 1 `RFC 9421`; hub-signed reply
- **Limits, Timeouts & Retries:** 2s deadline; zero inline retry (read back via `OP-EXT-07` sync on lost reply)
- **Coded failure modes:** `invalid-request`, `signature-invalid`, `outside-scope`, `grant-stale`, `lease-lost`, `quarantine-active`, `stale-recovery-epoch`

### `OP-EXT-07` — `slot.pool.renew-end-sync` (`v: 1`)

- **Disposition / Scope:** `new` · `later`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Enrolled Dispatcher → Hub (`slot-pools-v1`) · `host`
- **Hub instance / Subject:** `pool:<name>` partition · up to 500 `slotLeaseId`s
- **Permission:** Enrolled pool member + Layer 1 `RFC 9421` + current `recoveryEpoch`
- **Preconditions:** Ordered per-pool `poolCommandSeq` for mutations (`sync` read-only form takes no sequence)
- **State transition / Durable decision point:** Batch renews live holds, ends proven-exited holds, or replaces full host slot inventory on reconnect/restore recovery
- **Allowed effects:** Maintains accurate shared-pool occupancy without dropping uncertain starts
- **Transport / Route & Proof:** `POST /v1/slot/renew`, `POST /v1/slot/end`, `POST /v1/slot/sync` on `host` · Layer 1 `RFC 9421`; hub-signed reply
- **Limits, Timeouts & Retries:** Max 500 IDs/call, 1 MiB body; 2s deadline
- **Coded failure modes:** `invalid-request`, `signature-invalid`, `outside-scope`, `stale-recovery-epoch`, `quarantine-active`, `hub-busy`

### `OP-EXT-08` — `auth.login.start` (`v: 1`)

- **Disposition / Scope:** `new` · `later`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Browser → Hub (`auth` listener) → GitHub OAuth / OIDC IdP · `auth`
- **Hub instance / Subject:** Listener-bound `instanceId` · short-lived `hub_auth_flows` row (10-minute expiry)
- **Permission:** Unauthenticated rate-limited flow route on `auth` listener (`auth.public_url` must be `https://`)
- **Preconditions:** Validated same-origin `returnTo` path; front identity headers strictly ignored
- **State transition / Durable decision point:** Persists flow row (hashed `flowId`, `state`, `nonce`, AES-GCM-sealed `PKCE` verifier), sets `__Host-jig_flow` cookie and redirects to provider
- **Allowed effects:** Starts browser human sign-in flow
- **Transport / Route & Proof:** `GET /auth/login` on `auth` listener · TLS + `__Host-jig_flow` cookie
- **Limits, Timeouts & Retries:** Rate-limited per client address; 10-minute flow expiry
- **Coded failure modes:** `invalid-request`, `rate-limited`, `recovery-paused`, `internal-defect`

### `OP-EXT-09` — `auth.login.callback` (`v: 1`)

- **Disposition / Scope:** `new` · `later`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** IdP Redirect → Browser → Hub (`auth` listener) · `auth`
- **Hub instance / Subject:** Listener-bound `instanceId` · `hub_auth_flows` → `hub_verified_identities` + `hub_human_sessions`
- **Permission:** Valid `__Host-jig_flow` cookie + matching `state`, `PKCE` verifier (and OIDC `nonce`)
- **Preconditions:** Viewer not fenced in `hub_viewer_revocations`
- **State transition / Durable decision point:** Atomically deletes flow row before calling `completeFlow`; exchanges code via `OutboundPort.idpRequest` (`ADR-0021`), discards upstream user access token immediately, verifies immutable viewer key (`github:<id>` or `oidc:<sha256(iss\0sub)>`) and live repo permissions, revokes any prior session cookie (anti-fixation), mints fresh 256-bit `__Host-jig_session` cookie
- **Allowed effects:** Establishes authenticated browser session with dynamic `grantRevision` and `grantExpiresAtMs`
- **Transport / Route & Proof:** `GET /auth/callback` on `auth` listener
- **Limits, Timeouts & Retries:** Single-use callback (replays fail closed); 10s deadline including IdP exchange
- **Coded failure modes:** `unauthorized`, `outside-scope`, `dependency-unavailable`, `rate-limited`, `recovery-paused`, `internal-defect`

### `OP-EXT-10` — `auth.session.manage` (`v: 1`)

- **Disposition / Scope:** `new` · `later`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Browser → Hub (`auth` listener) · `auth`
- **Hub instance / Subject:** Authenticated viewer's active sessions and owned hosts
- **Permission:** Valid `__Host-jig_session` cookie (+ `Origin` and `X-Jig-Csrf` synchronizer token on every `POST`)
- **Preconditions:** Active unrevoked session; `POST /auth/hosts/revoke` targets only hosts where `host.ownerViewer === session.viewer`
- **State transition / Durable decision point:** Reads `/auth/me`, revokes current or all sessions (`/auth/logout`, `/auth/logout-all`), or revokes an owned host (write-ahead authorization ledger + `OP-EFF-07`)
- **Allowed effects:** Ends browser sessions or revokes contributor's own workstation immediately
- **Transport / Route & Proof:** `GET /auth/me`, `POST /auth/logout`, `POST /auth/logout-all`, `POST /auth/hosts/revoke` on `auth` listener
- **Limits, Timeouts & Retries:** Body max 16 KiB; 2s deadline
- **Coded failure modes:** `unauthorized`, `csrf-failed`, `outside-scope`, `not-found`, `recovery-paused`, `internal-defect`

### `OP-EXT-11` — `auth.self-enroll` (`v: 1`)

- **Disposition / Scope:** `new` · `later`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Authenticated Contributor Browser → Hub (`auth` listener) · `auth`
- **Hub instance / Subject:** Pending `joinId` started via `OP-ID-02`
- **Permission:** Active `__Host-jig_session` + `Origin`/`X-Jig-Csrf` + `enrollment.self_enroll.enabled: true` + fresh live forge `write`/`admin` verification on every requested repository
- **Preconditions:** Contributor types 8-char `joinCode` (never pre-filled from query), inspects and confirms **both** host `signingPublicKey` and `encryptionPublicKey` fingerprints + pinned hub fingerprint, and respects atomic `max_hosts_per_viewer` and `max_hosts` caps
- **State transition / Durable decision point:** Signs `JoinGrant` with `ownerViewer`, `enrollmentMode: "self"`, `ownerEligible: false` and single-use `redeemChallenge`; `OP-ID-05` (`join.redeem`) re-runs fresh live write-permission and cap checks atomically under current `recoveryEpoch`
- **Allowed effects:** Enrolls contributor workstation with `ownerEligible: false` and `fleetScope: "owned"`
- **Transport / Route & Proof:** `GET /auth/enroll`, `POST /auth/enroll/approve`, `POST /auth/enroll/deny` on `auth` listener
- **Limits, Timeouts & Retries:** 5-failure lockout, 10-minute expiry
- **Coded failure modes:** `unauthorized`, `csrf-failed`, `outside-scope`, `host-conflict`, `not-found`, `rate-limited`, `recovery-paused`, `internal-defect`

### `OP-EXT-12` — `inbox.post` (`v: 1`)

- **Disposition / Scope:** `new` · `later`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Viewer, CLI or Enrolled Host → Hub · `feed`, `auth` or `host`
- **Hub instance / Subject:** Context-only message addressed to an issue, pull request or attempt
- **Permission:** Caller holds write-context permission within authorized scope
- **Preconditions:** Bounded plain text (max 8 KiB); `idempotencyKey`
- **State transition / Durable decision point:** Stores context message scoped to authorized recipients; **never** triggers retry, authorizes a write, answers a parked decision or alters eligibility (`ADR-0014` v1.3)
- **Allowed effects:** Advisory context visible only to authorized recipients
- **Transport / Route & Proof:** `POST /feed/inbox` (`feed`/`auth`) or `POST /v1/inbox` (`host`, Layer 1 `RFC 9421`)
- **Limits, Timeouts & Retries:** Body max 16 KiB; 2s deadline; idempotent by `idempotencyKey`
- **Coded failure modes:** `invalid-request`, `unauthorized`, `csrf-failed`, `outside-scope`, `key-reused`, `payload-too-large`, `rate-limited`

### `OP-EXT-13` — `inbox.list` (`v: 1`)

- **Disposition / Scope:** `new` · `later`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Viewer, CLI or Enrolled Host → Hub · `feed`, `auth` or `host`
- **Hub instance / Subject:** Scoped inbox messages for an issue, pull request or attempt
- **Permission:** Caller's current grant covers the target
- **Preconditions:** Bounded `limit` (`1..100`) and optional `pageCursor`
- **State transition / Durable decision point:** Read-only query returning sanitized context messages tagged as untrusted data
- **Allowed effects:** Display/context read only; reading inbox text never confers authority
- **Transport / Route & Proof:** `POST /feed/inbox/list` (`feed`/`auth`) or `POST /v1/inbox/list` (`host`, Layer 1 `RFC 9421`)
- **Limits, Timeouts & Retries:** Response max 512 KiB; 2s deadline
- **Coded failure modes:** `invalid-request`, `unauthorized`, `outside-scope`, `grant-stale`, `rate-limited`

### `OP-EXT-14` — `analytics.export` (`v: 1`)

- **Disposition / Scope:** `new` · `later`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Viewer or CLI → Hub · `feed` or `auth`
- **Hub instance / Subject:** Authorized analytics comparison window or paged JSONL export
- **Permission:** Active viewer grant applied **before** joins, totals, filter choices, charts and export; excludes credentials, local paths, prompts, diffs and comment bodies
- **Preconditions:** Export pins an immutable `revisionSetId`, fixed `observationCutoffAtMs` and `grantRevision`
- **State transition / Durable decision point:** Serves pages against the pinned revision set and rechecks `grantRevision` on every page; cancels immediately (`403 grant-stale` or `409 stale-revision`) if the grant narrows/revokes or any contributing row is pruned/corrected mid-export
- **Allowed effects:** Returns versioned comparison tables or paged JSONL download with definitions, units, window, coverage and source revisions
- **Transport / Route & Proof:** `POST /feed/analytics/query` and `POST /feed/analytics/export` on `feed`/`auth`
- **Limits, Timeouts & Retries:** Bounded page size (max 1000 rows/page, 2 MiB); 10s deadline; dedicated non-critical lane behind live renewals and webhooks
- **Coded failure modes:** `invalid-request`, `unauthorized`, `outside-scope`, `grant-stale`, `stale-revision`, `rate-limited`, `hub-busy`, `internal-defect`
