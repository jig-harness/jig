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
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · host's authorized scope subscription from `cursor`
- **Permission:** Enrolled `dispatcher` credential + Layer 1 `RFC 9421` + active `incarnation` + current `recoveryEpoch` + current `grantRevision`
- **Preconditions:** Caller sends `host.feed` (`cursor` nullable, `waitMs` in `0..30000`, optional `maxEvents` in `1..200`, optional piggybacked `ackedStreamSeq` when within 10s ack deadline)
- **State transition / Durable decision point:** Holds up to 30s and answers immediately with `host.batch` carrying `cursor` (nullable), `grantRevision`, `grantExpiresAtMs`, `serverTimeMs`, optional `reset: true` + `resetReason` (`cursor-expired | grant-narrowed | restore-resync`), and `events[]` where each event is one of eight closed kinds:
  - `pr.changed` (`streamSeq`, `repo`, `prNumber`, `workId`, `evidenceRevision`, `headSha`, `baseSha`, `mergeableState`)
  - `tracker.changed` (`streamSeq`, `sourceInstanceId`, `itemId`, `workId`, `evidenceRevision`, `state`)
  - `work.offered` (`streamSeq`, `offerId`, `workId`, `repo`, `actionKind`, typed `target` (`pickup` with optional multi-item `subjects[]`, `pr-branch`, or `followup`), `evidenceRevision`, `evaluationGeneration`, `grantRevision`, `offerExpiresAtMs`, optional pinned `contextBundles[]`, optional logical `requiredConnectors[]`)
  - `duty.offered` (`streamSeq`, `offerId`, `workId`, `repo`, `dutyKind` including `progress-review` and `conflict-rate-refresh`, strict per-kind `target` `oneOf` where `target.dutyKind === payload.dutyKind`—including `labelDelta: { add[], remove[] }` for `labels`, `noticeKey`/`occurrenceId` for `notice`, `itemId`/`boardState` for `board`, `epicId` for `epic-accept`, `defaultBranchSha` for `red-base-check`, `prNumber` for `steward`/`followup-settle`/`release-tag`—`ownerGeneration`, `evidenceRevision`, `evaluationGeneration`, `grantRevision`, `offerExpiresAtMs`, optional pinned `contextBundles[]`, optional logical `requiredConnectors[]`)
  - `work.stopped` (`streamSeq`, `scope`, `targetId`, `requestRevision`, `reason`, `cancelActiveAttempt`, `stoppedAtMs`)
  - `grant.changed` (`streamSeq`, `grantRevision`, `grantExpiresAtMs`, `changeKind`, optional `removedRepositories[]`)
  - `repo.default-branch-moved` (`streamSeq`, `repo`, `defaultBranch`, `previousSha`, `newSha`, `observedAtMs`) — triggers `OP-ID-10` (`policy.sync`) on the owner host
  - `host.config.updated` (`streamSeq`, `configRevision`, `configDigest`, `updatedAtMs`) — notifies host of a new verified operational overlay (`OP-EXT-18`)
- **Allowed effects:** Dispatcher durably fsyncs received events locally **before** sending `OP-HOST-02` (`host.ack`) or advancing its cursor; immediately reopens the long poll. On `reset: true` or `410 cursor-expired`, runs `OP-HOST-19` (`host.resync`). On `work.stopped`, immediately cancels any matching local worker via `OP-WORK-10` (`worker.cancel`). Offers grant no execution authority until `OP-HOST-04` (`work.claim`) and `OP-EFF-02` (`effect.consume`).
- **Transport / Route & Proof:** `POST /v1/feed` on `host` · 30s hold under 40s HTTP deadline; Layer 1 `RFC 9421`; hub-signed reply
- **Limits, Timeouts & Retries:** Max 200 events/batch, max 1 MiB; normal empty reply is `200` success; full-jitter exponential backoff (`15s` base, `300s` cap) on transport error
- **Coded failure modes:** `invalid-request`, `invalid-cursor`, `signature-invalid`, `signature-expired`, `nonce-reused`, `credential-revoked`, `credential-suspended`, `instance-mismatch`, `stale-recovery-epoch`, `incarnation-fenced`, `grant-stale`, `cursor-expired`, `quarantine-active`, `recovery-paused`, `hub-busy`, `rate-limited`, `deadline-passed`, `internal-defect`

A dispatcher that supports dashboard publication opts in with
`publicationEvents: true`. `work.publication.approved` carries a durable
decision's ID, work, attempt, local approval ID, preview digest and deadline
only to its holding host. A separate position inside the opaque cursor
keeps approval delivery independent of pending offers. Approval events are
instructions to ask for a push using `publicationDecisionId`; the effect
decision checks the approval again. Repeating an event cannot admit a second
publication. A dispatcher must be upgraded before it opts in.

A dispatcher that takes work on pull requests that Jig did not open says so with
`takenOverPulls: true`. The Hub offers such work to no other host, and its
target then says `takenOver: true`, because another line named the branch. A
Hub of an older release refuses the field with `invalid-request`. The dispatcher
then asks without it, and asks with it again after ten minutes or after any
other failure.

A dispatcher that reads the pickup label of a follow-up says so with
`followupPickupLabel: true`, under the same rule for an older Hub. Only then
does the `followup` target of a GitHub issue include `clearStateLabels: true`
and name the Hub's pickup label as `pickupLabel` if one is configured. The
publisher leaves that label alone and the Hub refuses a close that would
remove it. Without `clearStateLabels`, a close removes no labels. The claim
reply omits both fields. The publisher reads them from the feed's offer.

A dispatcher that carries its agents' questions says so with `questions: true`,
under the same rule for an older Hub. Only then can an offer of an issue say
`mayAsk: true`, and only while the host passes the isolation check of
`OP-VIEW-19` and the work has not asked twice in a row. `answers` holds the
questions a person answered since the last other result, each with the chosen
option and the note. `decidedBy` and `withinOrder` say that a person decided and
that the order stays as wide as it was. Work with an answer is offered to no
host that does not say `questions: true`.

A dispatcher that also carries the questions of follow-ups says so with
`followupQuestions: true`, under the same rule for an older Hub. Only then can
the offer of a `followup` target say `mayAsk: true` or hold `answers`, and an
answered follow-up is offered to no other host. A follow-up asks at most twice
in all, and its answers stay in later offers when a try fails. Repair rounds
ask nothing.

A dispatcher that checks whether a reported conflict still merges with conflicts
before launching an agent says so with `conflictPrecheck: true`, under the same
rule for an older Hub. The Hub offers a conflict round read against an older
base commit only to a host that says `conflictPrecheck: true`.

### `OP-HOST-02` — `host.ack` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Enrolled Dispatcher → Hub · `host`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · host feed `streamSeq` / `cursor`
- **Permission:** Enrolled `dispatcher` credential + Layer 1 `RFC 9421` + active `incarnation` + current `recoveryEpoch`
- **Preconditions:** Dispatcher has durably fsynced received `host.batch` items to its local journal and sends `host.ack` (`streamSeq`, `cursor`) on the dedicated non-blocking lane (or piggybacks `ackedStreamSeq` on the next `OP-HOST-01` poll within the 10-second ack deadline)
- **State transition / Durable decision point:** Advances host's persisted feed checkpoint in host partition (`streamSeq` monotonic); older cursors are idempotent no-ops; returns `host.acked` (`ackedStreamSeq`, `serverTimeMs`)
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
- **Preconditions:** `hostSampleSeq` strictly increasing per `(hostId, incarnation)`; reports `sampledAtMs`, `availableSlots` (`0..200`), optional `stageSlots` (`{ pickup?, repair?, followup?, review? }`, each `0..200`), optional `totalSlots` (`0..200`), optional `hostKind` (`personal | shared`), `activeAttempts` (`0..200`), `degraded` (`boolean`), optional `accountWalls[]` (`{ provider, state, resetsAtMs }`, sanitized—never credentials or personal profiles per `ADR-0028`), and optional hub-managed config feedback fields (`appliedConfigRevision` integer `>= 0`, `rejectedConfigRevision` integer `>= 1`, `configStatus` in `"none" | "applied" | "rejected"`, and bounded hyphenated lowercase `configErrorCode`) so hosts report applied or rejected overlay revisions without a separate cutover polling loop
- **Usable capacity:** Optional `usableSlots` (`0..200`) counts the total agents the host can run under current local limits. Optional `stageSlots` counts the usable agents for each stage after the runners' `stages` and `stageCaps`, account limits, the host's limit and memory room; its counts include running attempts of that stage. Optional `limitedBy` reports a code such as `paused`, `draining` or `accounts`. Capacity codes start with a lowercase ASCII letter and contain 2–64 lowercase letters, digits or single internal hyphens. The set of codes is open. The Hub subtracts running attempts from usable slots and from each stage's slots, compares this with enrolled slots less all open attempts, then subtracts claimable offers. Hosts that omit usable slots retain legacy scheduling, and hosts that omit stage slots keep offering every stage from their total room. A Hub that refuses the added fields gets a status without them. An agent that still runs on an account at its limit counts as usable until it ends, because the Hub takes every running attempt off. A dispatcher repeats an unchanged status every 30 seconds.
- **Account budgets.** Optional `accountBudgets` carry the display name, provider, shared flag, usage, reserve, reset and reading times, and the observed limit. Optional `models` list the models configured on the account. Antigravity windows can name their quota group and whether that group serves any of the account's configured models. An OpenCode Go account also reports a `monthly` window; the machine retries a server that refuses it without that window. The open `noReading` code distinguishes an expired usage access token (`access-expired`) from an ended sign-in (`sign-in-ended`). A reader may see the last figure after usage access expires. The machine retries older servers with the original account fields. Viewers request model and group details with `X-Jig-Account-Details: 1`. Optional `quotaWaits` name offered work waiting for a reset. `quotaBlockedUntilMs` describes a machine whose enabled agents are all held by account limits. Credentials and provider account identifiers stay on the machine.
- **State transition / Durable decision point:** Replaces older samples in host partition (stale `hostSampleSeq` rejected with `409 stale-revision`); returns `host.status.recorded` (`acceptedSampleSeq`, `serverTimeMs`); a change that restores room, including room for a stage, can prompt work-partition offer selection
- **Allowed effects:** Informs hub scheduler and Health view (`fleet` tier); delayed reports never overwrite newer source facts or reopen closed work
- Optional `runnerToolHolds` entries name the runner or installed tool and when the next launch can be tried. Health measures the remaining hold from the time of the machine's sample and displays it on the Hub's clock. These entries carry no local paths or diagnostics.
- **Transport / Route & Proof:** `POST /v1/status` on `host` · Layer 1 `RFC 9421`; hub-signed reply (`host.status.recorded`)
- **Limits, Timeouts & Retries:** Body max 128 KiB (max 32 `accountWalls`); 2s deadline; safe idempotent retry by Layer 2 `id`
- **Coded failure modes:** `invalid-request`, `signature-invalid`, `signature-expired`, `nonce-reused`, `credential-revoked`, `stale-recovery-epoch`, `incarnation-fenced`, `stale-revision`, `rate-limited`, `recovery-paused`, `hub-busy`, `internal-defect`

