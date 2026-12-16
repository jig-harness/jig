# Operation catalog: Hub, dispatcher, harness and worker

Detailed specifications for Boundaries 4 and 5, including paged host resync,
crash-recovery held-state inspection, explicit offer decline, stop propagation,
every surviving owner-lease duty, and the complete local harness/worker
contract where `leaseId` is never passed to the worker. See
[catalog.md](catalog.md) for the master index and surviving tick-action parity
mapping.

## Boundary 4: Hub and dispatcher

All network operations in Boundary 4 run on the private `host` listener under
Layer 1 `RFC 9421` Ed25519 request signatures, `X-Jig-Recovery-Epoch` and
hub-signed replies ([README.md § Layer 1](README.md#layer-1-transport-and-authentication-context-rfc-9421-headers)).

### `OP-HOST-01` — `host.feed` (`v: 1`)

- **Disposition / Scope:** `replaced` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Hub → Enrolled Dispatcher (via 30-second HTTPS long poll) · `host`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · host's authorized scope subscription from `fromCursor`
- **Permission:** Enrolled `dispatcher` credential + Layer 1 `RFC 9421` + active `incarnation` + current `recoveryEpoch` + current `grantRevision`
- **Preconditions:** Caller sends `host.feed` (`fromCursor`, `holdMs` in `0..30000`, optional piggybacked `ackCursor` + `ackStreamSeq` when within 10s ack deadline, optional piggybacked `hostStatus` sample)
- **State transition / Durable decision point:** Holds up to 30s and answers immediately with `host.batch` carrying `fromCursor`, `cursor`, `streamSeq`, `grantRevision`, optional `reset: true` + `resetReason` (`cursor-expired | grant-changed | hub-restored`), and `events[]` where each event is one of seven closed kinds:
  - `pr.changed` (`forgeId`, `repoId`, `pullId`, `evidenceRevision`, `fields[]`)
  - `tracker.changed` (`trackerInstanceId`, `trackerNamespace`, `issueId`, `evidenceRevision`, `fields[]`)
  - `work.offered` (`offerId`, `workId`, `repo`, `actionKind`, `evidenceRevision`, `evaluationGeneration`, `grantRevision`, `offerExpiresAtMs`, optional pinned `contextBundles[]`, optional logical `requiredConnectors[]`)
  - `duty.offered` (`offerId`, `workId`, `repo`, `dutyKind`, `ownerGeneration`, `evidenceRevision`, `evaluationGeneration`, `grantRevision`, `offerExpiresAtMs`, optional pinned `contextBundles[]`, optional logical `requiredConnectors[]`)
  - `work.stopped` (`workId`, `attempt` nullable, `reason`: `stop | hold | superseded`, `evidenceRevision`, `stoppedAtMs`)
  - `grant.changed` (`grantRevision`, `grantExpiresAtMs`, `removedRepositories[]`, `removedQueues[]`, `ownerEligible`)
  - `repo.default-branch-moved` (`forgeId`, `repoId`, `defaultBranch`, `previousCommitSha`, `newCommitSha`, `evidenceRevision`) — triggers `OP-ID-10` (`policy.sync`) on the owner host
- **Allowed effects:** Dispatcher durably fsyncs received events locally **before** sending `OP-HOST-02` (`host.ack`) or advancing its cursor; immediately reopens the long poll. On `reset: true` or `410 cursor-expired`, runs `OP-HOST-19` (`host.resync`). On `work.stopped`, immediately cancels any matching local worker via `OP-WORK-10` (`worker.cancel`). Offers grant no execution authority until `OP-HOST-04` (`work.claim`) and `OP-EFF-02` (`effect.consume`).
- **Transport / Route & Proof:** `POST /v1/feed` on `host` · 30s hold under 40s HTTP deadline; Layer 1 `RFC 9421`; hub-signed reply
- **Limits, Timeouts & Retries:** Max 200 events/batch, max 1 MiB; normal empty reply is `200` success; full-jitter exponential backoff (`15s` base, `300s` cap) on transport error
- **Coded failure modes:** `invalid-request`, `invalid-cursor`, `signature-invalid`, `signature-expired`, `nonce-reused`, `credential-revoked`, `credential-suspended`, `instance-mismatch`, `stale-recovery-epoch`, `incarnation-fenced`, `grant-stale`, `cursor-expired`, `quarantine-active`, `recovery-paused`, `hub-busy`, `rate-limited`, `deadline-passed`, `internal-defect`

### `OP-HOST-02` — `host.ack` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Enrolled Dispatcher → Hub · `host`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · host feed `ackCursor` / `ackStreamSeq`
- **Permission:** Enrolled `dispatcher` credential + Layer 1 `RFC 9421` + active `incarnation` + current `recoveryEpoch`
- **Preconditions:** Dispatcher has durably fsynced received `host.batch` items to its local journal; sent explicitly on the dedicated non-blocking lane (or piggybacked on the next `OP-HOST-01` poll within the 10-second ack deadline)
- **State transition / Durable decision point:** Advances host's persisted feed checkpoint in host partition (`ackStreamSeq` monotonic); older cursors are idempotent no-ops; returns `host.acked` (`ackStreamSeq`, `serverAtMs`)
- **Allowed effects:** Allows hub to track host lag accurately and prune acknowledged delivery markers; never acknowledges an unvalidated message
- **Transport / Route & Proof:** `POST /v1/ack` on `host` (or piggybacked on `POST /v1/feed`) · Layer 1 `RFC 9421`; hub-signed reply
- **Limits, Timeouts & Retries:** Body max 16 KiB; 2s deadline; dedicated non-blocking lane independent of held polls; safe idempotent retry with fresh `RFC 9421` nonce
- **Coded failure modes:** `invalid-request`, `invalid-cursor`, `signature-invalid`, `signature-expired`, `nonce-reused`, `credential-revoked`, `stale-recovery-epoch`, `incarnation-fenced`, `recovery-paused`, `hub-busy`, `internal-defect`

### `OP-HOST-03` — `host.status` (`v: 1`)

- **Disposition / Scope:** `replaced` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Enrolled Dispatcher → Hub · `host`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · `(hostId, incarnation)` resource telemetry at `hostSampleSeq`
- **Permission:** Enrolled `dispatcher` credential + Layer 1 `RFC 9421` + active `incarnation` + current `recoveryEpoch`
- **Preconditions:** `hostSampleSeq` strictly increasing per `(hostId, incarnation)`; reports `freeSlots`, `running[]` (`{ workId, attempt, stage }`), optional `accountWalls[]` (`{ accountAlias, vendor, status, resetAtMs }`, sanitized—never credentials or personal profiles per `ADR-0028`), `observedAtMs`
- **State transition / Durable decision point:** Replaces older samples in host partition (stale `hostSampleSeq` rejected with `409 stale-revision`); returns `host.status.acked`; if `freeSlots > 0`, triggers work-partition offer selection for eligible work in host's scope
- **Allowed effects:** Informs hub scheduler and Health view (`fleet` tier); delayed reports never overwrite newer source facts or reopen closed work
- **Transport / Route & Proof:** `POST /v1/status` on `host` (or attached to routine `OP-HOST-01` poll) · Layer 1 `RFC 9421`; hub-signed reply
- **Limits, Timeouts & Retries:** Body max 128 KiB (max 500 running entries, max 64 accountWalls); 2s deadline; safe idempotent retry by Layer 2 `id`
- **Coded failure modes:** `invalid-request`, `signature-invalid`, `signature-expired`, `nonce-reused`, `credential-revoked`, `stale-recovery-epoch`, `incarnation-fenced`, `stale-revision`, `rate-limited`, `recovery-paused`, `hub-busy`, `internal-defect`

### `OP-HOST-04` — `work.claim` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Enrolled Dispatcher → Hub · `host`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · offered `(workId, offerId, evaluationGeneration, expectedEvidenceRevision)`
- **Permission:** Enrolled `dispatcher` credential + `workId` in `HostScope` + `offerId` bound to this `(hostId, incarnation, grantRevision)` (and live `ownerLeaseId` + `ownerGeneration` if claiming an owner duty)
- **Preconditions:** Host verified tested harness+plugin compatibility (`OP-WORK-01`), local policy, routing choice (`agent-routing.md`), provider account availability, workspace safety and local slot reservation; supplies `idempotencyKey`, `workId`, `offerId`, `evaluationGeneration`, `expectedEvidenceRevision`, `grantRevision` (plus `ownerLeaseId` and `ownerGeneration` for owner duties)
- **State transition / Durable decision point:** Under serialized work-partition writer lock:
  1. Verify auth, scope, `grantRevision`, `authorityGeneration` and that no unapplied source-to-work invalidation obligation exists for the target.
  2. **Check `(instanceId, hostId, "work.claim", idempotencyKey)` replay first (before checking `offerId` or `evaluationGeneration` freshness):** different digest → `409 key-reused`; matching digest with live lease → return exact live `work.granted`; matching digest with lapsed lease → `409 lease-expired`; matching digest on closed attempt → `409 attempt-closed`.
  3. For a new key: verify `offerId` live and bound to `(hostId, incarnation)`, `evaluationGeneration` current, `evidenceRevision === expectedEvidenceRevision`, no active stop/hold, owner lease valid when applicable, and branch/item exclusivity free.
  4. Append decided grant to external recovery log, commit work partition granting numbered `attempt`, `leaseId`, `snapshotId`, `expiresAtMs` (5-minute lease), and return `work.granted`.
- **Allowed effects:** Authorizes dispatcher to prepare workspace, recheck source facts and call `OP-EFF-01`/`OP-EFF-02` for `launch`. Grants **no** permission to spawn or publish yet. On refusal, host releases local slot reservation immediately.
- **Transport / Route & Proof:** `POST /v1/work/claim` on `host` · Layer 1 `RFC 9421`; hub-signed reply (`work.granted`)
- **Limits, Timeouts & Retries:** Body max 32 KiB; 5s deadline; safe idempotent retry with same `idempotencyKey` and fresh `RFC 9421` nonce
- **Coded failure modes:** `invalid-request`, `signature-invalid`, `signature-expired`, `nonce-reused`, `credential-revoked`, `outside-scope`, `owner-ineligible`, `grant-stale`, `authority-unverified`, `stale-revision`, `stale-generation`, `stale-recovery-epoch`, `incarnation-fenced`, `offer-expired`, `lease-expired`, `attempt-closed`, `exclusivity-held`, `work-stopped`, `budget-exhausted`, `key-reused`, `quarantine-active`, `recovery-paused`, `hub-busy`, `internal-defect`

### `OP-HOST-05` — `lease.renew` (`v: 1`)

- **Disposition / Scope:** `replaced` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Enrolled Dispatcher → Hub · `host`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · batch of active work `workLeases[]` and `ownerLeases[]` (aggregate limit: `workLeases.length + ownerLeases.length <= 200`)
- **Permission:** Enrolled `dispatcher` credential + Layer 1 `RFC 9421` + active `incarnation` + current `recoveryEpoch` + current `grantRevision`
- **Preconditions:** Leases belong to `(hostId, incarnation)`, are unended and have not lapsed past expiry + 60-second drain margin; owner leases additionally require `ownerEligible: true`
- **State transition / Durable decision point:** Extends each eligible lease in its partition (checking local enabled `grantRevision` and active stops in the same transaction) and returns `lease.renewed` with ordered per-lease outcomes: `renewed` (with new `expiresAtMs`), `work-stopped`, `lost`, `outside-scope`, `owner-ineligible`, `grant-stale`, `incarnation-fenced` or `quarantine-active`; one failing entry never invalidates unrelated leases
- **Allowed effects:** Keeps live attempts and owner duties active; a `work-stopped`, `lost`, `grant-stale` or `quarantine-active` (past local lease deadline) outcome instructs dispatcher to cancel running local workers via `OP-WORK-10` and stop further admissions (already-consumed effects remain subject to reconciliation)
- **Transport / Route & Proof:** `POST /v1/lease/renew` on `host` · Dedicated non-blocking lane separate from `OP-HOST-01` polls; Layer 1 `RFC 9421`; hub-signed reply (`lease.renewed`)
- **Limits, Timeouts & Retries:** Aggregate max 200 leases/call (`workLeases + ownerLeases <= 200`), body max 128 KiB; 2s deadline; cadence ~60s on independent timer; safe idempotent retry with fresh `RFC 9421` nonce
- **Coded failure modes:** `invalid-request`, `signature-invalid`, `signature-expired`, `nonce-reused`, `credential-revoked`, `stale-recovery-epoch`, `incarnation-fenced`, `recovery-paused`, `hub-busy`, `internal-defect`

### `OP-HOST-06` — `lease.release` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Enrolled Dispatcher → Hub · `host`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · `(workId, attempt, leaseId)` or `ownerLeaseId`
- **Permission:** Enrolled `dispatcher` holding the lease + Layer 1 `RFC 9421` + active `incarnation`
- **Preconditions:** Local attempt has finished or aborted (dispatcher reports any still-unresolved effects separately via `OP-EFF-04` / `OP-EFF-09`)
- **State transition / Durable decision point:** Under work-partition lock: marks lease released and returns `lease.released` (`status: "released" | "already-released"`, `exclusivityHeld: boolean`). If any `possibly-started`, `running`, `possibly-sent` or `escalated` effect still exists on `(workId, attempt)`, the lease closes while `exclusivityHeld` stays `true` until `OP-EFF-04` settles every effect.
- **Allowed effects:** Frees host claim cleanly; triggers hub re-evaluation only when `exclusivityHeld === false` and work remains open
- **Transport / Route & Proof:** `POST /v1/lease/release` on `host` · Dedicated non-blocking lane; Layer 1 `RFC 9421`; hub-signed reply (`lease.released`)
- **Limits, Timeouts & Retries:** Body max 16 KiB; 2s deadline; idempotent
- **Coded failure modes:** `invalid-request`, `signature-invalid`, `credential-revoked`, `outside-scope`, `stale-recovery-epoch`, `incarnation-fenced`, `not-found`, `recovery-paused`, `hub-busy`, `internal-defect`

### `OP-HOST-07` — `work.result` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Enrolled Dispatcher → Hub · `host`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · `(workId, attempt, evidenceRevision)`
- **Permission:** Enrolled `dispatcher` credential + Layer 1 `RFC 9421` + active `incarnation` + current `recoveryEpoch`
- **Preconditions:** Persisted locally by dispatcher until hub acknowledges. Carries `idempotencyKey`, `workId`, `attempt`, `leaseId`, `evidenceRevision`, `resultKind` (`"proposal" | "terminal"`), `outcome` (`proposed | completed | superseded | failed | stopped | refused | escalated`), `patchDigest` (optional), `artifactDigests[]`, `executionMeta` (`procedure`, `model`, optional `effort`, `exitCode`, `durationMs`, optional `appliedContextBundles[]` `{ bundleId, repoId, commitSha, digest }`, optional `approvedConnectorIds[]`), `usage` (`inputTokens`, `outputTokens`, optional `cachedInputTokens`, optional `estimatedCostMicroUsd`, and structured per-model `tokenBreakdown[]` where each entry carries `{ provider, model, stage?, inputTokens, outputTokens, cacheReadTokens?, cacheWriteTokens?, reasoningTokens?, startedAtMs, endedAtMs, sourceEventId? }` with non-negative integer counts, `endedAtMs >= startedAtMs`, and strict tri-state semantics where `0` means confirmed zero and omitting optional cache/reasoning keys means unreported), `actorAttribution` (`sourceSystem`, `externalActorId`, `principalId`), and optional strictly advisory `learningSignals[]` (max 20 entries of `{ signalId, category: "scaffolding" | "config" | "procedure" | "gate" | "rule", targetRef, summaryDigest, artifactId? }`).
- **State transition / Durable decision point:** Under work-partition writer lock: validate (including `endedAtMs >= startedAtMs` on every `tokenBreakdown[]` entry), append to recovery log, commit result, usage and advisory learning signals once by `(workId, attempt, idempotencyKey)`, and return `work.result.recorded`:
  - `resultKind: "proposal"` records durable proposal `(attempt, patchDigest)` required before `OP-EFF-02` consumes any patch publication, while keeping the attempt open; may run in parallel with `OP-EFF-01` (`effect.reserve`).
  - `resultKind: "terminal"` closes the attempt (unless an unresolved effect still holds exclusivity); once terminal commits, any racing `OP-EFF-02` fails with `409 attempt-closed`. A delayed result from a superseded attempt records historical evidence/usage without settling current work or reopening closed work.
- **Allowed effects:** Advances Work/Health views, captures raw analytics evidence (per-model token/cache metrics, applied scaffolding pins, actor attribution and advisory learning signals) before local pruning, and lets host clear local outbox record on signed ack. Recording `learningSignals[]` grants zero execution authority and triggers no automatic policy or scaffolding mutation.
- **Transport / Route & Proof:** `POST /v1/work/result` on `host` · Dedicated urgent non-blocking lane; Layer 1 `RFC 9421`; hub-signed reply (`work.result.acked`)
- **Limits, Timeouts & Retries:** Body max 256 KiB; 5s deadline; persisted locally and retried with same `idempotencyKey` and fresh `RFC 9421` nonce until signed ack
- **Coded failure modes:** `invalid-request`, `signature-invalid`, `signature-expired`, `nonce-reused`, `credential-revoked`, `outside-scope`, `stale-recovery-epoch`, `incarnation-fenced`, `key-reused`, `attempt-closed`, `not-found`, `payload-too-large`, `recovery-paused`, `hub-busy`, `internal-defect`

### `OP-HOST-08` — `world.read` (`v: 1`)

- **Disposition / Scope:** `retained` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Enrolled Dispatcher → Hub · `host`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · scoped target (`pullRequest`, `issue`, `policy`, `snapshotId`)
- **Permission:** Enrolled `dispatcher` credential covering target's repository/queue + Layer 1 `RFC 9421` + active `incarnation` + current `grantRevision`
- **Preconditions:** Valid target key or `snapshotId`; used when building a local worker snapshot file or answering `OP-WORK-08` (`worker.evidence.refresh`)
- **State transition / Durable decision point:** Read-only lookup from hub partitions returning `world.read.reply` with `evidenceRevision`, `sourceUpdatedAtMs`, `observedAtMs`, `confirmedAtMs`, `grantRevision`, `snapshotDigest` and normalized target facts
- **Allowed effects:** Feeds local worker snapshot file; facts gating a write are still rechecked at the source before `OP-EFF-02`
- **Transport / Route & Proof:** `POST /v1/read` on `host` · Layer 1 `RFC 9421`; hub-signed reply (`world.read.reply`)
- **Limits, Timeouts & Retries:** Response max 1 MiB; p95 target 500 ms; 2s deadline; max 30 read-throughs/minute per host; safe idempotent retry
- **Coded failure modes:** `invalid-request`, `signature-invalid`, `credential-revoked`, `outside-scope`, `grant-stale`, `not-found`, `unknown-target`, `stale-recovery-epoch`, `incarnation-fenced`, `rate-limited`, `recovery-paused`, `hub-busy`, `internal-defect`

### `OP-HOST-09` — `owner.lease.acquire` (`v: 1`)

- **Disposition / Scope:** `replaced` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Owner-eligible Dispatcher → Hub · `host`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · repository `repoId` single-writer [owner lease](../../GLOSSARY.md#owner-lease)
- **Permission:** Enrolled `dispatcher` with `ownerEligible: true` + `repoId` in `HostScope` + active `incarnation` + current `grantRevision`
- **Preconditions:** Not in hub quarantine; repository not held by another live owner host (or previous owner lapsed past 5-minute lease + 60-second drain margin)
- **State transition / Durable decision point:** Under work-partition writer lock: validate, append to recovery log, commit `(ownerLeaseId, repoId, ownerGeneration, expiresAtMs, drainMs: 60000)` to one host, and return `owner.lease.acquired`; contributor hosts (`ownerEligible: false`) always refused with `403 owner-ineligible`
- **Allowed effects:** Enables host to claim owner duties (`OP-HOST-10`–`OP-HOST-16`) and push `OP-ID-10` (`policy.sync`); renewed via `OP-HOST-05`
- **Transport / Route & Proof:** `POST /v1/owner/acquire` on `host` · Layer 1 `RFC 9421`; hub-signed reply (`owner.lease.acquired`)
- **Limits, Timeouts & Retries:** Body max 16 KiB; 2s deadline; safe idempotent retry by `idempotencyKey`
- **Coded failure modes:** `invalid-request`, `signature-invalid`, `credential-revoked`, `outside-scope`, `owner-ineligible`, `grant-stale`, `exclusivity-held`, `stale-recovery-epoch`, `incarnation-fenced`, `quarantine-active`, `recovery-paused`, `hub-busy`, `internal-defect`

### `OP-HOST-10` — `duty.notice` (`v: 1`)

- **Disposition / Scope:** `replaced` · `cutover`
- **Owner:** `hub` / `dispatcher`
- **Sender → Recipient / Audience:** Hub (`duty.offered` `dutyKind: "notice"`) → Owner Dispatcher → Forge / Slack (`effect.*`) · `host` + `outbound`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · repository `repoId` notice occurrence (`noticeKey`, `occurrenceId`)
- **Permission:** Live `ownerLeaseId` + `ownerGeneration` (`ownerEligible: true`), `work.claim` lease, and `effect.consume` (`forge.write` or Slack outlet)
- **Preconditions:** Hub evaluator identified a due notice (silent host, stalled work, failure ledger alert, linger deadline) from authoritative facts; host verifies notice occurrence has not already settled
- **State transition / Durable decision point:** `OP-HOST-04` (`work.claim`) → `OP-EFF-01` (`effect.reserve`) → `OP-EFF-02` (`effect.consume`, rechecking `ownerLeaseId` + `ownerGeneration`) → trusted publisher emits notice once → **`OP-EFF-04` (`effect.reconcile` `confirmed-applied` or `definite-refusal`)** → `OP-HOST-07` (`work.result` `terminal`) + `OP-HOST-06` (`lease.release`)
- **Allowed effects:** Posts shared repository notice once per occurrence and releases exclusivity cleanly on settlement; non-owner hosts never run this duty
- **Transport / Route & Proof:** `host.feed` + `work.claim` + `effect.*` (`host`) + governed source/Slack write
- **Limits, Timeouts & Retries:** 30s owner-effect deadline; deduplicated by `(repoId, noticeKey, occurrenceId)`
- **Coded failure modes:** Same as `OP-HOST-04`, `OP-EFF-01`, `OP-EFF-02`, `OP-EFF-04`, `OP-EFF-09`

### `OP-HOST-11` — `duty.labels` (`v: 1`)

- **Disposition / Scope:** `replaced` · `cutover`
- **Owner:** `hub` / `dispatcher`
- **Sender → Recipient / Audience:** Hub (`duty.offered` `dutyKind: "labels"`) → Owner Dispatcher → Forge (`effect.*` `forge.write`) · `host` + `outbound`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · `(forgeId, repoId, pullId)` label projection (`plugin/protocol/pr-labels.md`)
- **Permission:** Live `ownerLeaseId` + `ownerGeneration`, claimed duty lease, and `effect.consume` (`forge.write`)
- **Preconditions:** Hub evaluator computed target label projection delta at `evidenceRevision`; host rechecks live PR labels on forge before `effect.consume` (respects `jig:hold`)
- **State transition / Durable decision point:** `work.claim` → `effect.reserve` (`forge.write`, expected label diff) → `effect.consume` (rechecking `ownerLeaseId` + `ownerGeneration`) → trusted publisher applies add/remove labels → **`effect.reconcile` (`confirmed-applied` with observed label set, or `definite-refusal`)** → `work.result (terminal)` + `lease.release`
- **Allowed effects:** Projects status labels (`jig:ready`, `jig:converged`, `jig:driving`, etc.) onto PR without overwriting human command labels
- **Transport / Route & Proof:** `host.feed` + `work.claim` + `effect.*` (`host`) + governed forge API
- **Limits, Timeouts & Retries:** 30s owner-effect deadline; idempotent label delta rechecked on `stale-revision`
- **Coded failure modes:** Same as `OP-HOST-04`, `OP-EFF-01`, `OP-EFF-02`, `OP-EFF-04`, `OP-EFF-09`

### `OP-HOST-12` — `duty.board` (`v: 1`)

- **Disposition / Scope:** `replaced` · `cutover`
- **Owner:** `hub` / `dispatcher`
- **Sender → Recipient / Audience:** Hub (`duty.offered` `dutyKind: "board"`) → Owner Dispatcher → Tracker (`effect.*` `tracker.write`) · `host` + `outbound`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · `(trackerInstanceId, trackerNamespace, issueId)` board state transition (including `pr_open` moves)
- **Permission:** Live `ownerLeaseId` + `ownerGeneration`, claimed duty lease, and `effect.consume` (`tracker.write`)
- **Preconditions:** Hub evaluator computed board projection change from verified PR/work transitions; host verifies live tracker state before `effect.consume`
- **State transition / Durable decision point:** `work.claim` → `effect.reserve` (`tracker.write`) → `effect.consume` (rechecking `ownerLeaseId` + `ownerGeneration`) → trusted publisher updates tracker state/board → **`effect.reconcile` (`confirmed-applied` with observed tracker revision, or `definite-refusal`)** → `work.result (terminal)` + `lease.release`
- **Allowed effects:** Synchronizes tracker item workflow state once under shared item exclusivity
- **Transport / Route & Proof:** `host.feed` + `work.claim` + `effect.*` (`host`) + governed tracker adapter
- **Limits, Timeouts & Retries:** 30s owner-effect deadline; serialized per shared tracker item in hub work partition
- **Coded failure modes:** Same as `OP-HOST-04`, `OP-EFF-01`, `OP-EFF-02`, `OP-EFF-04`, `OP-EFF-09`

### `OP-HOST-13` — `duty.steward` (`v: 1`)

- **Disposition / Scope:** `replaced` · `cutover`
- **Owner:** `hub` / `dispatcher`
- **Sender → Recipient / Audience:** Hub (`duty.offered` `dutyKind: "steward"`) → Owner Dispatcher ↔ Worker (`OP-WORK-07`) → Trusted Publisher (`effect.*`) · `host` + `local`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · repository steward pass & closed steward submission records (`plugin/protocol/steward-records.md`)
- **Permission:** Live `ownerLeaseId` + `ownerGeneration`, `work.claim`, `effect.consume` (`launch`) for steward worker, and separate `effect.consume` (`forge.write` / `tracker.write`) per validated steward submission
- **Preconditions:** Hub scheduled steward pass on trigger (stalled PR, unanswered need, scheduled cadence); worker emits bounded steward records inside `owner.duty.proposed`; dispatcher validates each record against repository policy before reserving effects
- **State transition / Durable decision point:** Launch admitted via `OP-EFF-02` (`launch`) and settled on spawn/exit; each resulting steward action (`rearm`, `redrive`, `rerun-checks`, `resume`, `need`, `facet`, `order`, `settle`, `retry-followup`) individually reserved, consumed (rechecking `ownerLeaseId` + `ownerGeneration`) and settled via `OP-EFF-04` (`confirmed-applied` / `definite-refusal`)
- **Allowed effects:** Executes checked steward interventions under owner-lease fencing
- **Transport / Route & Proof:** `host.feed` + `work.claim` + `effect.*` (`host`) + local worker `stdin`/`stdout`
- **Limits, Timeouts & Retries:** Bounded submission count per `steward-records.md`; each effect carries its own `idempotencyKey`
- **Coded failure modes:** Same as `OP-HOST-04`, `OP-WORK-07`, `OP-EFF-01`–`OP-EFF-09`

### `OP-HOST-14` — `duty.reflection` (`v: 1`)

- **Disposition / Scope:** `replaced` · `cutover`
- **Owner:** `hub` / `dispatcher`
- **Sender → Recipient / Audience:** Hub (`duty.offered` `dutyKind: "reflection"`) → Owner Dispatcher ↔ Worker (`OP-WORK-07`) → Trusted Publisher (`effect.*`) · `host` + `local`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · repository reflection routing and reflection-store records (`plugin/protocol/comment-markers.md`)
- **Permission:** Live `ownerLeaseId` + `ownerGeneration`, `work.claim`, `effect.consume` (`launch` and `tracker.write` / `forge.write`)
- **Preconditions:** Hub detected new reflection events or recurring escalation threshold from completed attempts/reviews
- **State transition / Durable decision point:** Launch admitted via `OP-EFF-02`; reflection record appends or escalation issues admitted via `OP-EFF-02` and settled via `OP-EFF-04` (`confirmed-applied` / `definite-refusal`)
- **Allowed effects:** Routes verified session lessons and escalations into the repository's reflection store once per event
- **Transport / Route & Proof:** `host.feed` + `work.claim` + `effect.*` (`host`) + local worker
- **Limits, Timeouts & Retries:** Bounded by reflection-event schema; idempotent by reflection event ID
- **Coded failure modes:** Same as `OP-HOST-04`, `OP-WORK-07`, `OP-EFF-01`–`OP-EFF-09`

### `OP-HOST-15` — `duty.epic-accept` (`v: 1`)

- **Disposition / Scope:** `replaced` · `cutover`
- **Owner:** `hub` / `dispatcher`
- **Sender → Recipient / Audience:** Hub (`duty.offered` `dutyKind: "epic-accept"`) → Owner Dispatcher ↔ Worker (`OP-WORK-07`) → Trusted Publisher (`effect.*`) · `host` + `local`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · epic tracker item and its explicit deliverable set (`epic-accept-claim`, `epic-acceptance-meta`)
- **Permission:** Live `ownerLeaseId` + `ownerGeneration`, `work.claim`, `effect.consume` (`launch` and `tracker.write`/`forge.write`)
- **Preconditions:** All required epic sub-items/PRs reached acceptance criteria or an `epic-accept-request` marker was observed
- **State transition / Durable decision point:** Launch admitted via `OP-EFF-02` (`launch`); acceptance review record and epic verdict written via `OP-EFF-02` and settled via `OP-EFF-04` (`confirmed-applied` / `definite-refusal`)
- **Allowed effects:** Runs epic acceptance review and records disposition once under owner lease
- **Transport / Route & Proof:** `host.feed` + `work.claim` + `effect.*` (`host`) + local worker
- **Limits, Timeouts & Retries:** Single active acceptance attempt per epic occurrence; idempotent by `(epicId, occurrenceId)`
- **Coded failure modes:** Same as `OP-HOST-04`, `OP-WORK-07`, `OP-EFF-01`–`OP-EFF-09`

### `OP-HOST-16` — `duty.maintenance` (`v: 1`)

- **Disposition / Scope:** `replaced` · `cutover`
- **Owner:** `hub` / `dispatcher`
- **Sender → Recipient / Audience:** Hub Evaluator ↔ Owner Dispatcher · `host`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · surviving discovery-tick duties not covered by `OP-HOST-10`–`OP-HOST-15`
- **Permission:** Hub evaluator computes scheduling holds centrally; executable maintenance duties require `ownerLeaseId` + `ownerGeneration` + `work.claim` + `effect.*`
- **Preconditions & exact mapping of surviving maintenance duties:**
  1. **Priority, overlap and serial holds:** Evaluated deterministically inside the hub's portable core (`evaluationGeneration`-guarded) before emitting `work.offered` (`overlap-aware-admission.md`).
  2. **Follow-up settlement:** Triggered on confirmed merge commit (`OP-SRC-01` / `OP-SRC-03`) → offered as `workKind: "followup"` (`OP-WORK-06`), with post-settlement tracker/epic writes admitted and settled via `OP-EFF-01`–`OP-EFF-04`.
  3. **Progress review:** Scheduled by hub deadline timer → offered as `dutyKind: "progress-review"` to owner host (`OP-WORK-07`).
  4. **Conflict-rate refresh:** Triggered after merges or scheduled interval → offered as `dutyKind: "conflict-rate-refresh"` to owner host (`OP-WORK-07`).
  5. **Red-base checks:** Triggered when default-branch CI turns red → hub evaluator holds affected pickups/rearms and offers `dutyKind: "red-base-check"` to owner host (`OP-WORK-07`) to verify or clear red-base hold.
  6. **Release-tag and final-park observation:** Observed centrally by hub from GitHub tag/release/comment webhooks and reconciliation sweep (`OP-SRC-01`, `OP-SRC-03`), updating follow-up settlement and closing parked occurrences without a host discovery tick.
- **State transition / Durable decision point:** Hub evaluator commits eligibility/holds atomically in work partition at `evaluationGeneration`; host-executed maintenance duties commit via `work.claim` + `effect.*` (`confirmed-applied` / `definite-refusal`) + `work.result`
- **Allowed effects:** Preserves full functional parity with the legacy dispatcher tick while eliminating periodic multi-host discovery scans
- **Transport / Route & Proof:** Internal hub evaluator + `host.feed` / `work.claim` / `effect.*` / `work.result` (`host`)
- **Limits, Timeouts & Retries:** Bounded per duty kind (30s for lightweight writes, attempt lease for worker passes); deduplicated by `(repoId, dutyKind, targetKey, evidenceRevision)`
- **Coded failure modes:** Same as `OP-HOST-04`, `OP-HOST-07`, `OP-EFF-01`–`OP-EFF-09`

### `OP-HOST-17` — `host.gc.candidates` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Enrolled Dispatcher → Hub (polling advisory list) · `host`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · closed, merged or abandoned `workId`s previously claimed by this host
- **Permission:** Enrolled `dispatcher` credential + Layer 1 `RFC 9421` + active `incarnation` + current `recoveryEpoch`
- **Preconditions:** Optional `sinceAtMs` cursor
- **State transition / Durable decision point:** Read-only advisory list (`host.gc.candidates.reply`) from hub work partition; confers **no** authority to delete files blindly
- **Allowed effects:** Dispatcher **alone** verifies process exit, workspace identity, active locks, unsent results and uncommitted local changes before running local garbage collection ([resource-gc.md](../resource-gc.md))
- **Transport / Route & Proof:** `POST /v1/gc/candidates` on `host` · Layer 1 `RFC 9421`; hub-signed reply
- **Limits, Timeouts & Retries:** Max 200 candidates/response; 2s deadline; safe idempotent retry
- **Coded failure modes:** `invalid-request`, `signature-invalid`, `credential-revoked`, `stale-recovery-epoch`, `incarnation-fenced`, `rate-limited`, `recovery-paused`, `internal-defect`

### `OP-HOST-18` — `legacy.retired` (`v: 0`)

- **Disposition / Scope:** `retired` · `cutover`
- **Owner:** `hub` / `dispatcher`
- **Sender → Recipient / Audience:** Legacy timer ticks, bearer-only host clients, offline `OwnerReleaseProof` holders and plugin-cache launchers · `host` / `local`
- **Hub instance / Subject:** Any managed repository or cutover hub instance
- **Permission:** None—permanently prohibited after cutover
- **Preconditions:** Cutover drain completed ([ordering-and-recovery.md § Pending-record cutover migration](ordering-and-recovery.md#pending-record-cutover-migration))
- **State transition / Durable decision point:** Any invocation fails closed (`401 signature-invalid`, `404 not-found`, `403 authority-unverified`, or `426 version-incompatible`)
- **Allowed effects:** Zero side effects; prints upgrade/reinstall or cutover guidance
- **Transport / Route & Proof:** Routes and launchers removed at cutover
- **Limits, Timeouts & Retries:** Never retried
- **Coded failure modes:** `signature-invalid`, `not-found`, `authority-unverified`, `version-incompatible`

### `OP-HOST-19` — `host.resync` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Enrolled Dispatcher ↔ Hub · `host`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · host's full authorized scope snapshot (used on cold start, `410 cursor-expired` or `host.batch` `reset: true`)
- **Permission:** Enrolled `dispatcher` credential + Layer 1 `RFC 9421` + active `incarnation` + current `recoveryEpoch` + current `grantRevision`
- **Preconditions:** Optional `pageCursor` (null on first page) and bounded `limit` (`1..200`)
- **State transition / Durable decision point:** Paged consistent read of active offers, pending targets, active stops and policy digests across the host's authorized scope, returning `host.resync.reply` with `items[]`, `nextPageCursor` (nullable), `complete` (`boolean`), and `completionCursor` (non-null only when `complete === true`, pinned to the snapshot's starting `streamSeq` so no event emitted during paging is missed)
- **Allowed effects:** Rebuilds dispatcher's local pending state cleanly and establishes a valid `fromCursor` for `OP-HOST-01` (`host.feed`)
- **Transport / Route & Proof:** `POST /v1/resync` on `host` · Layer 1 `RFC 9421`; hub-signed reply (`host.resync.reply`)
- **Limits, Timeouts & Retries:** Max 200 items/page, 1 MiB response; 5s deadline; safe idempotent retry; if `grantRevision` changes mid-resync, fails with `403 grant-stale` so host restarts from page 1
- **Coded failure modes:** `invalid-request`, `signature-invalid`, `credential-revoked`, `grant-stale`, `stale-recovery-epoch`, `incarnation-fenced`, `quarantine-active`, `recovery-paused`, `hub-busy`, `internal-defect`

### `OP-HOST-20` — `host.held-state` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Enrolled Dispatcher → Hub · `host`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · all leases, unconsumed reservations and unresolved effects (`possibly-started`, `running`, `possibly-sent`, `escalated`) held by this `hostId` (including fenced prior incarnations)
- **Permission:** Enrolled `dispatcher` credential + Layer 1 `RFC 9421` + active `incarnation` + current `recoveryEpoch`
- **Preconditions:** Called on startup / crash recovery (allowed during `quarantine-active`) and whenever the local admission journal detects uncertain state
- **State transition / Durable decision point:** Read-only lookup across work partition returning `host.held-state.reply` with `workLeases[]`, `ownerLeases[]`, `reservations[]`, and `unresolvedEffects[]` (`reservationId`, `invocationId`, `workId`, `attempt`, `effectKind`, `state`, `admittedIncarnation`, `admittedAtMs`, `exclusivityHeld`)
- **Allowed effects:** Enables a crashed/restarted host to discover and settle every held reservation (`OP-EFF-08`), launch/write effect (`OP-EFF-04`) or uncertain external write (`OP-EFF-09`) so no exclusivity lock is ever orphaned
- **Transport / Route & Proof:** `POST /v1/held-state` on `host` · Layer 1 `RFC 9421`; hub-signed reply
- **Limits, Timeouts & Retries:** Max 500 entries/response, 1 MiB body; 5s deadline; safe idempotent retry; allowed during `quarantine-active`
- **Coded failure modes:** `invalid-request`, `signature-invalid`, `credential-revoked`, `stale-recovery-epoch`, `incarnation-fenced`, `recovery-paused`, `hub-busy`, `internal-defect`

### `OP-HOST-21` — `work.decline` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Enrolled Dispatcher → Hub · `host`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · offered `(workId, offerId, evaluationGeneration)`
- **Permission:** Enrolled `dispatcher` matching `offerId`'s `(hostId, incarnation)` + Layer 1 `RFC 9421` + current `recoveryEpoch`
- **Preconditions:** Host cannot run the offered task (local slot taken, provider account walled, workspace unavailable, harness/plugin check failed, local policy refusal, draining, missing/unverified pinned scaffolding bundle, or unapproved connector profile) and supplies typed `reason` (`no-capacity | account-wall | workspace-unavailable | tool-mismatch | policy-refused | draining | bundle-unavailable | connector-unapproved`)
- **State transition / Durable decision point:** Under work-partition lock: marks `offerId` declined by this host (no-op if already expired/superseded), returns `work.declined`, and immediately schedules re-evaluation to offer `workId` to the next eligible host without waiting for `offerExpiresAtMs`
- **Allowed effects:** Eliminates offer-expiry wait latency when a host cannot accept work
- **Transport / Route & Proof:** `POST /v1/work/decline` on `host` · Layer 1 `RFC 9421`; hub-signed reply (`work.declined`)
- **Limits, Timeouts & Retries:** Body max 16 KiB; 2s deadline; safe idempotent retry
- **Coded failure modes:** `invalid-request`, `signature-invalid`, `credential-revoked`, `outside-scope`, `stale-recovery-epoch`, `incarnation-fenced`, `not-found`, `recovery-paused`, `internal-defect`

## Boundary 5: Plugin, harness and worker

All operations in Boundary 5 execute locally between the thin agent plugin,
the standalone installed `jig` harness binary, the supervised dispatcher and
the isolated worker subprocess over bounded newline-delimited UTF-8 JSON frames
on `stdin`/`stdout` (max 16 KiB host-to-worker frame, max 64 KiB worker-to-host
frame; diagnostics go exclusively to `stderr`).

**Strict worker isolation and artifact handover contract:**

- **Zero `leaseId` or write credentials:** The local worker **never** receives
  `leaseId`, `ownerLeaseId`, host credentials, hub signing keys, slot-pool
  credentials or forge/tracker write tokens. All `leaseId` validation happens
  strictly at the dispatcher/harness boundary.
- **Snapshot content delivery (`snapshotDelivery`):** Every work order carries
  `snapshotDelivery: { snapshotId, snapshotPath, snapshotDigest }` where
  `snapshotPath` is an immutable, read-only JSON file staged inside the
  worker's bounded input directory containing the exact revisioned PR, issue,
  thread, check or duty snapshot, and `snapshotDigest` is its `SHA-256` digest
  (verified by the worker before reading).
- **Execution specification (`executionSpec`):** Every work order carries
  `executionSpec: { workspacePath, outputDir, procedureVersion, agent, model,
  effort }` so the worker knows its isolated checkout path, writable artifact
  directory, pinned procedure version and routed model/effort.
- **Artifact handover (`artifactRef`):** Proposed patches, PR drafts, thread
  reply bundles, follow-up verdicts and verification logs are written by the
  worker as immutable files inside `outputDir` and returned in the reply as
  `artifactRef: { artifactId, relativePath, digest, bytes }` (relative to
  `outputDir`, rejecting `..` or symlinks). The dispatcher hashes every
  returned file against `digest` before persisting `work.result` or reserving
  publication.
- **Scaffolding mounts and host-brokered connectors (optional cutover hooks):**
  Any work order (`OP-WORK-02`–`OP-WORK-07`) may carry pinned
  `contextBundles[]`, logical `requiredConnectors[]`, dispatcher-verified
  read-only `contextMounts[]` (`{ bundleId, commitSha, mountPath, readOnly: true, role }`
  materialized outside the target git worktree), and host-brokered
  `approvedConnectors[]` (`{ connectorId, transport: "unix-socket" | "loopback-http", endpointRef, readOnly }`).
  Workers never receive raw credentials, raw connector definitions or writable
  mounts. Every worker reply (`*.proposed`) reports structured per-model
  `usage.tokenBreakdown[]` (strict tri-state for unreported cache/reasoning
  fields, `endedAtMs >= startedAtMs`) and may attach optional strictly advisory
  `learningSignals[]` (max 20 entries).

**Worker subprocess exit-code table:**

| Exit code | Meaning |
| --- | --- |
| `0` | Worker emitted a valid `*.proposed` reply frame on `stdout` and exited cleanly |
| `1` | Worker emitted a valid `worker.refused` reply frame on `stdout` (typed domain refusal) |
| `2` | Invalid work order frame or malformed `stdin` input (`invalid-request`) |
| `4` | Harness/plugin manifest digest or protocol version mismatch (`version-incompatible`) |
| `10` | Clean cancellation completed after receiving `worker.cancel` (`OP-WORK-10`) or `worker.evidence.superseded` |
| `11` | Internal worker defect or unrecoverable crash (dispatcher inspects `stderr` diagnostics and reports `work.result` `failed`) |

### `OP-WORK-01` — `harness.handshake` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `harness`
- **Sender → Recipient / Audience:** Agent Plugin or Dispatcher ↔ Standalone `jig` Harness · `local`
- **Hub instance / Subject:** Local installation manifest (outside workspace) · binary digest & supported operations
- **Permission:** Trusted absolute path recorded by installer outside any repository checkout (direct `execFile`, no shell, no `PATH` lookup, never runs checkout code or downloads code on invocation)
- **Preconditions:** Caller verifies standalone harness binary `SHA-256` against signed local release manifest and sends `harness.handshake` (`expectedManifestDigest`, `requiredOperations[]`) before passing any work order or calling `OP-HOST-04` (`work.claim`)
- **State transition / Durable decision point:** Read-only local verification returning `harness.handshake.reply` (`harnessVersion`, `harnessDigest`, `manifestDigest`, `supportedWorkOrders`, `capabilities[]`)
- **Allowed effects:** Permits local skill execution or managed `work.claim`; mismatch exits `4` (`version-incompatible`) with reinstall guidance and holds the task
- **Transport / Route & Proof:** Local `stdin`/`stdout` JSON frame over direct `execFile`
- **Limits, Timeouts & Retries:** Frame max 16 KiB; 2s deadline; no retry on digest mismatch
- **Coded failure modes:** `invalid-request`, `version-incompatible`, `internal-defect`

### `OP-WORK-02` — `pickup.execute` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `harness`
- **Sender → Recipient / Audience:** Dispatcher ↔ Isolated Local Worker · `local`
- **Hub instance / Subject:** Managed `workId`, `attempt`, `authorityGeneration`, `evidenceRevision` · `(trackerInstanceId, trackerNamespace, issueId, assignmentOccurrenceId)`
- **Permission:** Dispatcher holds `work.claim` + consumed `launch` receipt + verified `OP-ID-11` mode binding + OS worker isolation; **no `leaseId` passed to worker**
- **Preconditions:** Bounded work order carrying `snapshotDelivery`, `executionSpec`, `repoId`, `baseSha`, `allowedOutputs: ["patch", "prDraft", "evidence"]` and `deadlineAtMs`
- **State transition / Durable decision point:** Worker writes proposed patch, PR draft and evidence files under `outputDir` and returns `pickup.proposed` (carrying `artifactRef`s + `usage`) or `worker.refused`
- **Allowed effects:** Produces local proposed artifacts only; trusted host publisher separately publishes push/PR/tracker writes via `OP-EFF-01`–`OP-EFF-04`
- **Transport / Route & Proof:** Local `stdin`/`stdout` JSON frames
- **Limits, Timeouts & Retries:** Order max 16 KiB, reply max 64 KiB; bounded by `deadlineAtMs`
- **Coded failure modes:** `invalid-request`, `version-incompatible`, `stale-revision`, `effect-forbidden`, `deadline-passed`, `internal-defect`

### `OP-WORK-03` — `conflict.resolve` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `harness`
- **Sender → Recipient / Audience:** Dispatcher ↔ Isolated Local Worker · `local`
- **Hub instance / Subject:** Managed `workId`, `attempt`, `authorityGeneration`, `evidenceRevision` · `(forgeId, repoId, pullId, headSha, baseSha)`
- **Permission:** Dispatcher holds `work.claim` + consumed `launch` receipt; **no `leaseId` passed to worker**
- **Preconditions:** `snapshotDelivery`, `executionSpec`, exact `headSha` and `baseSha`, `allowedOutputs: ["patch", "evidence"]`, `deadlineAtMs`; mismatch at invocation launches nothing
- **State transition / Durable decision point:** Worker returns `conflict.proposed` (`patch`, `evidence` `artifactRef`s + `usage`) or `worker.refused`
- **Allowed effects:** Produces local patch and verification evidence only; trusted host publisher separately validates, reserves, consumes and settles `git.push` via `OP-EFF-01`–`OP-EFF-04`
- **Transport / Route & Proof:** Local `stdin`/`stdout` JSON frames
- **Limits, Timeouts & Retries:** Order max 16 KiB, reply max 64 KiB; bounded by `deadlineAtMs`
- **Coded failure modes:** `invalid-request`, `version-incompatible`, `stale-revision`, `effect-forbidden`, `deadline-passed`, `internal-defect`

### `OP-WORK-04` — `review.respond` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `harness`
- **Sender → Recipient / Audience:** Dispatcher ↔ Isolated Local Worker · `local`
- **Hub instance / Subject:** Managed `workId`, `attempt`, `authorityGeneration`, `evidenceRevision` · `(forgeId, repoId, pullId, headSha, roundNumber, threads[])`
- **Permission:** Dispatcher holds `work.claim` + consumed `launch` receipt; **no `leaseId` passed to worker**
- **Preconditions:** `snapshotDelivery`, `executionSpec`, frozen `threads[]` (`{ threadId, threadRevision }`—never bare `revision`), `headSha`, `allowedOutputs: ["patch", "threadReplies", "evidence"]`, `deadlineAtMs`
- **State transition / Durable decision point:** Worker returns `review.proposed` (optional `patch` `artifactRef`, `threadReplies` `artifactRef`, `evidence` `artifactRef`, `usage`) or `worker.refused`
- **Allowed effects:** Proposes code changes and structured thread replies locally; trusted host publisher publishes push and thread replies via `OP-EFF-01`–`OP-EFF-04`
- **Transport / Route & Proof:** Local `stdin`/`stdout` JSON frames
- **Limits, Timeouts & Retries:** Order max 16 KiB, reply max 64 KiB; bounded by `deadlineAtMs`
- **Coded failure modes:** `invalid-request`, `version-incompatible`, `stale-revision`, `effect-forbidden`, `deadline-passed`, `internal-defect`

### `OP-WORK-05` — `ci.repair` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `harness`
- **Sender → Recipient / Audience:** Dispatcher ↔ Isolated Local Worker · `local`
- **Hub instance / Subject:** Managed `workId`, `attempt`, `authorityGeneration`, `evidenceRevision` · `(forgeId, repoId, pullId, headSha, provider, runId, runAttempt)`
- **Permission:** Dispatcher holds `work.claim` + consumed `launch` receipt; **no `leaseId` passed to worker**
- **Preconditions:** `snapshotDelivery`, `executionSpec`, confirmed failing run `(provider, runId, runAttempt)` on `headSha`, `allowedOutputs: ["patch", "evidence"]`, `deadlineAtMs`
- **State transition / Durable decision point:** Worker returns `ci.proposed` (`patch`, `evidence` `artifactRef`s + `usage`) or `worker.refused`
- **Allowed effects:** Produces local repair patch and verification output; trusted host publisher publishes via `OP-EFF-01`–`OP-EFF-04`
- **Transport / Route & Proof:** Local `stdin`/`stdout` JSON frames
- **Limits, Timeouts & Retries:** Order max 16 KiB, reply max 64 KiB; bounded by `deadlineAtMs`
- **Coded failure modes:** `invalid-request`, `version-incompatible`, `stale-revision`, `effect-forbidden`, `deadline-passed`, `internal-defect`

### `OP-WORK-06` — `followup.execute` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `harness`
- **Sender → Recipient / Audience:** Dispatcher ↔ Isolated Local Worker · `local`
- **Hub instance / Subject:** Managed `workId`, `attempt`, `authorityGeneration`, `evidenceRevision` · `(forgeId, repoId, pullId, mergeCommitSha)`
- **Permission:** Dispatcher holds `work.claim` + consumed `launch` receipt; **no `leaseId` passed to worker**
- **Preconditions:** `snapshotDelivery`, `executionSpec`, confirmed actual `mergeCommitSha` (a PR closed without merging starts no follow-up), `allowedOutputs: ["followupVerdict", "patch", "trackerUpdates", "evidence"]`, `deadlineAtMs`
- **State transition / Durable decision point:** Worker returns `followup.proposed` (`followupVerdict` matching `followup-verdict.json`, optional `patch`/`trackerUpdates`/`evidence` `artifactRef`s, `usage`) or `worker.refused`
- **Allowed effects:** Proposes follow-up settlement actions locally; trusted host publisher executes approved writes via `OP-EFF-01`–`OP-EFF-04`
- **Transport / Route & Proof:** Local `stdin`/`stdout` JSON frames
- **Limits, Timeouts & Retries:** Order max 16 KiB, reply max 64 KiB; bounded by `deadlineAtMs`
- **Coded failure modes:** `invalid-request`, `version-incompatible`, `stale-revision`, `effect-forbidden`, `deadline-passed`, `internal-defect`

### `OP-WORK-07` — `owner.duty` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `harness`
- **Sender → Recipient / Audience:** Owner Dispatcher ↔ Isolated Local Worker · `local`
- **Hub instance / Subject:** Managed `workId`, `attempt`, `authorityGeneration`, `evidenceRevision` · `dutyKind` (`steward | reflection | epic-accept | progress-review | conflict-rate-refresh | red-base-check`)
- **Permission:** Owner dispatcher holds live `ownerLeaseId` + `ownerGeneration` + `work.claim` + consumed `launch` receipt; **no `leaseId` or `ownerLeaseId` passed to worker**
- **Preconditions:** `snapshotDelivery`, `executionSpec`, `dutyKind`, `allowedOutputs`, `deadlineAtMs`
- **State transition / Durable decision point:** Worker returns `owner.duty.proposed` (typed `proposals` `artifactRef` such as `steward-submission`, reflection entries, epic verdict, conflict-rate summary or red-base check result + `evidence` + `usage`) or `worker.refused`
- **Allowed effects:** Produces typed proposals only; trusted owner publisher validates every record and executes permitted writes through `OP-EFF-01`–`OP-EFF-04`
- **Transport / Route & Proof:** Local `stdin`/`stdout` JSON frames
- **Limits, Timeouts & Retries:** Order max 16 KiB, reply max 64 KiB; bounded by `deadlineAtMs`
- **Coded failure modes:** `invalid-request`, `version-incompatible`, `stale-revision`, `effect-forbidden`, `deadline-passed`, `internal-defect`

### `OP-WORK-08` — `worker.evidence.refresh` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `harness` / `dispatcher`
- **Sender → Recipient / Audience:** Isolated Local Worker ↔ Dispatcher · `local`
- **Hub instance / Subject:** Worker's bound `(workId, attempt, snapshotId)`
- **Permission:** Worker may request fresh evidence strictly for its own assigned `workId` and `attempt`
- **Preconditions:** Active worker invocation; dispatcher queries hub via `OP-HOST-08` (`world.read`) or verifies current prerequisite on source
- **State transition / Durable decision point:** If prerequisites still match (`headSha`, `baseSha`, `evidenceRevision` compatible), dispatcher stages a new immutable snapshot file and returns `worker.evidence.updated` (`snapshotDelivery`, `evidenceRevision`); if a prerequisite changed, dispatcher returns `worker.evidence.superseded` (`currentEvidenceRevision`, `reason`), sends `OP-WORK-10` if worker does not exit promptly, and reports `work.result (terminal, aborted)`
- **Allowed effects:** Keeps worker evidence current without exposing hub or forge credentials to the worker
- **Transport / Route & Proof:** Local `stdin`/`stdout` JSON request/reply
- **Limits, Timeouts & Retries:** Max 10 refresh calls per attempt; 5s deadline
- **Coded failure modes:** `invalid-request`, `outside-scope`, `stale-revision`, `dependency-unavailable`, `deadline-passed`

### `OP-WORK-09` — `local.unmanaged.run` (`v: 1`)

- **Disposition / Scope:** `retained` · `cutover`
- **Owner:** `harness`
- **Sender → Recipient / Audience:** Person or Agent Plugin → Standalone `jig` Harness directly (no hub, no dispatcher) · `local`
- **Hub instance / Subject:** Unmanaged repository and/or tracker namespace
- **Permission:** Person's own local credentials; mandatory preflight `OP-ID-11` (`mode.verify`) confirming unmanaged absence proof (confirmed `404` on `<org>/.jig-hub-authority` or confirmed `404` on `repos/<repoId>.json` with no `org-default.json`, or explicit `mode: "unmanaged"` after drained transfer)
- **Preconditions:** `OP-WORK-01` harness manifest verified (offline installations retain their last verified local manifest and refuse only managed operations they cannot prove compatible); target confirmed unmanaged
- **State transition / Durable decision point:** Executes local `do-item`, `drive-pr`, `followup` or other skills using existing local records, forge/tracker claims and `plugin/protocol/` chapters
- **Allowed effects:** Direct local execution and publication strictly on confirmed unmanaged targets; refuses managed or unverifiable targets with `authority-unverified`
- **Transport / Route & Proof:** Local CLI / `stdin`/`stdout` against pinned harness binary
- **Limits, Timeouts & Retries:** Governed by local skill deadlines and `ADR-0021` outbound transport
- **Coded failure modes:** `authority-unverified`, `version-incompatible`, `invalid-request`, `dependency-unavailable`, `deadline-passed`

### `OP-WORK-10` — `worker.cancel` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `harness` / `dispatcher`
- **Sender → Recipient / Audience:** Dispatcher → Running Isolated Local Worker · `local`
- **Hub instance / Subject:** Running `(workId, attempt)`
- **Permission:** Supervising dispatcher owning the worker subprocess
- **Preconditions:** Triggered on `work.stopped` (`OP-HOST-01`), `lease.renew` returning `work-stopped`/`lost`/`grant-stale` (`OP-HOST-05`), local lease expiry during hub outage/quarantine, `worker.evidence.superseded`, or `deadlineAtMs`
- **State transition / Durable decision point:** Dispatcher writes `worker.cancel` (`workId`, `attempt`, `reason`, `cleanupDeadlineAtMs`) to worker `stdin`; worker stops work, flushes diagnostic/usage summary and exits with code `10` before `cleanupDeadlineAtMs`. If worker fails to exit by `cleanupDeadlineAtMs`, dispatcher terminates the worker's process group/cgroup and retains local slot accounting until OS-verified exit.
- **Allowed effects:** Stops wasted spend immediately when an operator stops/holds work or a lease lapses
- **Transport / Route & Proof:** Local `stdin` JSON frame + OS process-group signal escalation
- **Limits, Timeouts & Retries:** Default cleanup window 15s; frame max 4 KiB
- **Coded failure modes:** `deadline-passed`, `internal-defect`
