# Operation catalog: Hub, dispatcher, harness and worker

Detailed specifications for Boundaries 4 and 5, including every surviving
discovery-tick and owner-lease duty, explicit cutover retirements, and the
isolated local worker boundary where `leaseId` is never passed to the worker.
See [catalog.md](catalog.md) for the master index and field definitions.

## Boundary 4: Hub and dispatcher

All network operations in Boundary 4 run on the private `host` listener under
Layer 1 `RFC 9421` Ed25519 request signatures, `X-Jig-Recovery-Epoch` and
hub-signed replies ([README.md § Layer 1](README.md#layer-1-transport-and-authentication-context-rfc-9421-headers)).

### `OP-HOST-01` — `host.feed` (`v: 1`)

- **Disposition / Scope:** `replaced` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Hub → Enrolled Dispatcher (via 30-second HTTPS long poll) · `host`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · host's authorized scope subscription from `fromCursor`
- **Permission:** Enrolled `dispatcher` credential + Layer 1 `RFC 9421` + current `recoveryEpoch` + current `grantRevision`
- **Preconditions:** Valid `fromCursor` (or `null` for fresh scope resync), `holdMs` (`0..30000`), optional piggybacked `ackCursor` (when within ack deadline) and optional piggybacked `hostStatus` sample
- **State transition / Durable decision point:** Holds up to 30s and answers immediately with `host.batch` carrying `fromCursor`, `cursor`, `streamSeq`, `grantRevision`, `events[]` where each event is one of:
  - `pr.changed` (`forgeId`, `repoId`, `pullId`, `evidenceRevision`, `fields[]`)
  - `tracker.changed` (`trackerInstanceId`, `trackerNamespace`, `issueId`, `evidenceRevision`, `fields[]`)
  - `work.offered` (`offerId`, `workId`, `workKind`, `evaluationGeneration`, `evidenceRevision`, `grantRevision`, `offerExpiresAtMs`, `priorityRank`)
  - `duty.offered` (`offerId`, `workId`, `dutyKind`, `repoId`, `evaluationGeneration`, `evidenceRevision`, `grantRevision`, `offerExpiresAtMs`)
  - `grant.changed` (`grantRevision`, `grantExpiresAtMs`, `removedRepositories[]`, `removedQueues[]`, `ownerEligible`)
- **Allowed effects:** Dispatcher durably persists all pending targets and offers locally **before** sending `OP-HOST-02` (`host.ack`) or advancing its cursor; immediately reopens the long poll; never scans unaffected repositories. Offers grant no execution authority until `OP-HOST-04` (`work.claim`) and `OP-EFF-02` (`effect.consume`).
- **Transport / Route & Proof:** `POST /v1/feed` on `host` · 30s hold under 40s HTTP deadline; Layer 1 `RFC 9421`; hub-signed reply
- **Limits, Timeouts & Retries:** Max 200 events/batch, max 1 MiB; normal empty reply is `200` success; on `410 cursor-expired` host reconciles full authorized scope from fresh cursor; full-jitter exponential backoff (`15s` base, `300s` cap) on transport error
- **Coded failure modes:** `invalid-request`, `invalid-cursor`, `signature-invalid`, `signature-expired`, `nonce-reused`, `credential-revoked`, `credential-suspended`, `instance-mismatch`, `stale-recovery-epoch`, `grant-stale`, `cursor-expired`, `quarantine-active`, `recovery-paused`, `hub-busy`, `rate-limited`, `deadline-passed`, `internal-defect`

### `OP-HOST-02` — `host.ack` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Enrolled Dispatcher → Hub · `host`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · host feed `cursor` / `streamSeq`
- **Permission:** Enrolled `dispatcher` credential + Layer 1 `RFC 9421` + current `recoveryEpoch`
- **Preconditions:** Dispatcher has durably fsynced received `host.batch` items to its local outbox/journal; sent explicitly on the dedicated non-blocking lane (or piggybacked on the next `OP-HOST-01` poll when within the 10-second ack deadline)
- **State transition / Durable decision point:** Advances host's persisted feed checkpoint in host partition (`ackStreamSeq` monotonic); older cursors are idempotent no-ops
- **Allowed effects:** Allows hub to track host lag accurately and prune acknowledged delivery markers; never acknowledges a message that failed schema/version validation
- **Transport / Route & Proof:** `POST /v1/ack` on `host` (or `ackCursor` field on `POST /v1/feed`) · Layer 1 `RFC 9421`; hub-signed reply
- **Limits, Timeouts & Retries:** Body max 16 KiB; 2s deadline; dedicated non-blocking lane independent of held polls; safe idempotent retry with fresh `RFC 9421` nonce
- **Coded failure modes:** `invalid-request`, `invalid-cursor`, `signature-invalid`, `signature-expired`, `nonce-reused`, `credential-revoked`, `stale-recovery-epoch`, `recovery-paused`, `hub-busy`, `internal-defect`

### `OP-HOST-03` — `host.status` (`v: 1`)

- **Disposition / Scope:** `replaced` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Enrolled Dispatcher → Hub · `host`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · `(hostId, incarnation)` resource telemetry at `hostSampleSeq`
- **Permission:** Enrolled `dispatcher` credential + Layer 1 `RFC 9421` + current `recoveryEpoch`
- **Preconditions:** `hostSampleSeq` strictly increasing per `(hostId, incarnation)`; reports `freeSlots`, `running[]` (`{ workId, attempt, stage }`), `accountWalls[]` (sanitized wall resets, never credentials or personal profiles per `ADR-0028`), `observedAtMs`
- **State transition / Durable decision point:** Replaces older samples (`sample.hostSampleSeq < stored.hostSampleSeq` rejected/ignored as stale) in host partition; if `freeSlots > 0`, triggers work-partition offer selection for eligible work in host's scope
- **Allowed effects:** Informs hub scheduler and Health view (`fleet` tier); delayed reports never overwrite newer source facts or reopen closed work
- **Transport / Route & Proof:** `POST /v1/status` on `host` (or attached to routine `OP-HOST-01` poll) · Layer 1 `RFC 9421`; hub-signed reply
- **Limits, Timeouts & Retries:** Body max 128 KiB (max 500 running entries); 2s deadline; safe idempotent retry by Layer 2 `id`
- **Coded failure modes:** `invalid-request`, `signature-invalid`, `signature-expired`, `nonce-reused`, `credential-revoked`, `stale-recovery-epoch`, `stale-revision`, `rate-limited`, `recovery-paused`, `hub-busy`, `internal-defect`

### `OP-HOST-04` — `work.claim` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Enrolled Dispatcher → Hub · `host`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · offered `(workId, offerId, evaluationGeneration, expectedEvidenceRevision)`
- **Permission:** Enrolled `dispatcher` credential + `workId` in `HostScope` + `offerId` bound to this `(hostId, incarnation, grantRevision)` (and `ownerEligible: true` if claiming an owner duty)
- **Preconditions:** Host already verified tested harness+plugin compatibility (`OP-WORK-01`), local policy, routing choice (`agent-routing.md`), available provider account, workspace safety and local slot reservation; supplies `idempotencyKey`, `workId`, `offerId`, `evaluationGeneration`, `expectedEvidenceRevision`, `grantRevision`
- **State transition / Durable decision point:** In one work-partition transaction (after write-ahead recovery log append): verify `authorityGeneration`, `grantRevision` enabled in work partition, no active stop/hold, `offerId` live and bound to this `(hostId, incarnation)`, `evaluationGeneration` current, `evidenceRevision === expectedEvidenceRevision`, and no active rival attempt or unresolved `possibly-started`/`possibly-sent` effect on the target branch or shared tracker item. Grants numbered `attempt`, `leaseId`, `snapshotId`, `expiresAtMs` (5-minute lease) and returns `work.granted`. **Idempotent replay:** an exact duplicate `work.claim` with the same `idempotencyKey` and payload digest while that lease is live returns the **same live `work.granted`** (never a new attempt).
- **Allowed effects:** Authorizes dispatcher to prepare workspace, recheck source facts and call `OP-EFF-01` (`effect.reserve`) + `OP-EFF-02` (`effect.consume`) for `launch`. Grants **no** permission to spawn a worker or publish yet. On refusal, host releases local slot reservation immediately.
- **Transport / Route & Proof:** `POST /v1/work/claim` on `host` · Layer 1 `RFC 9421`; hub-signed reply
- **Limits, Timeouts & Retries:** Body max 32 KiB; 5s deadline; safe idempotent retry with same `idempotencyKey` and fresh `RFC 9421` nonce while lease is live
- **Coded failure modes:** `invalid-request`, `signature-invalid`, `signature-expired`, `nonce-reused`, `credential-revoked`, `outside-scope`, `owner-ineligible`, `grant-stale`, `authority-unverified`, `stale-revision`, `stale-generation`, `stale-recovery-epoch`, `offer-expired`, `exclusivity-held`, `work-stopped`, `budget-exhausted`, `key-reused`, `quarantine-active`, `recovery-paused`, `hub-busy`, `internal-defect`

### `OP-HOST-05` — `lease.renew` (`v: 1`)

- **Disposition / Scope:** `replaced` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Enrolled Dispatcher → Hub · `host`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · batch of active work `leaseId[]` and `ownerLeaseId[]`
- **Permission:** Enrolled `dispatcher` credential + Layer 1 `RFC 9421` + current `recoveryEpoch` + current `grantRevision`
- **Preconditions:** Leases belong to `(hostId, incarnation)`, are unended and have not lapsed past expiry + 60-second drain margin; owner leases additionally require `ownerEligible: true`
- **State transition / Durable decision point:** Extends each eligible lease in its partition (checking local enabled `grantRevision` in the same transaction) and returns ordered per-lease outcomes: `renewed` (with new `expiresAtMs`), `lost`, `outside-scope`, `owner-ineligible`, `grant-stale` or `quarantine-active`; one failing entry never invalidates unrelated leases
- **Allowed effects:** Keeps live attempts and owner duties active; a `lost` or `grant-stale` outcome stops further local admissions for that lease (already-consumed effects remain subject to reconciliation)
- **Transport / Route & Proof:** `POST /v1/lease/renew` on `host` · Dedicated non-blocking lane separate from `OP-HOST-01` polls; Layer 1 `RFC 9421`; hub-signed reply
- **Limits, Timeouts & Retries:** Max 200 leases/batch, body max 128 KiB; 2s deadline; cadence ~60s on independent timer; safe idempotent retry with fresh `RFC 9421` nonce
- **Coded failure modes:** `invalid-request`, `signature-invalid`, `signature-expired`, `nonce-reused`, `credential-revoked`, `stale-recovery-epoch`, `recovery-paused`, `hub-busy`, `internal-defect`

### `OP-HOST-06` — `lease.release` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Enrolled Dispatcher → Hub · `host`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · `(workId, attempt, leaseId)` or `ownerLeaseId`
- **Permission:** Enrolled `dispatcher` holding the lease + Layer 1 `RFC 9421`
- **Preconditions:** Local worker exited (or never launched) and no unresolved `possibly-started`/`possibly-sent` effect remains on `(workId, attempt)`
- **State transition / Durable decision point:** Marks lease released in work partition; if an unresolved effect still exists on `(workId, attempt)`, hub releases the lease **without** releasing branch/item exclusivity (`exclusivityHeld: true`) until `OP-EFF-04` (`effect.reconcile`) settles it
- **Allowed effects:** Frees host claim cleanly; triggers hub re-evaluation if work remains open and unblocked
- **Transport / Route & Proof:** `POST /v1/lease/release` on `host` · Dedicated non-blocking lane; Layer 1 `RFC 9421`; hub-signed reply
- **Limits, Timeouts & Retries:** Body max 16 KiB; 2s deadline; idempotent (releasing an already-released lease returns `200` `already-released`)
- **Coded failure modes:** `invalid-request`, `signature-invalid`, `credential-revoked`, `outside-scope`, `stale-recovery-epoch`, `not-found`, `recovery-paused`, `hub-busy`, `internal-defect`

### `OP-HOST-07` — `work.result` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Enrolled Dispatcher → Hub · `host`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · `(workId, attempt, evidenceRevision)`
- **Permission:** Enrolled `dispatcher` credential + Layer 1 `RFC 9421` + current `recoveryEpoch`
- **Preconditions:** Persisted locally by dispatcher until hub acknowledges; carries `workId`, `attempt`, `leaseId`, `evidenceRevision`, `outcome` (`proposed | completed | refused | failed | aborted`), `exitCode`, `patchDigest` (nullable), `artifactDigests[]`, `executionMeta` (actual `agent`, `model`, `effort`, `harnessVersion`, `procedureVersion`, `startedAtMs`, `endedAtMs`), and raw analytics `usage` (tokens by category, metered charge/currency, estimate price version, finding disposition counts). May run **in parallel** with `OP-EFF-01` (`effect.reserve`) bound to `(attempt, patchDigest)`.
- **State transition / Durable decision point:** Write-ahead recovery log append, then atomic work-partition commit recording the attempt result and usage once by `(workId, attempt, idempotencyKey)`; delayed result from a superseded attempt records historical evidence/usage **without** settling current work or reopening closed work
- **Allowed effects:** Advances Work/Health views, captures raw analytics evidence before local pruning, and lets host clear local outbox record on signed ack
- **Transport / Route & Proof:** `POST /v1/work/result` on `host` · Dedicated urgent non-blocking lane; Layer 1 `RFC 9421`; hub-signed reply
- **Limits, Timeouts & Retries:** Body max 256 KiB; 5s deadline; persisted locally and retried with same `idempotencyKey` and fresh `RFC 9421` nonce until signed ack
- **Coded failure modes:** `invalid-request`, `signature-invalid`, `signature-expired`, `nonce-reused`, `credential-revoked`, `outside-scope`, `stale-recovery-epoch`, `key-reused`, `not-found`, `payload-too-large`, `recovery-paused`, `hub-busy`, `internal-defect`

### `OP-HOST-08` — `world.read` (`v: 1`)

- **Disposition / Scope:** `retained` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Enrolled Dispatcher → Hub · `host`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · scoped target (`pullRequest`, `issue`, `policy`, `snapshotId`)
- **Permission:** Enrolled `dispatcher` credential covering target's repository/queue + Layer 1 `RFC 9421` + current `grantRevision`
- **Preconditions:** Valid target key or `snapshotId`; used when preparing a worker snapshot or answering `OP-WORK-08` (`worker.evidence.refresh`)
- **State transition / Durable decision point:** Read-only lookup from hub partitions; returns `evidenceRevision`, `sourceUpdatedAtMs`, `observedAtMs`, `confirmedAtMs`, `grantRevision` and normalized target facts (no host-private secrets)
- **Allowed effects:** Feeds worker snapshot; facts gating a write are still rechecked at the source before `OP-EFF-02` (`effect.consume`)
- **Transport / Route & Proof:** `POST /v1/read` on `host` · Layer 1 `RFC 9421`; hub-signed reply
- **Limits, Timeouts & Retries:** Response max 1 MiB; p95 target 500 ms; 2s deadline; max 30 read-throughs/minute per host; safe idempotent retry
- **Coded failure modes:** `invalid-request`, `signature-invalid`, `credential-revoked`, `outside-scope`, `grant-stale`, `not-found`, `stale-recovery-epoch`, `rate-limited`, `recovery-paused`, `hub-busy`, `internal-defect`

### `OP-HOST-09` — `owner.lease.acquire` (`v: 1`)

- **Disposition / Scope:** `replaced` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Owner-eligible Dispatcher → Hub · `host`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · repository `repoId` single-writer [owner lease](../../GLOSSARY.md#owner-lease)
- **Permission:** Enrolled `dispatcher` with `ownerEligible: true` + `repoId` in `HostScope` + current `grantRevision`
- **Preconditions:** Not in hub quarantine; repository not held by another live owner host (or previous owner lapsed past 5-minute lease + 60-second drain margin)
- **State transition / Durable decision point:** Atomic work-partition commit granting `(ownerLeaseId, repoId, ownerGeneration, expiresAtMs, drainMs: 60000)` to one host; contributor hosts (`ownerEligible: false`) always refused with `403 owner-ineligible`
- **Allowed effects:** Enables host to claim owner duties (`OP-HOST-10`–`OP-HOST-16`) and push `OP-ID-10` (`policy.sync`); renewed via `OP-HOST-05`
- **Transport / Route & Proof:** `POST /v1/owner/acquire` on `host` · Layer 1 `RFC 9421`; hub-signed reply
- **Limits, Timeouts & Retries:** Body max 16 KiB; 2s deadline; safe idempotent retry by `idempotencyKey`
- **Coded failure modes:** `invalid-request`, `signature-invalid`, `credential-revoked`, `outside-scope`, `owner-ineligible`, `grant-stale`, `exclusivity-held`, `stale-recovery-epoch`, `quarantine-active`, `recovery-paused`, `hub-busy`, `internal-defect`

### `OP-HOST-10` — `duty.notice` (`v: 1`)

- **Disposition / Scope:** `replaced` · `cutover`
- **Owner:** `hub` / `dispatcher`
- **Sender → Recipient / Audience:** Hub (`duty.offered` `dutyKind: "notice"`) → Owner Dispatcher → Forge / Slack (`effect.*`) · `host` + `outbound`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · repository `repoId` notice occurrence (`noticeKey`, `occurrenceId`)
- **Permission:** Live `ownerLeaseId` (`ownerEligible: true`), `work.claim` lease, and `effect.consume` (`forge.write` or Slack outlet)
- **Preconditions:** Hub evaluator identified a due notice (silent host, stalled work, failure ledger alert, linger deadline) from authoritative facts; host verifies notice occurrence has not already settled
- **State transition / Durable decision point:** `OP-HOST-04` (`work.claim`) → `OP-EFF-01`/`OP-EFF-02` (`effect.reserve`/`effect.consume`) → trusted publisher emits notice once → `OP-HOST-07` (`work.result`)
- **Allowed effects:** Posts shared repository notice or failure alert once per occurrence; non-owner hosts never run this duty
- **Transport / Route & Proof:** `host.feed` + `work.claim` + `effect.*` (`host`) + governed source/Slack write
- **Limits, Timeouts & Retries:** 30s owner-effect deadline; deduplicated by `(repoId, noticeKey, occurrenceId)`
- **Coded failure modes:** Same as `OP-HOST-04`, `OP-EFF-01`, `OP-EFF-02`, `OP-EFF-04`

### `OP-HOST-11` — `duty.labels` (`v: 1`)

- **Disposition / Scope:** `replaced` · `cutover`
- **Owner:** `hub` / `dispatcher`
- **Sender → Recipient / Audience:** Hub (`duty.offered` `dutyKind: "labels"`) → Owner Dispatcher → Forge (`effect.*` `forge.write`) · `host` + `outbound`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · `(forgeId, repoId, pullId)` label projection (`plugin/protocol/pr-labels.md`)
- **Permission:** Live `ownerLeaseId`, claimed duty lease, and `effect.consume` (`forge.write`)
- **Preconditions:** Hub evaluator computed target label projection delta at `evidenceRevision`; host rechecks live PR labels on forge before `effect.consume` (respects `jig:hold`)
- **State transition / Durable decision point:** `work.claim` → `effect.reserve` (`forge.write`, expected label diff) → `effect.consume` → trusted publisher applies add/remove labels → `work.result`
- **Allowed effects:** Projects status labels (`jig:ready`, `jig:converged`, `jig:driving`, etc.) onto PR without overwriting human command labels
- **Transport / Route & Proof:** `host.feed` + `work.claim` + `effect.*` (`host`) + governed forge API
- **Limits, Timeouts & Retries:** 30s owner-effect deadline; idempotent label delta rechecked on `stale-revision`
- **Coded failure modes:** Same as `OP-HOST-04`, `OP-EFF-01`, `OP-EFF-02`, `OP-EFF-04`

### `OP-HOST-12` — `duty.board` (`v: 1`)

- **Disposition / Scope:** `replaced` · `cutover`
- **Owner:** `hub` / `dispatcher`
- **Sender → Recipient / Audience:** Hub (`duty.offered` `dutyKind: "board"`) → Owner Dispatcher → Tracker (`effect.*` `tracker.write`) · `host` + `outbound`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · `(trackerInstanceId, trackerNamespace, issueId)` board state transition
- **Permission:** Live `ownerLeaseId`, claimed duty lease, and `effect.consume` (`tracker.write`)
- **Preconditions:** Hub evaluator computed board projection change from verified PR/work transitions; host verifies live tracker state before `effect.consume`
- **State transition / Durable decision point:** `work.claim` → `effect.reserve` (`tracker.write`) → `effect.consume` → trusted publisher updates tracker state/board → `work.result`
- **Allowed effects:** Synchronizes tracker item workflow state once under shared item exclusivity
- **Transport / Route & Proof:** `host.feed` + `work.claim` + `effect.*` (`host`) + governed tracker adapter
- **Limits, Timeouts & Retries:** 30s owner-effect deadline; serialized per shared tracker item in hub work partition
- **Coded failure modes:** Same as `OP-HOST-04`, `OP-EFF-01`, `OP-EFF-02`, `OP-EFF-04`

### `OP-HOST-13` — `duty.steward` (`v: 1`)

- **Disposition / Scope:** `replaced` · `cutover`
- **Owner:** `hub` / `dispatcher`
- **Sender → Recipient / Audience:** Hub (`duty.offered` `dutyKind: "steward"`) → Owner Dispatcher ↔ Worker (`OP-WORK-07`) → Trusted Publisher (`effect.*`) · `host` + `local`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · repository steward pass & closed steward submission records (`plugin/protocol/steward-records.md`)
- **Permission:** Live `ownerLeaseId`, `work.claim`, `effect.consume` (`launch`) for steward worker, and separate `effect.consume` (`forge.write` / `tracker.write`) per validated steward submission
- **Preconditions:** Hub scheduled steward pass on trigger (stalled PR, unanswered need, scheduled cadence); worker proposes bounded steward records only; dispatcher validates each record against repository policy before reserving effects
- **State transition / Durable decision point:** Launch admitted via `OP-EFF-02` (`launch`); each resulting steward action (`rearm`, `redrive`, `rerun-checks`, `resume`, `need`, `facet`, `order`, `settle`, `retry-followup`) individually reserved and admitted via `OP-EFF-01`/`OP-EFF-02`
- **Allowed effects:** Executes checked steward interventions under owner-lease fencing
- **Transport / Route & Proof:** `host.feed` + `work.claim` + `effect.*` (`host`) + local worker `stdin`/`stdout`
- **Limits, Timeouts & Retries:** Bounded submission count per `steward-records.md`; each effect carries its own `idempotencyKey`
- **Coded failure modes:** Same as `OP-HOST-04`, `OP-WORK-07`, `OP-EFF-01`–`OP-EFF-04`

### `OP-HOST-14` — `duty.reflection` (`v: 1`)

- **Disposition / Scope:** `replaced` · `cutover`
- **Owner:** `hub` / `dispatcher`
- **Sender → Recipient / Audience:** Hub (`duty.offered` `dutyKind: "reflection"`) → Owner Dispatcher ↔ Worker (`OP-WORK-07`) → Trusted Publisher (`effect.*`) · `host` + `local`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · repository reflection routing and reflection-store records (`plugin/protocol/comment-markers.md`)
- **Permission:** Live `ownerLeaseId`, `work.claim`, `effect.consume` (`launch` and `tracker.write` / `forge.write`)
- **Preconditions:** Hub detected new reflection events or recurring escalation threshold from completed attempts/reviews
- **State transition / Durable decision point:** Launch admitted via `OP-EFF-02`; reflection record appends or escalation issues admitted via `OP-EFF-02` (`tracker.write`/`forge.write`)
- **Allowed effects:** Routes verified session lessons and escalations into the repository's reflection store once per event
- **Transport / Route & Proof:** `host.feed` + `work.claim` + `effect.*` (`host`) + local worker
- **Limits, Timeouts & Retries:** Bounded by reflection-event schema; idempotent by reflection event ID
- **Coded failure modes:** Same as `OP-HOST-04`, `OP-WORK-07`, `OP-EFF-01`–`OP-EFF-04`

### `OP-HOST-15` — `duty.epic-accept` (`v: 1`)

- **Disposition / Scope:** `replaced` · `cutover`
- **Owner:** `hub` / `dispatcher`
- **Sender → Recipient / Audience:** Hub (`duty.offered` `dutyKind: "epic-accept"`) → Owner Dispatcher ↔ Worker (`OP-WORK-07`) → Trusted Publisher (`effect.*`) · `host` + `local`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · epic tracker item and its explicit deliverable set (`epic-accept-claim`, `epic-acceptance-meta`)
- **Permission:** Live `ownerLeaseId`, `work.claim`, `effect.consume` (`launch` and `tracker.write`/`forge.write`)
- **Preconditions:** All required epic sub-items/PRs reached acceptance criteria or an `epic-accept-request` marker was observed
- **State transition / Durable decision point:** Launch admitted via `OP-EFF-02` (`launch`); acceptance review record and epic verdict written only through `OP-EFF-02` (`tracker.write`/`forge.write`)
- **Allowed effects:** Runs epic acceptance review and records disposition once under owner lease
- **Transport / Route & Proof:** `host.feed` + `work.claim` + `effect.*` (`host`) + local worker
- **Limits, Timeouts & Retries:** Single active acceptance attempt per epic occurrence; idempotent by `(epicId, occurrenceId)`
- **Coded failure modes:** Same as `OP-HOST-04`, `OP-WORK-07`, `OP-EFF-01`–`OP-EFF-04`

### `OP-HOST-16` — `duty.maintenance` (`v: 1`)

- **Disposition / Scope:** `replaced` · `cutover`
- **Owner:** `hub` / `dispatcher`
- **Sender → Recipient / Audience:** Hub Evaluator ↔ Owner Dispatcher · `host`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · surviving discovery-tick duties not covered by `OP-HOST-10`–`OP-HOST-15`
- **Permission:** Hub evaluator computes scheduling holds centrally; executable maintenance duties require `ownerLeaseId` + `work.claim` + `effect.*`
- **Preconditions & exact mapping of every surviving tick duty:**
  1. **Priority, overlap and serial holds:** Evaluated deterministically inside the hub's portable core (`evaluationGeneration`-guarded) before emitting `work.offered` (`overlap-aware-admission.md`); zero host tick scan needed.
  2. **Follow-up settlement:** Triggered on confirmed merge commit (`OP-SRC-01` / `OP-SRC-06`) → offered as `workKind: "followup"` (`OP-WORK-06`), with post-settlement tracker/epic updates admitted via `effect.*`.
  3. **Progress review:** Scheduled by hub deadline timer → offered as `dutyKind: "progress-review"` to owner host.
  4. **Conflict-rate refresh:** Triggered after merges or scheduled interval → offered as `dutyKind: "conflict-rate-refresh"` to owner host (computes updated conflict metrics from git history and posts sanitized summary via `work.result`).
  5. **Red-base checks:** Triggered when default branch CI turns red → hub evaluator holds affected pickups/rearms and offers `dutyKind: "red-base-check"` to owner host to verify or clear red-base hold.
  6. **Release-tag and final-park observation:** Observed centrally by hub from GitHub tag/release/comment webhooks and reconciliation sweep (`OP-SRC-01`, `OP-SRC-03`), updating follow-up settlement and closing parked occurrences without a host discovery tick.
- **State transition / Durable decision point:** Hub evaluator commits eligibility/holds atomically in work partition at `evaluationGeneration`; host-executed maintenance duties commit via `work.claim` + `effect.*` + `work.result`
- **Allowed effects:** Preserves 100% functional parity with the legacy dispatcher tick while eliminating periodic multi-host discovery scans
- **Transport / Route & Proof:** Internal hub evaluator + `host.feed` / `work.claim` / `effect.*` / `work.result` (`host`)
- **Limits, Timeouts & Retries:** Bounded per duty kind (30s for lightweight writes, attempt lease for worker passes); deduplicated by `(repoId, dutyKind, targetKey, evidenceRevision)`
- **Coded failure modes:** Same as `OP-HOST-04`, `OP-HOST-07`, `OP-EFF-01`–`OP-EFF-04`

### `OP-HOST-17` — `host.gc.candidates` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Enrolled Dispatcher → Hub (polling advisory list) · `host`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · closed, merged or abandoned `workId`s previously claimed by this host
- **Permission:** Enrolled `dispatcher` credential + Layer 1 `RFC 9421` + current `recoveryEpoch`
- **Preconditions:** Optional `sinceAtMs` cursor
- **State transition / Durable decision point:** Read-only advisory list from hub work partition; confers **no** authority to delete files blindly
- **Allowed effects:** Dispatcher **alone** verifies process exit, workspace identity, active locks, unsent results and uncommitted local changes before running local garbage collection ([resource-gc.md](../resource-gc.md))
- **Transport / Route & Proof:** `POST /v1/gc/candidates` on `host` · Layer 1 `RFC 9421`; hub-signed reply
- **Limits, Timeouts & Retries:** Max 200 candidates/response; 2s deadline; safe idempotent retry
- **Coded failure modes:** `invalid-request`, `signature-invalid`, `credential-revoked`, `stale-recovery-epoch`, `rate-limited`, `recovery-paused`, `internal-defect`

### `OP-HOST-18` — `legacy.retired` (`v: 0`)

- **Disposition / Scope:** `retired` · `cutover`
- **Owner:** `hub` / `dispatcher`
- **Sender → Recipient / Audience:** Legacy timer ticks, bearer-only host clients, offline `OwnerReleaseProof` holders and plugin-cache launchers · `host` / `local`
- **Hub instance / Subject:** Any managed repository or cutover hub instance
- **Permission:** None—permanently prohibited after cutover
- **Preconditions:** Cutover drain completed ([ordering-and-recovery.md § Pending-record cutover migration](ordering-and-recovery.md#pending-record-cutover-migration))
- **State transition / Durable decision point:** Any invocation fails closed (`401 signature-invalid`, `404 not-found`, `403 authority-unverified`, or `426 version-incompatible`)
- **Allowed effects:** Zero side effects; prints upgrade/reinstall or cutover guidance
- **Transport / Route & Proof:** N/A (routes and launchers removed at cutover)
- **Limits, Timeouts & Retries:** Never retried
- **Coded failure modes:** `signature-invalid`, `not-found`, `authority-unverified`, `version-incompatible`

## Boundary 5: Plugin, harness and worker

All operations in Boundary 5 execute locally between the thin agent plugin,
the standalone installed `jig` harness binary, the supervised dispatcher and
the isolated worker subprocess over bounded `stdin`/`stdout` JSON records.

**Strict worker isolation invariant (`D3`):** The local worker **never**
receives `leaseId`, host credentials, hub signing keys, slot-pool credentials
or forge/tracker write tokens. The dispatcher validates `leaseId` and enforces
admission at the dispatcher/harness boundary before spawning the worker and
again before reserving or consuming any publication effect.

### `OP-WORK-01` — `harness.handshake` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `harness`
- **Sender → Recipient / Audience:** Agent Plugin or Dispatcher ↔ Standalone `jig` Harness · `local`
- **Hub instance / Subject:** Local installation manifest (outside workspace) · binary digest & supported operations
- **Permission:** Trusted absolute path recorded by installer outside any repository checkout (no shell, no `PATH` lookup, never runs checkout code or downloads code on invocation)
- **Preconditions:** Caller checks standalone harness binary `SHA-256` digest against the signed local release manifest before passing any work order; dispatcher additionally checks that the chosen agent plugin's required operations and harness's work-order/result versions are mutually compatible **before** calling `OP-HOST-04` (`work.claim`)
- **State transition / Durable decision point:** Read-only local verification; returns `harnessVersion`, `harnessDigest`, `manifestDigest`, `supportedWorkOrders` (`{ kind: v }`) and `capabilities[]`
- **Allowed effects:** Permits local skill execution or managed `work.claim`; mismatch stops immediately with reinstall guidance (exit `4`) and holds the task
- **Transport / Route & Proof:** Local `stdin`/`stdout` JSON record over direct `execFile` (no shell)
- **Limits, Timeouts & Retries:** Body max 16 KiB; 2s deadline; no retry on digest mismatch
- **Coded failure modes:** `invalid-request`, `version-incompatible`, `internal-defect`

### `OP-WORK-02` — `pickup.execute` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `harness`
- **Sender → Recipient / Audience:** Dispatcher ↔ Isolated Local Worker · `local`
- **Hub instance / Subject:** Managed `workId`, `attempt`, `authorityGeneration`, `evidenceRevision` · `(trackerInstanceId, trackerNamespace, issueId, assignmentOccurrenceId)`
- **Permission:** Dispatcher already obtained `OP-HOST-04` (`work.claim`) and `OP-EFF-02` (`effect.consume` for `effectKind: "launch"`), verified mode binding (`OP-ID-11`), and isolated worker OS identity/sandbox. Worker receives **no `leaseId`** and **no write credentials**.
- **Preconditions:** Dispatcher supplies bounded work order: `workId`, `attempt`, `authorityGeneration`, `evidenceRevision`, `snapshotId`, tracker item snapshot, `repoId`, `baseSha`, `allowedOutputs` (`["patch", "prDraft", "evidence"]`) and `deadlineAtMs`
- **State transition / Durable decision point:** Worker operates inside disposable workspace and returns `pickup.proposed` (local `patchId`, `patchDigest`, `prDraftId`, `evidenceId`, `usage`) or `worker.refused` (typed `code` and `reason`); dispatcher verifies binding to `(workId, attempt, authorityGeneration, snapshotId)` and retains result locally until `OP-HOST-07` (`work.result`) is acknowledged
- **Allowed effects:** Produces local proposed artifacts only; **cannot** push branches, open PRs or write tracker claims directly (all publication flows through trusted host publisher via `OP-EFF-01`–`OP-EFF-02`)
- **Transport / Route & Proof:** Local `stdin`/`stdout` JSON records; verified against `OP-WORK-01` digest
- **Limits, Timeouts & Retries:** Work order max 16 KiB, result metadata max 64 KiB; bounded by `deadlineAtMs`; worker killed and capacity held until verified exit on timeout/cancel
- **Coded failure modes:** `invalid-request`, `version-incompatible`, `stale-revision`, `effect-forbidden`, `deadline-passed`, `internal-defect`

### `OP-WORK-03` — `conflict.resolve` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `harness`
- **Sender → Recipient / Audience:** Dispatcher ↔ Isolated Local Worker · `local`
- **Hub instance / Subject:** Managed `workId`, `attempt`, `authorityGeneration`, `evidenceRevision` · `(forgeId, repoId, pullId, headSha, baseSha)`
- **Permission:** Dispatcher holds `work.claim` + consumed `launch` receipt; **no `leaseId` passed to worker**
- **Preconditions:** Scoped snapshot at `snapshotId` with exact `headSha` and `baseSha`, `allowedOutputs: ["patch", "evidence"]`; mismatch at invocation launches nothing
- **State transition / Durable decision point:** Worker returns `conflict.proposed` (`workId`, `attempt`, `authorityGeneration`, `evidenceRevision`, `snapshotId`, `patchId`, `patchDigest`, `evidenceId`, `usage`) or `worker.refused`
- **Allowed effects:** Produces local patch and verification evidence only; trusted host publisher separately validates, reserves and consumes `git.push` via `OP-EFF-01`–`OP-EFF-02`
- **Transport / Route & Proof:** Local `stdin`/`stdout` JSON records
- **Limits, Timeouts & Retries:** Work order max 16 KiB, result metadata max 64 KiB; bounded by `deadlineAtMs`
- **Coded failure modes:** `invalid-request`, `version-incompatible`, `stale-revision`, `effect-forbidden`, `deadline-passed`, `internal-defect`

### `OP-WORK-04` — `review.respond` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `harness`
- **Sender → Recipient / Audience:** Dispatcher ↔ Isolated Local Worker · `local`
- **Hub instance / Subject:** Managed `workId`, `attempt`, `authorityGeneration`, `evidenceRevision` · `(forgeId, repoId, pullId, headSha, roundNumber, threadRevisions[])`
- **Permission:** Dispatcher holds `work.claim` + consumed `launch` receipt; **no `leaseId` passed to worker**
- **Preconditions:** Frozen list of `threadRevisions[]` (`{ threadId, revision }`), `headSha`, `allowedOutputs: ["patch", "threadReplies", "evidence"]`
- **State transition / Durable decision point:** Worker returns `review.proposed` (proposed `patchDigest`, per-thread disposition/reply artifact references, `evidenceId`, `usage`) or `worker.refused`
- **Allowed effects:** Proposes code changes and structured thread replies locally; trusted host publisher publishes push and thread replies via `OP-EFF-01`–`OP-EFF-02`
- **Transport / Route & Proof:** Local `stdin`/`stdout` JSON records
- **Limits, Timeouts & Retries:** Work order max 16 KiB, result metadata max 64 KiB; bounded by `deadlineAtMs`
- **Coded failure modes:** `invalid-request`, `version-incompatible`, `stale-revision`, `effect-forbidden`, `deadline-passed`, `internal-defect`

### `OP-WORK-05` — `ci.repair` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `harness`
- **Sender → Recipient / Audience:** Dispatcher ↔ Isolated Local Worker · `local`
- **Hub instance / Subject:** Managed `workId`, `attempt`, `authorityGeneration`, `evidenceRevision` · `(forgeId, repoId, pullId, headSha, provider, runId, runAttempt)`
- **Permission:** Dispatcher holds `work.claim` + consumed `launch` receipt; **no `leaseId` passed to worker**
- **Preconditions:** Confirmed current failing run `(provider, runId, runAttempt)` on `headSha`; `allowedOutputs: ["patch", "evidence"]`
- **State transition / Durable decision point:** Worker returns `ci.proposed` (`patchId`, `patchDigest`, `evidenceId`, `usage`) or `worker.refused`
- **Allowed effects:** Produces local repair patch and verification output; trusted host publisher publishes via `OP-EFF-01`–`OP-EFF-02`
- **Transport / Route & Proof:** Local `stdin`/`stdout` JSON records
- **Limits, Timeouts & Retries:** Work order max 16 KiB, result metadata max 64 KiB; bounded by `deadlineAtMs`
- **Coded failure modes:** `invalid-request`, `version-incompatible`, `stale-revision`, `effect-forbidden`, `deadline-passed`, `internal-defect`

### `OP-WORK-06` — `followup.execute` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `harness`
- **Sender → Recipient / Audience:** Dispatcher ↔ Isolated Local Worker · `local`
- **Hub instance / Subject:** Managed `workId`, `attempt`, `authorityGeneration`, `evidenceRevision` · `(forgeId, repoId, pullId, mergeCommitSha)`
- **Permission:** Dispatcher holds `work.claim` + consumed `launch` receipt; **no `leaseId` passed to worker**
- **Preconditions:** Confirmed actual `mergeCommitSha` (a PR closed without merging starts no follow-up); `allowedOutputs: ["followupVerdict", "patch", "trackerUpdates", "evidence"]`
- **State transition / Durable decision point:** Worker returns `followup.proposed` (verdict matching `followup-verdict.json`, proposed tracker/doc/deferred-issue actions, `usage`) or `worker.refused`
- **Allowed effects:** Proposes follow-up settlement actions locally; trusted host publisher executes approved writes via `OP-EFF-01`–`OP-EFF-02`
- **Transport / Route & Proof:** Local `stdin`/`stdout` JSON records
- **Limits, Timeouts & Retries:** Work order max 16 KiB, result metadata max 64 KiB; bounded by `deadlineAtMs`
- **Coded failure modes:** `invalid-request`, `version-incompatible`, `stale-revision`, `effect-forbidden`, `deadline-passed`, `internal-defect`

### `OP-WORK-07` — `owner.duty` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `harness`
- **Sender → Recipient / Audience:** Owner Dispatcher ↔ Isolated Local Worker · `local`
- **Hub instance / Subject:** Managed `workId`, `attempt`, `authorityGeneration`, `evidenceRevision` · `dutyKind` (`steward | reflection | epic-accept | progress-review | conflict-rate-refresh`)
- **Permission:** Owner dispatcher holds live `ownerLeaseId` + `work.claim` + consumed `launch` receipt; **no `leaseId` or `ownerLeaseId` passed to worker**
- **Preconditions:** Scoped read-only evidence snapshot for the duty
- **State transition / Durable decision point:** Worker returns `owner.duty.proposed` (bounded closed records such as `steward-submission`, reflection entries, epic verdict or conflict-rate summary, plus `usage`) or `worker.refused`
- **Allowed effects:** Produces typed proposals only; trusted owner publisher validates every record and executes permitted effects through `OP-EFF-01`–`OP-EFF-02`
- **Transport / Route & Proof:** Local `stdin`/`stdout` JSON records
- **Limits, Timeouts & Retries:** Work order max 16 KiB, result metadata max 64 KiB; bounded by `deadlineAtMs`
- **Coded failure modes:** `invalid-request`, `version-incompatible`, `stale-revision`, `effect-forbidden`, `deadline-passed`, `internal-defect`

### `OP-WORK-08` — `worker.evidence.refresh` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `harness` / `dispatcher`
- **Sender → Recipient / Audience:** Isolated Local Worker ↔ Dispatcher · `local`
- **Hub instance / Subject:** Worker's bound `(workId, attempt, snapshotId)`
- **Permission:** Worker may request fresh evidence strictly for its own assigned `workId` and `attempt`
- **Preconditions:** Active worker invocation; dispatcher queries hub via `OP-HOST-08` (`world.read`) or verifies current prerequisite on source
- **State transition / Durable decision point:** If prerequisites still match (`headSha`, `baseSha`, `evidenceRevision` compatible), dispatcher returns `worker.evidence.updated` with new `snapshotId` and `evidenceRevision`; if a prerequisite changed (e.g., head moved), dispatcher returns `worker.evidence.superseded`, aborts the worker cleanly and reports `work.result` (`aborted`) so the hub re-evaluates
- **Allowed effects:** Keeps worker evidence current without exposing hub or forge credentials to the worker
- **Transport / Route & Proof:** Local `stdin`/`stdout` JSON request/reply
- **Limits, Timeouts & Retries:** Max 10 refresh calls per attempt; 5s deadline
- **Coded failure modes:** `invalid-request`, `outside-scope`, `stale-revision`, `dependency-unavailable`, `deadline-passed`

### `OP-WORK-09` — `local.unmanaged.run` (`v: 1`)

- **Disposition / Scope:** `retained` · `cutover`
- **Owner:** `harness`
- **Sender → Recipient / Audience:** Person or Agent Plugin → Standalone `jig` Harness directly (no hub, no dispatcher) · `local`
- **Hub instance / Subject:** Unmanaged repository and/or tracker namespace
- **Permission:** Person's own local credentials; **mandatory preflight `OP-ID-11` (`mode.verify`)** proving the target repository and tracker have never been enrolled in a hub (or were drained and removed at a higher `authorityGeneration`)
- **Preconditions:** `OP-WORK-01` harness manifest verified (offline installations retain their last verified local manifest and refuse only managed operations they cannot prove compatible); target confirmed unmanaged
- **State transition / Durable decision point:** Executes local `do-item`, `drive-pr`, `followup` or other skills using existing local records, forge/tracker claims and `plugin/protocol/` chapters
- **Allowed effects:** Direct local execution and publication only on confirmed unmanaged targets; refuses managed targets with `authority-unverified`
- **Transport / Route & Proof:** Local CLI / `stdin`/`stdout` against pinned harness binary
- **Limits, Timeouts & Retries:** Governed by local skill deadlines and `ADR-0021` outbound transport
- **Coded failure modes:** `authority-unverified`, `version-incompatible`, `invalid-request`, `dependency-unavailable`, `deadline-passed`