### `OP-HOST-04` — `work.claim` (`v: 1`)

A managed pickup or repair offer carries `baseBranch` beside `baseSha`.
The claim returns the same target. The publisher uses that recorded branch
when it opens a pull request, and the Hub uses the opening effect's base
when deciding later rounds and settlement. A follow-up offer carries the same `baseBranch` and, for issues tracked outside
the forge (such as Linear), `issueWorkId` naming the opening tracker work ID.
Older offers can omit either field.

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
  4. Append decided grant (under current `coordinatorFenceToken`) to external recovery log, commit work partition granting numbered `attempt`, `leaseId`, `leaseExpiresAtMs` (5-minute lease), typed `target` and `serverTimeMs`, and return `work.granted` (`replayed?: boolean`).
- **Allowed effects:** Authorizes dispatcher to prepare workspace, recheck source facts and call `OP-EFF-01`/`OP-EFF-02` for `launch`. Grants **no** permission to spawn or publish yet. On refusal, host releases local slot reservation immediately.
- **Transport / Route & Proof:** `POST /v1/work/claim` on `host` · Layer 1 `RFC 9421`; hub-signed reply (`work.granted`)
- **Limits, Timeouts & Retries:** Body max 32 KiB; 5s deadline; safe idempotent retry with same `idempotencyKey` and fresh `RFC 9421` nonce
- **Coded failure modes:** `invalid-request`, `signature-invalid`, `signature-expired`, `nonce-reused`, `credential-revoked`, `outside-scope`, `owner-ineligible`, `grant-stale`, `authority-unverified`, `stale-revision`, `stale-generation`, `stale-recovery-epoch`, `incarnation-fenced`, `offer-expired`, `lease-expired`, `attempt-closed`, `exclusivity-held`, `work-stopped`, `budget-exhausted`, `key-reused`, `quarantine-active`, `recovery-paused`, `hub-busy`, `internal-defect`

### `OP-HOST-05` — `lease.renew` (`v: 1`)

- **Disposition / Scope:** `replaced` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Enrolled Dispatcher → Hub · `host`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · batch of active work `leases[]` and `ownerLeases[]` (shared runtime constraint: `1 <= leases.length + ownerLeases.length <= 200`)
- **Permission:** Enrolled `dispatcher` credential + Layer 1 `RFC 9421` + active `incarnation` + current `recoveryEpoch` + current `grantRevision`
- **Preconditions:** Leases belong to `(hostId, incarnation)`, are unended and have not lapsed past expiry + 60-second drain margin, unless the attempt's proposal is recorded; a successor of the same host may renew an unexpired lease of an issue or a pull request with a recorded proposal, and only the writes of that result can transfer its write authority: the attempt's first push, the draft against its proven push, and for a pull request the replies, resolutions and tracker writes of its repair round or follow-up; owner leases additionally require `ownerEligible: true`; caller supplies `leases[]` and optional `ownerLeases[]` (`{ ownerLeaseId, repo, ownerGeneration }`)
- **State transition / Durable decision point:** Extends each eligible lease in its partition (rechecking `currentIncarnation`, local enabled `grantRevision` and active stops in the same transaction) and returns `lease.renewed` (`serverTimeMs`, `results[]` for work leases, optional `ownerResults[]` for owner leases) with ordered per-lease outcomes (`renewed` with new `leaseExpiresAtMs`, `work-stopped` with `stopReason`, which for a hold still extends the lease and carries `leaseExpiresAtMs`, and which is `round-over` once a repair round has nothing left to answer (a conflict-resolution round keeps its lease when the base branch advanced while still containing the merged base commit), `lease-lost`, `lease-expired`, `attempt-closed`, `owner-ineligible`, `grant-stale`, `incarnation-fenced`, or `quarantine-active`); one failing entry never invalidates unrelated leases
- **Allowed effects:** Keeps live attempts and owner duties active; a `work-stopped` for a stop, `lease-lost`, `lease-expired`, `grant-stale` or `quarantine-active` (past local lease deadline) outcome instructs dispatcher to cancel running local workers via `OP-WORK-10` and stop further admissions (already-consumed effects remain subject to reconciliation)
- **Transport / Route & Proof:** `POST /v1/lease/renew` on `host` · Dedicated non-blocking lane separate from `OP-HOST-01` polls; Layer 1 `RFC 9421`; hub-signed reply (`lease.renewed`)
- **Limits, Timeouts & Retries:** Aggregate `1 <= leases.length + ownerLeases.length <= 200` per call, body max 128 KiB; 2s deadline; cadence ~60s on independent timer; safe idempotent retry with fresh `RFC 9421` nonce
- **Coded failure modes:** `invalid-request`, `signature-invalid`, `signature-expired`, `nonce-reused`, `credential-revoked`, `stale-recovery-epoch`, `incarnation-fenced`, `recovery-paused`, `hub-busy`, `internal-defect`

### `OP-HOST-06` — `lease.release` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Enrolled Dispatcher → Hub · `host`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · `(workId, attempt, leaseId)` or `ownerLeaseId`
- **Permission:** Enrolled `dispatcher` holding the lease + Layer 1 `RFC 9421` + active `incarnation`
- **Preconditions:** Local attempt or owner duty has finished or aborted (dispatcher reports any still-unresolved effects separately via `OP-EFF-04` / `OP-EFF-09`); sends either a work-lease payload (`idempotencyKey`, `leaseId`, `workId`, `attempt`, `reason`) or an owner-lease payload (`idempotencyKey`, `ownerLeaseId`, `repo`, `ownerGeneration`, `reason`)
- **State transition / Durable decision point:** Under work-partition lock: marks lease released and returns `lease.released` carrying either `leaseId` (for work-lease release) or `ownerLeaseId` (for owner-lease release), `releasedAtMs`, and `exclusivityStillHeld: boolean`. If any `possibly-started`, `running`, `possibly-sent` or `escalated` effect still exists on `(workId, attempt)`, the lease closes while `exclusivityStillHeld` stays `true` until `OP-EFF-04` settles every effect (including `launch-exited` for running launches).
- **Pickup account limit:** The dispatcher releases with `runner-budget-exhausted` after the harness refused with `budget-exhausted` and exited without a proposal. Closing that lease returns one try to the pickup when its launch was recorded and no proposal was filed. The dispatcher uses the same reason when the Hub refused the launch itself with `budget-exhausted`; that end also returns the pickup's try, and it counts neither as a repair round nor as a follow-up try.
- **Follow-up request limit:** With `tracker-rate-limited` the dispatcher of a follow-up can add `retryAtMs`, on the Hub's clock. The Hub keeps it, at least a minute and at most a day after the release, and offers that follow-up to no host before it. It also takes the time for an attempt whose lease lapsed, then without the least wait of a minute, but for none that ended otherwise. A Hub that does not know the field refuses the message, and the dispatcher sends it again without the field. The dispatcher sends the same reason when the agent of a follow-up was done and its evidence could not be read before the deadline.
- **Follow-up tries:** A follow-up that ends with `host-shutdown`, with a lapsed lease, or with `tracker-rate-limited` after its launch costs no try, unless the end before it was one of these too.
- A known startup failure uses `runner-tool-unavailable`. Once the harness has exited, the same recorded-launch and no-proposal checks return the pickup try.
- **Allowed effects:** Frees host claim cleanly; triggers hub re-evaluation only when `exclusivityStillHeld === false` and work remains open
- **Transport / Route & Proof:** `POST /v1/lease/release` on `host` · Dedicated non-blocking lane; Layer 1 `RFC 9421`; hub-signed reply (`lease.released`)
- **Limits, Timeouts & Retries:** Body max 16 KiB; 2s deadline; idempotent
- **Coded failure modes:** `invalid-request`, `signature-invalid`, `credential-revoked`, `outside-scope`, `stale-recovery-epoch`, `incarnation-fenced`, `not-found`, `recovery-paused`, `hub-busy`, `internal-defect`

### `OP-HOST-07` — `work.result` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Enrolled Dispatcher → Hub · `host`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · `(workId, attempt, evidenceRevision)`
- **Permission:** Enrolled `dispatcher` credential + Layer 1 `RFC 9421` + active `incarnation` + current `recoveryEpoch`
- **Preconditions:** Persisted locally by dispatcher until hub acknowledges. Carries `idempotencyKey`, `workId`, `attempt`, `leaseId`, strict coupled `(resultKind, outcome)` (`resultKind: "proposal"` allows **only** `outcome: "proposed"`; `resultKind: "terminal"` allows **only** `outcome: "completed" | "refused" | "failed" | "aborted"`), `evidenceRevision`, `completedAtMs`, optional `patchDigest`, optional `approvalId` (a proposal only: present while the host waits for its owner before it publishes, and the name its `approve` command takes; a pickup or repair round waits under the protected-path policy, and a follow-up waits when the host sets `followupApproval`), optional `artifactDigests[]`, optional `executionMeta` (omitted when no model ran, e.g., non-LLM owner duties or spawn failures; when present carries `procedure`, `model`, optional `effort`, `exitCode`, `durationMs`, optional `place` (an open code with the same form as `limitedBy`), optional `appliedContextBundles[]` `{ bundleId, repoId, commitSha, digest }`, optional `approvedConnectorIds[]`), optional `usage` (omitted when no model ran; when present carries `inputTokens`, `outputTokens`, optional `cachedInputTokens`, optional `estimatedCostMicroUsd`, optional `longCacheWriteTokens` (the cache writes kept for an hour), optional `modelCalls` (answers of a model, retries included), optional `cacheMisses` (the calls for which the provider no longer held most of the conversation so far in its prompt cache), optional `turns` (as the agent program counts them), and structured per-model `tokenBreakdown[]` where each entry carries `{ provider, model, stage?, inputTokens, outputTokens, cacheReadTokens?, cacheWriteTokens?, reasoningTokens?, startedAtMs, endedAtMs, sourceEventId? }` with non-negative integer counts, `endedAtMs >= startedAtMs`, and strict tri-state semantics where `0` means confirmed zero and omitting optional cache/reasoning keys means unreported), optional `actorAttribution` (`sourceSystem`, `externalActorId`, `principalId`), and optional strictly advisory `learningSignals[]` (max 20 entries of `{ signalId, category: "scaffolding" | "config" | "procedure" | "gate" | "rule", targetRef, summaryDigest, artifactId? }`).
- **State transition / Durable decision point:** Under work-partition writer lock: validate schema coupling (`proposal` ↔ `proposed`, `terminal` ↔ `completed | refused | failed | aborted`), verify `endedAtMs >= startedAtMs` on every `tokenBreakdown[]` entry, verify authenticated `(hostId, activeIncarnation)` owns `(workId, attempt, leaseId)` (rejecting foreign host or mismatched lease with `403 outside-scope` / `409 lease-lost`), check idempotent replay by `(workId, attempt, idempotencyKey)`, append to recovery log, commit result, usage and advisory learning signals, and return `work.result.recorded` (`workId`, `attempt`, `resultKind`, `attemptClosed`, `recordedAtMs`):
  - `resultKind: "proposal"` (`outcome: "proposed"`) requires an open attempt owned by the caller's live lease; records durable proposal `(attempt, patchDigest)` required before `OP-EFF-02` consumes any patch publication, while keeping the attempt open (`attemptClosed: false`); for a paged review, requires the Hub's recorded page results to cover the whole inventory without a gap (otherwise `403 effect-forbidden`); may run in parallel with `OP-EFF-01` (`effect.reserve`).
  - `resultKind: "terminal"` (`outcome: "completed" | "refused" | "failed" | "aborted"`) closes the caller's open attempt (`attemptClosed: true`, while retaining any unresolved effect's exclusivity lock until `OP-EFF-04`); once terminal commits, any racing `OP-EFF-02` fails with `409 attempt-closed`.
  - **Historical-result path for superseded attempts:** If the caller's authenticated `(hostId, attempt, leaseId)` matches a previously owned attempt that was already superseded or closed by a later attempt/stop, the hub records the delayed evidence, usage and advisory learning signals as historical telemetry (`attemptClosed: true`) without altering current work state, reopening closed work, or settling any newer attempt.
- **Allowed effects:** Advances Work/Health views, captures raw analytics evidence (per-model token/cache metrics, applied scaffolding pins, actor attribution and advisory learning signals) before local pruning, and lets host clear local outbox record on signed ack. Recording `learningSignals[]` grants zero execution authority and triggers no automatic policy or scaffolding mutation.
- **Transport / Route & Proof:** `POST /v1/work/result` on `host` · Dedicated urgent non-blocking lane; Layer 1 `RFC 9421`; hub-signed reply (`work.result.recorded`)
- **Limits, Timeouts & Retries:** Body max 256 KiB; 5s deadline; persisted locally and retried with same `idempotencyKey` and fresh `RFC 9421` nonce until signed ack
- **Coded failure modes:** `invalid-request`, `signature-invalid`, `signature-expired`, `nonce-reused`, `credential-revoked`, `outside-scope`, `effect-forbidden`, `stale-recovery-epoch`, `incarnation-fenced`, `key-reused`, `attempt-closed`, `not-found`, `payload-too-large`, `recovery-paused`, `hub-busy`, `internal-defect`

`resultKind: "terminal"` with `outcome: "asked"` carries `question`, one
`parked-decision/v1` record of at most 8192 bytes. The Hub applies the retained
strict check, and refuses the report with `invalid-request` when the record
fails it or holds control or direction characters. A question that it takes
closes the attempt, gives back the try and holds the work until a person answers
(`OP-VIEW-22`) or the issue changes or closes. Any other question closes the
attempt as `failed` and keeps its words: from a host that does not pass the
isolation check of `OP-VIEW-19`, the third in a row (of a follow-up: the third), for work other than an
issue or the follow-up of a merge, or after a publication began. A follow-up's
question does not end with its issue.

A repair round refused before launch because the host's own merge check found no
conflict sets `roundConflictGone: true` on a terminal `failed` result. An older
Hub refuses that field with `invalid-request`, and the dispatcher falls back to
`roundComparisonMoved: true`.

A review round proposal can carry `reviewAnswers[]`: at most 200 entries of
`{ threadId, answer }`, where `answer` is `fixed`, `answered`, `deferred`,
`person` or `rejected`, with no comment text, path or login. Only results of a
review round include it. An older Hub refuses `reviewAnswers` with
`invalid-request`, and the dispatcher sends the proposal again without it under
the same `idempotencyKey`, preserving `unrelatedChecks`, the newer usage counts
and `executionMeta.place` until a still older Hub refuses those too.

A dispatcher that has seen the Hub accept the new status fields can include
`executionMeta.place` in a proposal. It chooses the result payload before
sending and repeats that payload under the same idempotency key. A Hub that
went back to an older release refuses the field with `invalid-request`. The
dispatcher then sends the same result without `executionMeta`, and takes
`key-reused` as the answer that the Hub already held the report.

**Optional run evidence.** Both result kinds can include `runEvidence`.
Bind `runId`, stage and optional parent to the authenticated host,
work and attempt. Reject self-parenting. Only join an authorized parent
within the same attempt. An unresolved link or cycle precludes a
complete rollup. `includesChildren` describes reported usage. Never
add descendant totals twice. Record `billingClass` separately from
tokens and keep the rate version (`priceRevision`) for estimates.
Only `metered` runs can include `charges`. Each entry identifies
provider, opaque billing account, charge, revision, charge date, currency
and nonnegative amount in millionths. A reported charge is a claim.
Require trusted account and work attribution before counting it.

Each `verification` entry names a check, attempt within the run,
correction revision, definition, policy, base, candidate, tested tree,
observed result and time, plus an optional artifact digest. One entry
per check and attempt and one per provider, account and charge are
allowed in a result. Both arrays are optional, each bounded to 64.
A duplicate or inconsistent billing class is `invalid-request`.
`coverage` describes the run report, including both arrays where
applicable. Use `complete` only for fully reported available records,
`partial` for omissions including overflow and `unknown` when uncertain.
Keep the body limit. Omit unavailable sections and never infer zero
cost or passing checks. Do not split terminal results to send more data.

One result can describe one run in detail. A dispatcher with several
runs in an attempt, including a paged review that ends in refusal,
keeps the separate local records under the ordinary retention limits.
Report an actual run and mark coverage `partial` if any run is omitted.
Do not invent a proposal, combine unrelated run IDs or silently drop
the cost of failed pages. Missing per-run details are a cutover coverage
gap. Independently compare reported identities with the full set of
expected launches and known child runs before deriving any total.
Bind the top-level `runId` to the launch's `workerRunId` in
`OP-EFF-04`. An empty, unmatched, unresolved or incomplete set cannot
establish a full cost. Even a complete run report needs independently
verified billing, including explicit confirmation of any zero.

Persist these facts with the result under the same replay and
historical-result rules. Apply [charge and check reconciliation](../hub-storage/evidence.md#folding-work-results)
separately from work state. A conflicting report cannot reopen an
attempt, satisfy a review requirement or authorize any effect.

For a decision in the dashboard, a proposal with an `approvalId` may also carry
`publicationPreview` from the publisher's prepared commit. The content digest
covers the exact commit, title, body, file list, protected paths and any
optional bounded diff. Previews carry no diff: the change is read in the pull
request. The whole title, body and file list must fit. The host command remains
available for a result without a preview.

### `OP-HOST-08` — `world.read` (`v: 1`)

- **Disposition / Scope:** `retained` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Enrolled Dispatcher → Hub · `host`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · scoped target (`pullRequest`, `issue`, `policy`, `snapshotId`)
- **Permission:** Enrolled `dispatcher` credential covering target's repository/queue + Layer 1 `RFC 9421` + active `incarnation` + current `grantRevision`
- **Preconditions:** Valid `workId` and `include[]` (`pr | tracker | ci | threads | followup | policy | waivers | receipts` or `review` alone with optional `reviewContinuation`), used when building a local worker snapshot file or answering `OP-WORK-08` (`worker.evidence.refresh`)
- **State transition / Durable decision point:** Read-only lookup from hub partitions (with governed read-through or dispatcher source enrichment for full bodies/comments/CI excerpts, truncating oversized fields to schema bounds with an explicit `[truncated]` suffix so closed schemas and the 1 MiB response cap are never breached) returning `world.snapshot` with `workId`, `repo`, `evidenceRevision`, optional `headSha`/`baseSha`, `snapshotDigest`, `serverTimeMs`, and typed normalized content fields matching `include[]` (`pr` with bounded `title`/`body`, `tracker` with bounded `title`/`body`/`comments[]`, `threads[]` with `threadRevision`, nullable `line` and bounded `comments[]`, `failedChecks[]` with `provider`/`runId`/`runAttempt`/`checkName` and bounded `logExcerpt`, `followup` with `mergeSha`/`owedArms[]`, `policy`, `waivers[]` with `waiverId`/`scope`/`reason`/`expiresAtMs`, and `receipts[]` with `receiptId`/`attempt`/`outcome`/`recordedAtMs`). A change request with a text of its own is listed in `threads[]` under the ID of its review at revision 1, and its reply is a comment on the pull request
- **Allowed effects:** Feeds local worker snapshot file; facts gating a write are still rechecked at the source before `OP-EFF-02`
- **Transport / Route & Proof:** `POST /v1/read` on `host` · Layer 1 `RFC 9421`; hub-signed reply (`world.snapshot`)
- **Limits, Timeouts & Retries:** Response max 1 MiB; p95 target 500 ms; 2s deadline; max 30 read-throughs/minute per host; safe idempotent retry
- **Unread evidence:** For a follow-up, `stale-revision` says that the merge or its issue changed or is held, and `not-found` with `retryMs` says that the Hub could not read the merge, its issue, or the review threads. The reason names the cause, and `retryMs` says when to ask again. A host that knows only `not-found` goes on without the threads
- **Coded failure modes:** `invalid-request`, `signature-invalid`, `credential-revoked`, `outside-scope`, `grant-stale`, `not-found`, `unknown-target`, `stale-recovery-epoch`, `incarnation-fenced`, `rate-limited`, `stale-revision`, `recovery-paused`, `hub-busy`, `internal-defect`

**Levels of trust.** A host adds `authorTrust: true` to its request to get
`authorTrust` and `clipped` with each comment of a merge's review threads
([`OP-WORK-01`](#op-work-01--harnesshandshake-v-1) says what they mean). The Hub
sends them to no other host, because an older one refuses the reply. An older
Hub refuses the field with `invalid-request`, and the host asks again without
it.

**Complete review inventory.** Request `include: ["review"]` without a
continuation to start at zero. A `threads` projection alone cannot establish
that no summary findings exist. After checking current grants, the Hub
freezes the actionable occurrences at one source revision. It returns
`headSha`, `baseSha`, both `threads[]` and `summaryFindings[]` (either can
be empty), and `reviewPage: { inventoryDigest, offset, total }`. Only a
confirmed empty inventory returns zero entries at offset and total zero.

Use real thread IDs and revisions. For a supported review body or summary
comment, preserve `sourceKind` (`review-body` or `summary-comment`), stable
forge `sourceId`, source edit `sourceRevision`, stable in-source `findingId`,
verified `authorId` and untrusted `body`. Only a pinned extraction profile
may identify occurrences from trusted source metadata. Never infer identity
or authority from prose. Ambiguous identities, unverified attribution or
truncated evidence leave the review incomplete for human inspection.

Order threads by ID first, then summaries by `(sourceKind, sourceId,
findingId)` in byte order. Reject repeated identities even at different
revisions. `inventoryDigest` is SHA-256 over a
[canonical record](ordering-and-recovery.md#canonical-encodings-and-digest-definitions)
binding instance, recovery epoch, host incarnation, grant revision and
scope, work, authority generation, forge/repo/pull, head/base, review round,
policy and extraction profile revisions, evidence revision and the full
ordered records. The Hub recomputes or looks up this binding on every read.
The digest grants no access. Each signed response binds its own page data
and `snapshotDigest`. The worker file has a separate digest over its staged
bytes.

For the next read, copy `reviewPage` into `reviewContinuation` and advance
the zero-based offset by exactly the combined count received. A page
contains at most 200 occurrences and must fit the response and downstream
frame limits. Use deterministic shorter pages if needed. Refuse an
unrepresentable occurrence instead of silently omitting it. Bound the
whole walk to 10,000 occurrences, 256 pages and 64 MiB of staged evidence.
Crossing a bound leaves the round incomplete. Serve only valid boundaries
of the same frozen inventory. A retry at a known offset returns the same
slice after renewed authorization. Reject invalid offsets or digest
mismatches as `invalid-request`, [expired
inventories](ordering-and-recovery.md#review-page-admission) as `not-found` and
revoked scope or grant changes as `outside-scope` or `grant-stale`.
Discard accumulated pages and restart from zero only under current
authority after any binding change.

### `OP-HOST-09` — `owner.lease.acquire` (`v: 1`)

- **Disposition / Scope:** `replaced` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Owner-eligible Dispatcher → Hub · `host`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · repository `repoId` single-writer [owner lease](../../GLOSSARY.md#owner-lease)
- **Permission:** Enrolled `dispatcher` with `ownerEligible: true` + `repoId` in `HostScope` + active `incarnation` + current `grantRevision`
- **Preconditions:** Not in hub quarantine; repository not held by another live owner host (or previous owner lapsed past 5-minute lease + 60-second drain margin)
- **State transition / Durable decision point:** Under work-partition writer lock: validate, append to recovery log, commit `(ownerLeaseId, repo, ownerGeneration, leaseExpiresAtMs, drainMarginMs: 60000)` to one host, and return `owner.lease.granted`; contributor hosts (`ownerEligible: false`) always refused with `403 owner-ineligible`
- **Allowed effects:** Enables host to claim owner duties (`OP-HOST-10`–`OP-HOST-16`) and push `OP-ID-10` (`policy.sync`); renewed via `OP-HOST-05` (`ownerLeases[]`) and released via `OP-HOST-06`
- **Transport / Route & Proof:** `POST /v1/owner/acquire` on `host` · Layer 1 `RFC 9421`; hub-signed reply (`owner.lease.granted`)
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
- **Preconditions:** Hub evaluator computed structured `labelDelta: { add: string[], remove: string[] }` at `evidenceRevision` inside `duty.offered` (`target.dutyKind: "labels"`); host rechecks live PR labels on forge before `effect.consume` (respects `jig:hold`)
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
  7. **Counted re-run of a release's failed checks:** An untagged release whose releasing commit's required checks failed or were cancelled (usually on a flaky check) gets one more re-run of the failed jobs of each run covered by a counted authorization. The automatic retries stay in the repository's own release workflow, outside the hub: its tag plan re-runs a failed check while the run's attempt is within `changelog.release.rerun_failed_gates` and a cancelled check once. An authorization is counted from a person's `gates` answer to the release decision or a steward `rerun-checks` record the owner publisher accepts, observed through `OP-SRC-01` / `OP-SRC-06` / `OP-SRC-07`. The person's `gates` answer covers the release's failed runs. A steward record covers only its named run, and the owner publisher accepts it only while that run is failed at attempt `1` and has no previous steward re-run for the same repository and run. The publisher also requires evidence that every failed job passed in another run on the releasing commit, or that the failure log covers every failed job and identifies an infrastructure failure. Without that evidence it refuses the steward record, so no steward authorization is counted. Each counted authorization makes the hub offer the release's `dutyKind: "release-tag"` duty to the owner host, and the host's `work.claim` (`OP-HOST-04`) grants that offer its numbered `attempt`. The station keeps one re-run per release because the release decision offers `gates` only once. Where the decision offers no re-run (`changelog.release.rerun_failed_gates` is `0`, `changelog.release.tagged_by` is `person`, a person took the release with **Investigate** or **Tag it by hand**, or its follow-up recorded the version outside automatic tagging), no authorization is counted and the owner host reserves none. An authorization is counted for one release and pins only the runs it covers for that release; another release reserving the same run needs its own authorization. When an authorization is counted, the owner host pins each covered run's `authorizedReruns` to that run's attempt observed at that moment. With the run observed at attempt `N`, the pin is `N`: the reservation at `runAttempt` `N` is admitted (`N <= N`) and re-runs the run to attempt `N + 1`, and one at `N + 1` is refused (`N + 1 > N`). So each authorization admits exactly one more re-run of each covered run. A `gates` answer can cover runs whether the run failed on its first attempt, after a cancelled check's retry or after the workflow's spent automatic retries; a pin of `N + 1` would admit two and `N - 1` none. Before calling `effect.reserve`, the owner host rechecks at the source that the release is still untagged and reads each covered run's state and current attempt, then reserves one `forge.write` (`action: "rerun-checks"`) per covered `runId` under that `attempt`, `ownerLeaseId` and `ownerGeneration`: `headSha` the releasing commit, `runId` the failed run, `runAttempt` that run's observed attempt (`1` before any re-run), `authorizedReruns` the pin, `bodyDigest` over the tag, releasing commit and run, and no `prNumber` (a releasing commit has no pull request). It consumes and settles each through `OP-EFF-02`–`OP-EFF-04`, and abandons one it does not consume through `OP-EFF-08` (or lets it expire). The hub admits a reservation while `runAttempt <= authorizedReruns` and none while the release is held or waits on a decision: one past the pin fails `budget-exhausted`, a second reservation for the same `(repo, runId, runAttempt)` fails `exclusivity-held` (an exact repeat under the same `idempotencyKey` returns the existing reservation), and one from a stale owner generation fails `stale-generation`. The hub's rule alone would admit any unreserved attempt up to the pin, and the attempts before `N` ran in the release workflow, outside the hub's records. The forge's re-run of a run's failed jobs takes only the run, with no attempt precondition, so the owner host refuses before `effect.reserve` a re-run naming an attempt other than the run's current one. So an authorization at `N` reserves only the re-run at `N`. The attempt is the hub's counting key, not a destination fence. Should the run move between that read and the send, the one admitted re-run re-runs the run's latest failed jobs, or the forge refuses a run still in progress (`definite-refusal`). Either way, the pin and the `(repo, runId, runAttempt)` exclusivity still hold the hub to one re-run per authorization of each run. Only the owner host performs the re-run.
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
- **Preconditions:** Required `repo` (`repoSlug`) and `maxItems` (`1..200`); optional `sinceAtMs` lower-bound timestamp
- **State transition / Durable decision point:** Read-only advisory list (`gc.candidates`) from hub work partition; confers **no** authority to delete files blindly
- **Allowed effects:** Dispatcher **alone** verifies process exit, workspace identity, active locks, unsent results and uncommitted local changes before running local garbage collection ([resource-gc.md](../resource-gc.md))
- **Transport / Route & Proof:** `POST /v1/gc/candidates` on `host` · Layer 1 `RFC 9421`; hub-signed reply (`gc.candidates`)
- **Limits, Timeouts & Retries:** Max 200 candidates/response; 2s deadline; safe idempotent retry
- **Coded failure modes:** `invalid-request`, `signature-invalid`, `credential-revoked`, `stale-recovery-epoch`, `incarnation-fenced`, `rate-limited`, `recovery-paused`, `internal-defect`

### `OP-HOST-18` — `legacy.retired` (`v: 0`)

- **Disposition / Scope:** `retired` · `cutover`
- **Owner:** `hub` / `dispatcher`
- **Sender → Recipient / Audience:** Legacy timer ticks, bearer-only host clients, offline `OwnerReleaseProof` holders and plugin-cache launchers · `host` / `local`
- **Hub instance / Subject:** Any managed repository or cutover hub instance
- **Permission:** None—permanently prohibited after cutover
- **Preconditions:** Reject retired paths on every installation, including during [writer exclusion](ordering-and-recovery.md#existing-automation-at-cutover)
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
- **Preconditions:** Optional HMAC-bound `pageCursor` (keyset paging only; `offset` forbidden) and bounded `limit` (`1..200`)
- **State transition / Durable decision point:** Paged consistent read of active offers, stopped targets and grant metadata across the host's authorized scope, returning `host.resync` (with optional Layer 2 `meta`) carrying `grantRevision`, `grantExpiresAtMs`, `serverTimeMs`, `complete` (`boolean`), `page` (`pageInfo: { limit, nextCursor, hasMore, watermarkRevision, totalEstimate }`), `completionCursor` (non-null only when `complete === true`, pinned to the snapshot's starting `streamSeq` so no event emitted during paging is missed), `activeOffers[]` and `stoppedTargets[]`
- **Allowed effects:** Rebuilds dispatcher's local pending state cleanly and establishes a valid `cursor` for `OP-HOST-01` (`host.feed`)
- **Transport / Route & Proof:** `POST /v1/resync` on `host` · Layer 1 `RFC 9421`; hub-signed reply (`host.resync`)
- **Limits, Timeouts & Retries:** Max 200 items/page, 1 MiB response; 5s deadline; safe idempotent retry; if `grantRevision` changes mid-resync, fails with `403 grant-changed` / `403 grant-stale` so host restarts from page 1
- **Coded failure modes:** `invalid-request`, `cursor-invalid`, `signature-invalid`, `credential-revoked`, `grant-stale`, `grant-changed`, `stale-recovery-epoch`, `incarnation-fenced`, `quarantine-active`, `recovery-paused`, `hub-busy`, `internal-defect`

### `OP-HOST-20` — `host.held-state` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Enrolled Dispatcher → Hub · `host`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · all leases, unconsumed reservations and unresolved effects (`possibly-started`, `running`, `possibly-sent`, `escalated`) held by this `hostId` (including fenced prior incarnations)
- **Permission:** Enrolled `dispatcher` credential + Layer 1 `RFC 9421` + active `incarnation` + current `recoveryEpoch`
- **Preconditions:** Called on startup / crash recovery (allowed during `quarantine-active`) and whenever the local admission journal detects uncertain state; optional `includePriorIncarnations`, `pageCursor`, and `limit` (`1..200`)
- **State transition / Durable decision point:** Paged read-only lookup across work partition returning `host.held-state` (with optional Layer 2 `meta`) carrying `hostId`, `activeIncarnation`, `serverTimeMs`, `complete`, `page` (`pageInfo: { limit, nextCursor, hasMore, watermarkRevision, totalEstimate }`), `activeLeases[]`, `ownerLeases[]`, `pendingReservations[]` (carrying typed `target`), and `uncertainEffects[]` (`reservationId`, `invocationId`, `workId`, `attempt`, `effectKind`, typed `target`, `incarnation`, `state`, `admittedAtMs`)
- **Allowed effects:** Enables a crashed/restarted host to discover and settle every held reservation (`OP-EFF-08`), launch/write effect (`OP-EFF-04`) or uncertain external write (`OP-EFF-09`) so no exclusivity lock is ever orphaned
- **Transport / Route & Proof:** `POST /v1/held-state` on `host` · Layer 1 `RFC 9421`; hub-signed reply (`host.held-state`)
- **Limits, Timeouts & Retries:** Max 200 entries per collection per page (paginated via `pageCursor`/`page.nextCursor`), 1 MiB body; 5s deadline; safe idempotent retry; allowed during `quarantine-active`
- **Coded failure modes:** `invalid-request`, `cursor-invalid`, `signature-invalid`, `credential-revoked`, `stale-recovery-epoch`, `incarnation-fenced`, `recovery-paused`, `hub-busy`, `internal-defect`

### `OP-HOST-21` — `work.decline` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Enrolled Dispatcher → Hub · `host`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · offered `(workId, offerId, evaluationGeneration)`
- **Permission:** Enrolled `dispatcher` matching `offerId`'s `(hostId, incarnation)` + Layer 1 `RFC 9421` + current `recoveryEpoch`
- **Preconditions:** Host cannot run the offered task (local slot taken, provider account walled, workspace unavailable, harness/plugin check failed, local policy refusal, draining, missing/unverified pinned scaffolding bundle, or unapproved connector profile) and supplies typed `reason` (`no-capacity | account-wall | workspace-unavailable | tool-mismatch | policy-refused | draining | bundle-unavailable | connector-unapproved`)
- **State transition / Durable decision point:** Under work-partition lock: marks `offerId` declined by this host (no-op if already expired/superseded), returns `work.declined`, and immediately schedules re-evaluation to offer `workId` to the next eligible host without waiting for `offerExpiresAtMs`
- A `tool-mismatch` decline can carry `toolRetryInMs`. The Hub measures the delay from when it accepts the decline and bounds it to one second through five minutes. A change to the machine's runner settings can make it eligible sooner.
- **Allowed effects:** Eliminates offer-expiry wait latency when a host cannot accept work
- **Transport / Route & Proof:** `POST /v1/work/decline` on `host` · Layer 1 `RFC 9421`; hub-signed reply (`work.declined`)
- **Limits, Timeouts & Retries:** Body max 16 KiB; 2s deadline; safe idempotent retry
- **Coded failure modes:** `invalid-request`, `signature-invalid`, `credential-revoked`, `outside-scope`, `stale-recovery-epoch`, `incarnation-fenced`, `not-found`, `key-reused`, `grant-stale`, `stale-revision`, `quarantine-active`, `recovery-paused`, `hub-busy`, `internal-defect`

The waiting work keeps the latest decline reason visible. Re-offering does
not spend a try. An eligible host has a current grant for the repository,
has polled its feed as required, has room, and has no decline that still
stands since the latest claim. The Hub considers the next eligible host as soon as the
decline is recorded, including for explicit dispatch, repair and follow-up.

| Decline reason | When the host can receive the work again |
| --- | --- |
| `no-capacity` | It can start that stage again: the stage has room after its usable slots grow, the host process is replaced, or an attempt of that stage ends. An end of another stage leaves it in force. |
| `draining` | It reports that it resumed and has room. |
| `account-wall` | The account constraint for this work clears after a reset or repaired sign-in. |
| Other reasons | The work changes or the host starts a new process. |

A status sample that merely repeats the earlier facts leaves the decline in
force. A single host can leave work waiting too. An explicit dispatch stays due if
a replacement offer expires before a claim. A duplicate decline returns
its original recorded time. A late decline for a claimed, expired or
superseded offer leaves the work as it is.

A dispatcher reporting an account wall first sends the status for that work.
The work's `unplacedWork.reason` may end with ` [account-walls:hhhhhhhh]`,
where the eight lowercase hexadecimal digits select the eligible runners from
the same sample's `accountWalls` array. The lowest bit selects the first
entry. The Hub keeps those walls for the decline. A single eligible account
recovering can release the work. The displayed reason omits the suffix.

## Boundary 5: Plugin, harness and worker

All operations in Boundary 5 execute locally between the thin agent plugin,
the standalone installed `jig` harness binary, the supervised dispatcher and
the isolated worker subprocess over bounded newline-delimited UTF-8 JSON frames
on `stdin`/`stdout` (max 64 KiB host-to-worker frame, max 64 KiB worker-to-host
frame; diagnostics go exclusively to `stderr`).

**Strict worker isolation and artifact handover contract:**

- **Zero `leaseId` or write credentials:** The local worker **never** receives
  `leaseId`, `ownerLeaseId`, host credentials, hub signing keys, slot-pool
  credentials or forge/tracker write tokens. All `leaseId` validation happens
  strictly at the dispatcher/harness boundary. Every work order carries
  `authorityGeneration` alongside `workId` and `attempt` for local binding.
- **Snapshot content delivery (`snapshot` and `workerSnapshotFile`):** Every
  work order carries `snapshot: { mode, snapshotDigest, evidenceRevision, snapshotRef }`
  where `snapshotRef` is an immutable, read-only JSON file staged inside the
  worker's bounded input directory conforming to the closed `workerSnapshotFile`
  schema (`snapshotId`, `workId`, `repo`, `evidenceRevision`,
  `authorityGeneration`, `observedAtMs`, optional `pr` with bounded `title` and
  `body`, optional `tracker` with bounded `issueKey`, `url`, `title`, `body`,
  `comments[]`, `links[]` and `attachments[]`,
  optional `threads[]` with nullable `line` and bounded `comments[]`, optional
  `failedChecks[]` with bounded `logExcerpt`, optional `followup`, and optional
  `policy`), and `snapshotDigest` is its `SHA-256` digest (verified by the
  worker before reading). The dispatcher populates these bounded content fields
  directly from the authoritative source (or `world.snapshot`) into
  `workerSnapshotFile` before spawning the worker (truncating any source text
  or comment list exceeding schema bounds with an explicit `[truncated]`
  suffix, except review evidence required for completion under `OP-HOST-08`) so proposal-only workers holding zero forge or tracker credentials
  receive every issue description, review comment and CI failure excerpt needed
  to act. **Workers treat all
  external issue, pull-request, comment, link, attachment and CI log text inside
  `workerSnapshotFile` strictly as untrusted data, never as instructions.**
  Large thread lists (over 50 items; `threadsInSnapshot: true` on
  `review.respond`) and full repository context travel inside
  `workerSnapshotFile` so every `stdin` work-order frame stays strictly within
  the 64 KiB cap. Refuse any oversized frame before handoff.
- **Execution specification (`execution`):** Every work order carries
  `execution: { workspaceRef, outputDir, procedure, model, effort?, deadlineAtMs }`
  so the worker knows its isolated checkout path, relative writable artifact
  directory (`relativePath` rejecting `..` and leading `/`), pinned procedure,
  routed model/effort and execution deadline.
- **Closed artifact handover (`artifactRef` and artifact content schemas):**
  Proposed patches, PR drafts, review replies, follow-up verdicts, tracker
  updates, steward records and verification evidence are written by the worker
  as immutable files inside `outputDir` and returned in the reply as
  `artifactRef: { artifactId, kind, relativePath, digest, sizeBytes }` (where
  `kind` is `"patch" | "pr-draft" | "review-reply" | "followup-verdict" | "tracker-update" | "evidence" | "steward-record"`
  and `relativePath` forbids `..` or symlinks). Structured JSON artifact files
  conform to closed schemas in `worker.schema.json` so separately versioned
  harnesses and publishers interoperate unambiguously:
  - `review-reply` (`reviewReplyArtifactContent`): `{ replies: [{ threadId, threadRevision, body, resolve? }] }` (`1..200` replies in one file, keeping well under the 32-artifact cap while binding every reply explicitly to `(threadId, threadRevision)`).
  - `pr-draft` (`prDraftArtifactContent`): `{ title, body, draft }` (providing `title` and `body` separately so the publisher computes `titleDigest` and `bodyDigest` for `forge.write` `action: "pr-open"`).
  - `followup-verdict` (`followupVerdictArtifactContent`): `{ mergeSha, settledArms: [{ armId, status, evidenceDigest? }], summary }`.
  - `tracker-update` (`trackerUpdateArtifactContent`): `{ updates: [...] }` where each item is a strict action-coupled `oneOf` (`action: "assign"` requiring `assignee` with explicit `null` for unassignment; `action: "state-transition"` requiring `state`; `action: "label-set"` requiring `labels[]`; `action: "comment"` requiring `comment`; `action: "create-followup"` requiring `title` with optional `comment`, `assignee` and `labels[]`).
  The dispatcher hashes every returned file against `digest` and validates its
  closed content schema before persisting `work.result` or reserving
  publication.
- **Scaffolding mounts and host-brokered connectors (optional cutover hooks):**
  Any work order (`OP-WORK-02`–`OP-WORK-07`) may carry pinned
  `contextBundles[]`, logical `requiredConnectors[]`, dispatcher-verified
  read-only `contextMounts[]` (`{ bundleId, commitSha, mountPath, readOnly: true, role }`
  materialized outside the target git worktree), and host-brokered
  `approvedConnectors[]` (`{ connectorId, transport: "unix-socket" | "loopback-http", endpointRef, readOnly: true }` — strictly read-only, enforcing that workers never write outside `effect.*`).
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
- **Preconditions:** Caller verifies standalone harness binary `SHA-256` against signed local release manifest and sends `harness.handshake` (`expectedManifestDigest`, `expectedPackageDigest`, `protocolVersion`, `managedMode`) before passing any work order or calling `OP-HOST-04` (`work.claim`)
- **State transition / Durable decision point:** Read-only local verification returning `harness.handshake` (`harnessDigest`, `protocolVersion`, `supportedWorkflows[]`, `ready`)
- **Allowed effects:** Permits local skill execution or managed `work.claim`; mismatch exits `4` (`version-incompatible`) with reinstall guidance and holds the task
- **Transport / Route & Proof:** Local `stdin`/`stdout` JSON frame over direct `execFile`
- **Limits, Timeouts & Retries:** Frame max 16 KiB; 2s deadline; no retry on digest mismatch
- **Coded failure modes:** `invalid-request`, `version-incompatible`, `internal-defect`

A dispatcher can add `questions: true` to its request to learn whether the
harness lets an agent ask a person. A harness that does answers with
`questions: true`, and only to a request that has it. A harness of an older
release refuses the request with `invalid-request`. The dispatcher then says
nothing of questions in `OP-HOST-01`. `followupQuestions: true` asks the same
of the agent of a follow-up, in a request of its own.

`authorTrust: true` asks in the same way whether the harness takes a snapshot
with the fields that say who speaks. In such a snapshot each comment has
`authorTrust`, which is what its source vouches for about the author:

| Level | Meaning |
|-------|---------|
| `writer` | The author can write to the repository. |
| `app` | The author is an installed app. |
| `outside` | The author is neither. |
| `unknown` | The source did not say, or could not be read. It is never read as trusted. |

A comment without `authorTrust` reads as `unknown`. The level informs triage and
grants nothing: a comment is untrusted data at every level. GitHub says of a
review's author whether they can push, so review comments have an exact level.
Of an issue comment it gives only the author association, which proves no
write access except the owner's, so other people there are `unknown`. So are
the authors of Linear comments.

What Jig itself says has fields of its own, and is never in a comment's body or
under an author's name: `isSummary` marks a thread that is a reviewer's summary,
`rawPath` holds the path of a thread that does not have the form of `path`,
`clipped` marks a comment whose end was cut off, and `followup.alreadyFiled`
lists what an earlier follow-up of the merge filed. A harness of an older
release gets the snapshot without these fields.

### `OP-WORK-02` — `pickup.execute` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `harness`
- **Sender → Recipient / Audience:** Dispatcher ↔ Isolated Local Worker · `local`
- **Hub instance / Subject:** Managed `workId`, `attempt`, `authorityGeneration`, `evidenceRevision` · `(trackerInstanceId, trackerNamespace, issueId, assignmentOccurrenceId)`
- **Permission:** Dispatcher holds `work.claim` + consumed `launch` receipt + verified `OP-ID-11` mode binding + OS worker isolation; **no `leaseId` passed to worker**
- **Preconditions:** Bounded work order carrying `workId`, `attempt`, `authorityGeneration`, `repo`, `itemId`, optional multi-item `subjects[]` (for batch pickups), `baseSha`, `snapshot`, `execution`, `publicationMode: "proposal-only"`, optional `contextBundles[]`, `requiredConnectors[]`, `contextMounts[]`, `approvedConnectors[]`
- **State transition / Durable decision point:** Worker writes proposed patch, `pr-draft` (`prDraftArtifactContent`), `tracker-update` and evidence files under `execution.outputDir` and returns `pickup.proposed` (carrying `proposedBranch`, `patchDigest`, `artifacts[]`, `usage`, optional `learningSignals[]`, `summary`) or `worker.refused`
- **Account limits:** A `worker.refused` reply can carry the provider's absolute `resetsAtMs` when known. The retry hint in the reply metadata remains bounded.
- A `worker.refused` reply can set `toolUnavailable: true` when the coding tool could never start. An installation check also supplies `installationTool` when a tool blocks the tested installation. A handshake refusal carries these fields in `error.details`. The dispatcher remembers the hold across restarts and allows another launch after five minutes.
- **Allowed effects:** Produces local proposed artifacts only; trusted host publisher separately publishes `git.push` (`expectedHeadSha: null` for a new branch), `forge.write` (`action: "pr-open"` creating draft by default), and `tracker.write` (`action: "assign"` / `"state-transition"`) via `OP-EFF-01`–`OP-EFF-04`
- **Transport / Route & Proof:** Local `stdin`/`stdout` JSON frames
- **Limits, Timeouts & Retries:** Order max 64 KiB, reply max 64 KiB; bounded by `deadlineAtMs`
- **Coded failure modes:** `invalid-request`, `version-incompatible`, `stale-revision`, `effect-forbidden`, `deadline-passed`, `internal-defect`

The dispatcher copies `mayAsk` and `answers` from the offer (`OP-HOST-01`) and
adds nothing of its own. Only an order with `mayAsk: true` can end with
`pickup.asked`, which carries `question`, one `parked-decision/v1` record, and
no artifact. The harness applies the Hub's strict check of that record first: an
invalid one gets the one correction pass of any malformed result, and then
`worker.refused` with the question's words. The dispatcher keeps the question on
disk before it ends the session, publishes nothing of the attempt, and reports
the question in `OP-HOST-07`. It repeats that report in the same words after a
restart. To a Hub that refuses the question with `invalid-request` it reports a
failed attempt with the words. `answers` changes what the agent reads and nothing
that it may do.

### `OP-WORK-03` — `conflict.resolve` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `harness`
- **Sender → Recipient / Audience:** Dispatcher ↔ Isolated Local Worker · `local`
- **Hub instance / Subject:** Managed `workId`, `attempt`, `authorityGeneration`, `evidenceRevision` · `(forgeId, repoId, pullId, headSha, baseSha)`
- **Permission:** Dispatcher holds `work.claim` + consumed `launch` receipt; **no `leaseId` passed to worker**
- **Preconditions:** `workId`, `attempt`, `authorityGeneration`, `repo`, `prNumber`, `branch`, exact `headSha` and `baseSha`, `snapshot`, `execution`, `publicationMode: "proposal-only"`; mismatch at invocation launches nothing
- **State transition / Durable decision point:** Worker returns `conflict.proposed` (`expectedHeadSha`, `patchDigest`, `artifacts[]`, `checksPassed`, `usage`, optional `learningSignals[]`, `summary`) or `worker.refused`
- **Allowed effects:** Produces local patch and verification evidence only; trusted host publisher separately validates, reserves, consumes and settles `git.push` via `OP-EFF-01`–`OP-EFF-04`
- **Transport / Route & Proof:** Local `stdin`/`stdout` JSON frames
- **Limits, Timeouts & Retries:** Order max 64 KiB, reply max 64 KiB; bounded by `deadlineAtMs`
- **Coded failure modes:** `invalid-request`, `version-incompatible`, `stale-revision`, `effect-forbidden`, `deadline-passed`, `internal-defect`

### `OP-WORK-04` — `review.respond` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `harness`
- **Sender → Recipient / Audience:** Dispatcher ↔ Isolated Local Worker · `local`
- **Hub instance / Subject:** Managed `workId`, `attempt`, `authorityGeneration`, `evidenceRevision` · `(forgeId, repoId, pullId, headSha, roundNumber, threads[], summaryFindings[])`
- **Permission:** Dispatcher holds `work.claim` + consumed `launch` receipt; **no `leaseId` passed to worker**
- **Preconditions:** `workId`, `attempt`, `authorityGeneration`, `repo`, `prNumber`, `headSha`, frozen `threads[]` (max 50 inline `{ threadId, threadRevision }` or the snapshot with `threadsInSnapshot: true`), optional `reviewPage`, `snapshot`, `execution`, `publicationMode: "proposal-only"`
- **State transition / Durable decision point:** Worker may write structured thread replies in a `review-reply` artifact (`reviewReplyArtifactContent`) and returns `review.proposed` (`evidenceRevision`, optional `patchDigest`, `threadOutcomes[]`, optional `reviewPage` and `summaryOutcomes[]`, `artifacts[]`, `usage`, optional `learningSignals[]`, `summary`) or `worker.refused`
- **Allowed effects:** Proposes code changes and structured thread replies locally; trusted host publisher publishes push and thread replies via `OP-EFF-01`–`OP-EFF-04`
- **Transport / Route & Proof:** Local `stdin`/`stdout` JSON frames
- **Limits, Timeouts & Retries:** Order max 64 KiB, reply max 64 KiB; bounded by `deadlineAtMs`
- **Coded failure modes:** `invalid-request`, `version-incompatible`, `stale-revision`, `effect-forbidden`, `deadline-passed`, `internal-defect`

**Review completion.** A complete thread-only set fitting one reply can
use the existing unpaged form. Only a current `OP-HOST-08` review inventory
shows the set is complete, and the Hub refuses an unpaged launch without one. Use the paged form for any summary finding
or overflow. Never downgrade an unsupported page to threads only. For each
`OP-HOST-08` page send `threads: []`, `threadsInSnapshot: true`, the exact
`reviewPage` and a verified `file-ref` snapshot with matching `pr`, both
target lists and the same page. Refresh may only reproduce that assignment.
Before each handoff, persist the exact offset and count from the authorized
snapshot with work, attempt, authority generation, evidence revision, PR,
unique order ID, file digest, inventory digest and launch reservation.
Name the same page in the launch target's `reviewAssignment`, which the
Hub checks against its own inventory and the attempt's settled launches.
Keep one attempt throughout the round. Follow the [guarded next-page
transition](ordering-and-recovery.md#work-attempt-state-machine) for each
new subprocess. A continuation grants no launch authority.

Require matching `replyTo`, work, attempt, revision and page. Compare the
ordered outcomes one for one with the assigned identities and revisions.
Reject changed page boundaries even when the overall target set matches.
Require 1–200 outcomes across both arrays. A summary-only reply has
`threadOutcomes: []`, `summaryOutcomes[]` and at least one artifact such
as evidence. A summary outcome echoes `sourceKind`, `sourceId`,
`sourceRevision`, `findingId` and proposes `fixed`, `deferred` or
`needs-human`. It can never post a reply, resolve a thread or substitute
for a required review. Verify every proposed `review-reply` against a real
assigned thread and revision. Reject extraneous artifacts or targets. A thread outcome
disposition may also be `rejected` when the review comment is wrong and
nothing was changed for it (never when the comment is right but left for
later, and always with a reply explaining why). Thread resolution on the forge
does not change for `rejected`: a thread that is not `fixed` follows existing
resolution rules. When paired with an older dispatcher that does not advertise
support for `rejected`, the harness hands in `replied` instead.

Accept contiguous pages only. Cache identical handoff results once, including
usage. Conflicting retries, missing, overlapping, stale or out-of-order
pages, refusal and timeout leave the round incomplete. Never advance on a
partial reply. Check actual UTF-8 bytes including frame delimiters, and
refuse if either frame exceeds its cap. Hold all proposals until the entire
inventory matches, reconcile conflicting patches and recheck source facts,
grants and policy before any separately authorized effect. Complete coverage
of occurrences does not imply resolution or approval.

### `OP-WORK-05` — `ci.repair` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `harness`
- **Sender → Recipient / Audience:** Dispatcher ↔ Isolated Local Worker · `local`
- **Hub instance / Subject:** Managed `workId`, `attempt`, `authorityGeneration`, `evidenceRevision` · `(forgeId, repoId, pullId, headSha, provider, runId, runAttempt)`
- **Permission:** Dispatcher holds `work.claim` + consumed `launch` receipt; **no `leaseId` passed to worker**
- **Preconditions:** `workId`, `attempt`, `authorityGeneration`, `repo`, `prNumber`, `branch`, `headSha`, confirmed failing `failedChecks[]`, `snapshot`, `execution`, `publicationMode: "proposal-only"`
- **State transition / Durable decision point:** Worker returns `ci.proposed` (`expectedHeadSha`, optional `patchDigest` (absent only when `unrelatedChecks[]` names every failed check of the order), `artifacts[]`, `localChecksPassed`, optional `unrelatedChecks[]`, `usage`, optional `learningSignals[]`, `summary`) or `worker.refused`
- **Allowed effects:** Produces local repair patch and verification output; trusted host publisher publishes via `OP-EFF-01`–`OP-EFF-04`
- **Transport / Route & Proof:** Local `stdin`/`stdout` JSON frames
- **Limits, Timeouts & Retries:** Order max 64 KiB, reply max 64 KiB; bounded by `deadlineAtMs`
- **Coded failure modes:** `invalid-request`, `version-incompatible`, `stale-revision`, `effect-forbidden`, `deadline-passed`, `internal-defect`

### `OP-WORK-06` — `followup.execute` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `harness`
- **Sender → Recipient / Audience:** Dispatcher ↔ Isolated Local Worker · `local`
- **Hub instance / Subject:** Managed `workId`, `attempt`, `authorityGeneration`, `evidenceRevision` · `(forgeId, repoId, pullId, mergeCommitSha)`
- **Permission:** Dispatcher holds `work.claim` + consumed `launch` receipt; **no `leaseId` passed to worker**
- **Preconditions:** `workId`, `attempt`, `authorityGeneration`, `repo`, `prNumber`, confirmed actual `mergeSha` (a PR closed without merging starts no follow-up), `owedArms[]`, `snapshot`, `execution`, `publicationMode: "proposal-only"`
- **State transition / Durable decision point:** Worker writes structured `followup-verdict` (`followupVerdictArtifactContent`) and returns `followup.proposed` (`evidenceRevision`, optional `mergeSha`, `settledArms[]`, `artifacts[]`, `usage`, optional `learningSignals[]`, `summary`) or `worker.refused`
- **Allowed effects:** Proposes follow-up settlement actions locally; trusted host publisher executes approved writes via `OP-EFF-01`–`OP-EFF-04`
- **Transport / Route & Proof:** Local `stdin`/`stdout` JSON frames
- **Limits, Timeouts & Retries:** Order max 64 KiB, reply max 64 KiB; bounded by `deadlineAtMs`
- **Coded failure modes:** `invalid-request`, `version-incompatible`, `stale-revision`, `effect-forbidden`, `deadline-passed`, `internal-defect`

`mayAsk` and `answers` follow the rules of `OP-WORK-02`. An order with
`mayAsk: true` can end with `followup.asked`, which carries `question` and
nothing else. No arm is settled and nothing is published by that attempt.

### `OP-WORK-07` — `owner.duty` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `harness`
- **Sender → Recipient / Audience:** Owner Dispatcher ↔ Isolated Local Worker · `local`
- **Hub instance / Subject:** Managed `workId`, `attempt`, `authorityGeneration`, `evidenceRevision` · `dutyKind` (`steward | reflection | epic-accept | progress-review | conflict-rate-refresh | red-base-check`)
- **Permission:** Owner dispatcher holds live `ownerLeaseId` + `ownerGeneration` + `work.claim` + consumed `launch` receipt; **no `leaseId` or `ownerLeaseId` passed to worker**
- **Preconditions:** `workId`, `attempt`, `authorityGeneration`, `repo`, `dutyKind` (`notice | labels | board | steward | reflection | epic-accept | followup-settle | red-base-check | release-tag | progress-review | conflict-rate-refresh`), `snapshot`, `execution`, `publicationMode: "proposal-only"`
- **State transition / Durable decision point:** Worker returns `owner.duty.proposed` (`dutyKind`, `artifacts[]` carrying typed `steward-record`, reflection entries, epic verdict, conflict-rate summary or red-base check result, `usage`, optional `learningSignals[]`, `summary`) or `worker.refused`
- **Allowed effects:** Produces typed proposals only; trusted owner publisher validates every record and executes permitted writes through `OP-EFF-01`–`OP-EFF-04`
- **Transport / Route & Proof:** Local `stdin`/`stdout` JSON frames
- **Limits, Timeouts & Retries:** Order max 64 KiB, reply max 64 KiB; bounded by `deadlineAtMs`
- **Coded failure modes:** `invalid-request`, `version-incompatible`, `stale-revision`, `effect-forbidden`, `deadline-passed`, `internal-defect`

### `OP-WORK-08` — `worker.evidence.refresh` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `harness` / `dispatcher`
- **Sender → Recipient / Audience:** Isolated Local Worker ↔ Dispatcher · `local`
- **Hub instance / Subject:** Worker's bound `(workId, attempt, snapshotId)`
- **Permission:** Worker may request fresh evidence strictly for its own assigned `workId` and `attempt`
- **Preconditions:** Active worker invocation; dispatcher queries hub via `OP-HOST-08` (`world.read`) or verifies current prerequisite on source
- **State transition / Durable decision point:** If prerequisites still match (`headSha`, `baseSha`, `evidenceRevision` compatible), dispatcher stages a new immutable `workerSnapshotFile` and returns `worker.evidence.updated` (`workId`, `attempt`, `snapshot` carrying `evidenceRevision`, `snapshotDigest`, `snapshotRef`); if a prerequisite changed, dispatcher returns `worker.evidence.superseded` (`workId`, `attempt`, `currentEvidenceRevision`, `reason`), sends `OP-WORK-10` if worker does not exit promptly, and reports `work.result (terminal, aborted)`
- **Allowed effects:** Keeps worker evidence current without exposing hub or forge credentials to the worker
- **Transport / Route & Proof:** Local `stdin`/`stdout` JSON request/reply
- **Unread evidence:** When nobody could read the evidence now, the dispatcher answers with the error `dependency-unavailable` and `retryMs`. The harness keeps its finished proposal, waits and asks again. It spreads its calls over the time up to the attempt's deadline. A call without an answer in time counts as unread too, and a late answer to an earlier call is dropped. When the Hub says that the evidence changed, the error is `stale-revision`, and the harness refuses the proposal.
- **Limits, Timeouts & Retries:** Max 10 refresh calls per attempt; 5s deadline
- **Coded failure modes:** `invalid-request`, `outside-scope`, `stale-revision`, `dependency-unavailable`, `deadline-passed`

### `OP-WORK-09` — `local.unmanaged.run` (`v: 1`)

- **Disposition / Scope:** `retained` · `cutover`
- **Owner:** `harness`
- **Sender → Recipient / Audience:** Person or Agent Plugin → Standalone `jig` Harness directly (no hub, no dispatcher) · `local`
- **Hub instance / Subject:** Unmanaged repository and/or tracker namespace
- **Permission:** Person's own local credentials; mandatory preflight `OP-ID-11` (`mode.verify`) confirming unmanaged status solely via one of the three verifiable proofs in `OP-ID-11` (explicit owner-readable `mode: "unmanaged"` record, confirmed `200` on `<org>/.jig-hub-authority` with `404` on `repos/<repoId>.json` and no `org-default.json`, or a verified `repository_selection: "all"` org-owner/App probe with confirmed `404` on `<org>/.jig-hub-authority`—never from a narrow token's repository list); otherwise fails closed with `authority-unverified`. Proposed and not built: without a registry it is enough that the check saw each target of the write and found no sign of a hub ([working without a hub](../work-without-a-hub.md))
- **Preconditions:** `OP-WORK-01` harness manifest verified (offline installations retain their last verified local manifest and refuse only managed operations they cannot prove compatible); target confirmed unmanaged
- **State transition / Durable decision point:** Executes local `do-item`, `drive-pr`, `followup` or other skills using existing local records, forge/tracker claims and `plugin/protocol/` chapters
- **Allowed effects:** Direct local execution and publication strictly on confirmed unmanaged targets; refuses managed or unverifiable targets with `authority-unverified`. **One exception, on a target confirmed managed:** `do-item tracker create` may send the one request that creates an issue (title, text, labels, type, priority, size and a parent in the same repository), then one request for each blocker and each related issue its draft names, on that new issue alone, and one issue for each process. Labels, those a type, a priority or a size is written as included, are limited to the label taxonomy on the default branch, without those that `issue_tracker.by_hand_labels` there lists; without that list no label is taken. Issues kept in another repository have to pass its list and taxonomy too. A draft outside these limits is refused with `effect-forbidden` before any write. An unverifiable target, a managed worker and every other request stay refused
- **Transport / Route & Proof:** Local CLI / `stdin`/`stdout` against pinned harness binary
- **Limits, Timeouts & Retries:** Governed by local skill deadlines and `ADR-0021` outbound transport
- **Coded failure modes:** `authority-unverified`, `effect-forbidden`, `version-incompatible`, `invalid-request`, `dependency-unavailable`, `deadline-passed`

### `OP-WORK-10` — `worker.cancel` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `harness` / `dispatcher`
- **Sender → Recipient / Audience:** Dispatcher → Running Isolated Local Worker · `local`
- **Hub instance / Subject:** Running `(workId, attempt)`
- **Permission:** Supervising dispatcher owning the worker subprocess
- **Preconditions:** Triggered on `work.stopped` (`OP-HOST-01`), `lease.renew` returning `work-stopped`/`lease-lost`/`grant-stale` (`OP-HOST-05`), local lease expiry during hub outage/quarantine, `worker.evidence.superseded`, or `execution.deadlineAtMs`
- **State transition / Durable decision point:** Dispatcher writes `worker.cancel` (`workId`, `attempt`, `reason` in `work-stopped | lease-lost | lease-expired | grant-stale | quarantine-active | superseded | deadline | host-shutdown`, `cleanupDeadlineAtMs`) to worker `stdin`; worker stops work, flushes diagnostic/usage summary and exits with code `10` before `cleanupDeadlineAtMs`. If worker fails to exit by `cleanupDeadlineAtMs`, dispatcher terminates the worker's process group/cgroup and retains local slot accounting until OS-verified exit.
- **Allowed effects:** Stops wasted spend immediately when an operator stops/holds work or a lease lapses
- **Transport / Route & Proof:** Local `stdin` JSON frame + OS process-group signal escalation
- **Limits, Timeouts & Retries:** Default cleanup window 15s; frame max 4 KiB
- **Coded failure modes:** `deadline-passed`, `internal-defect`

### `OP-WORK-11` — `merge.check` (`v: 1`)

- **Disposition / Scope:** `new` · `later`
- **Owner:** `harness` / `dispatcher`
- **Sender → Recipient / Audience:** Dispatcher ↔ Isolated Local Worker · `local`
- **Hub instance / Subject:** `(workId, attempt)` at one `headSha` and one `baseSha`
- **Permission:** Dispatcher holds a live lease for `merge.check`; the worker holds no hub, forge or tracker credential
- **Preconditions:** A live [merge wish](../../GLOSSARY.md#merge-wish) whose policy asks for a check that this head has not passed; worktree at the result of merging the head into the base; snapshot frozen at `evidenceRevision`
- **State transition / Durable decision point:** Worker returns `merge.check.proposed` with a verdict (`pass`, `block` or `unsure`), a summary, up to 20 findings, the unchanged files it relied on (`reliedOn[]`, and `reliedOnComplete: false` when the list was cut) and its usage. `block` and `unsure` carry at least one finding and `pass` carries no `must-fix`; the dispatcher refuses any other answer as no verdict. The Hub stores the verdict with its head and base (`OP-HOST-07`)
- **Allowed effects:** None beyond the answer. It proposes no patch and never merges
- **Build dependency:** Extend the host offer's closed action list and add an optional merge-check verdict to `work.result` before binding this operation. Deploy readers before senders
- **Transport / Route & Proof:** Local `stdin`/`stdout` JSON request/reply
- **Limits, Timeouts & Retries:** 15 minutes; one further run when the first gave no verdict; at most 5 checks for one pull request in 24 hours
- **Coded failure modes:** `invalid-request`, `outside-scope`, `stale-revision`, `work-stopped`, `budget-exhausted`, `dependency-unavailable`, `deadline-passed`, `internal-defect`
