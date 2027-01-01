# Operation catalog: Consequential actions and extensions

Detailed specifications for Boundary 6 (unified consequential action admission,
conditional abandonment, four-way settlement/reconciliation, escalation,
delegated merge, authority transfer and grant propagation) and Boundary 7
(post-cutover extensions including Slack notifications, the chat bridge and hierarchical
teams). See [catalog.md](catalog.md) for the master index and field definitions.

## Boundary 6: Consequential actions

Every process launch and every external publication in managed mode follows one
unified protocol (`effect.reserve`, `effect.consume`, `effect.abandon`,
`effect.status`, `effect.reconcile`, `effect.escalate`) parameterized by a
closed `effectKind` with effect-specific typed `target` and settlement proofs:

| `effectKind` | What it admits | Required typed `target` fields | Source precondition enforced at destination | Required `appliedProof` on `confirmed-applied` |
| --- | --- | --- | --- | --- |
| `launch` | One local worker process spawn by the dispatcher | `workflow`, `model`, `workspaceDigest`, `bindingAuthorityGeneration`; a paged review adds `reviewAssignment` (`inventoryDigest`, `offset`, `count`, `total`, `orderId`, `assignmentDigest`, `predecessorReservationId`) | Host-local single-writer admission journal + verified OS/runtime confinement + Hub [review page admission](ordering-and-recovery.md#review-page-admission) | `launch-started` (`workerRunId`, `startedAtMs`) moves `possibly-started` → `running`; `launch-exited` (`workerRunId`, `exitCode`, `zeroLiveProcesses: true`, `exitedAtMs`, and for a paged review an optional `reviewPageResult` with `assignmentDigest` and `resultDigest`) moves `running` → `settled` and releases launch exclusivity |
| `git.push` | One git branch push by the trusted host publisher | `repo`, `branch`, `expectedHeadSha` (`gitSha40`, or `null` when creating a new branch on pickup), `expectedNewHeadSha`, `patchDigest`, `bindingAuthorityGeneration` | Git atomic compare-and-swap (`--force-with-lease` / expected old object ID or all-zero object ID for new branch) | `git-push-applied`: `observedCommitSha` (`=== expectedNewHeadSha`), `observedAtMs` |
| `forge.write` | One draft PR open (`pr-open`, creates draft by default), ready-for-review promotion (`pr-ready`), comment, label update, review reply, release tag, or one counted re-run of a run's failed checks (`rerun-checks`, on a pull request or a releasing commit; a release's counted re-run runs under the `release-tag` duty, [`OP-HOST-16`](catalog-host-and-worker.md#op-host-16--dutymaintenance-v-1) item 7) | `pr-open`: `action`, `repo`, `baseBranch`, `headBranch`, `titleDigest`, `bodyDigest`, `bindingAuthorityGeneration`; existing PR: `action` (`pr-ready | comment | reply-thread | resolve-thread | label-set | release-tag`), `repo`, `prNumber`, `bodyDigest`, `bindingAuthorityGeneration`, optional `threadId`/`threadRevision`; `rerun-checks`: `action`, `repo`, `headSha` (the commit the checks ran on), `runId` (the forge's run whose failed jobs re-run), `runAttempt` (that run's observed attempt, `1` before any re-run), `authorizedReruns` (the counted authorization, at least `1`), `bodyDigest`, `bindingAuthorityGeneration`, optional `prNumber` (absent for a releasing commit) | Fresh source recheck; idempotent marker/occurrence key | `forge-write-applied`: `forgeRecordId`, `observedAtMs`, and for `pr-open` the `pullRequest` (`repo`, `baseBranch`, `headBranch`, `headCommitSha`), which the Hub compares with the reservation and with the settled `git.push` of that branch |
| `tracker.write` | One tracker issue assignment (`assign`), transition, label update, comment or follow-up create | Action-coupled `oneOf`: `sourceInstanceId`, `itemId`, `action`, `bodyDigest`, `bindingAuthorityGeneration`, plus `assignee` (required on `assign`; explicit `null` means unassign), `targetState` (required on `state-transition`), `labels[]` (required on `label-set`), or `titleDigest` (required on `create-followup`, optional `assignee`/`labels[]`) | Shared tracker item exclusivity in work partition + fresh source recheck | `tracker-write-applied`: `trackerRevision`, `observedAtMs` |
| `pr.merge` | One delegated pull request merge (`ADR-0030`) | `repo`, `prNumber`, `expectedHeadSha`, `baseSha`, `mergeMethod`, `bindingAuthorityGeneration` | GitHub API atomic `sha: expectedHeadSha` + dedicated non-bypass GitHub App + post-merge re-read | `pr-merge-applied`: `mergeCommitSha`, `mergedHeadSha` (`=== expectedHeadSha`), `observedAtMs` |

If an indispensable destination condition cannot be enforced atomically, the
trusted publisher must refuse the operation before calling `effect.reserve`.

### `OP-EFF-01` — `effect.reserve` (`v: 1`)

A launch target may carry a `route` with the runner name, explicit effort,
assigned pickup complexity tier, supplier, configured account alias and the
digest of any brief guidance text the worker was given. The `model` field
holds the configured launch model. These fields describe the launch and carry
no authority to change which work the host can take.

An account may have a spend cap in the Hub's configuration. The reservation of
a launch on it then takes the ceiling of one run from the account's day, in the
same decision and over all hosts, until the run's whole usage is reported and
priced. When the day has no room for one more ceiling, the Hub answers
`budget-exhausted` with its reason and `meta.retryMs`. It answers the same when
the route says `metered` and the account has no cap, and when the cap has no
price for the model. Launches already admitted go on. A dispatcher never sends a
`metered` launch again with fewer fields: a Hub that refuses the field cannot
hold the account to a cap.

The administrator may also name in the Hub's configuration which payers' accounts
may run work. A launch on any other account, or one whose route names none, gets
the same `budget-exhausted` with its reason and `meta.retryMs`. The Hub asks this
at the reservation and again at `effect.consume`, because a restart may have
changed the setting in between. Without the setting every account may pay.

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Dispatcher / Trusted Host Publisher → Hub · `host`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · intended effect on `(workId, attempt, effectKind, idempotencyKey)`
- **Permission:** Enrolled `dispatcher` credential + Layer 1 `RFC 9421` + active `incarnation` + current `recoveryEpoch` + live `leaseId` + current `grantRevision` (+ live `ownerLeaseId` + `ownerGeneration` when acting on an owner duty)
- **Preconditions:** Host already rechecked authority binding (`OP-ID-11`), policy, source claims, target revision and all write-gating facts at their sources. Supplies `idempotencyKey`, `workId`, `attempt`, `leaseId`, `grantRevision`, `expectedEvidenceRevision`, `effectKind`, typed closed `target` matching `effectKind`, canonical `effectDigest` ([ordering-and-recovery.md § Canonical encodings](ordering-and-recovery.md#canonical-encodings-and-digest-definitions)), and optional `ownerLeaseId` + `ownerGeneration`. May run in parallel with `OP-HOST-07` (`work.result` with `resultKind: "proposal"`). After a confirmed `git.push` advances the target's `evidenceRevision`, the publisher may refresh `expectedEvidenceRevision` via `OP-HOST-08` (`world.read`) before reserving subsequent `forge.write` (`pr-open`, `reply-thread`) or `tracker.write` effects in the same attempt. For a conflict-resolution repair round (`conflict.resolve`), the publisher also rechecks before its `git.push` that the pull request's head and gating policy facts (including hold labels, protected paths and repository merge policy read from the current base branch) still match, and that the base branch still contains the merged base commit. Such a round keeps its recorded `evidenceRevision` and may reserve and consume its `git.push` after the base branch advanced while still containing that merged base commit; it refuses to reserve the push when the head moved, the pull request was retargeted, or the base branch was rewritten, and changed gating policy facts are rechecked at their sources (newly protected paths still wait for the owner's approval).
- **State transition / Durable decision point:** Under serialized work-partition writer lock: verify no unapplied source-to-work invalidation obligation, verify `authorityGeneration`, `bindingAuthorityGeneration`, `grantRevision` enabled locally, live `leaseId`, valid `ownerLeaseId` + `ownerGeneration` (for owner duties), no active stop/hold, `evidenceRevision === expectedEvidenceRevision` (a conflict-resolution round whose base branch advanced while still containing the merged base commit keeps its recorded evidence revision; the publisher rechecks the head and gating policy facts before reserving its push), every [review page admission](ordering-and-recovery.md#review-page-admission) condition for a `launch`, for a `rerun-checks` `forge.write`, `runAttempt <= authorizedReruns` (otherwise `budget-exhausted`) and no other `rerun-checks` reservation for the same `(repo, runId, runAttempt)` in the Hub's own records unless it was abandoned, expired unconsumed or settled `definite-refusal`, whatever its `idempotencyKey` or owner generation (otherwise `exclusivity-held`; the reservation an exact repeat under the same `idempotencyKey` and digest resolves to, below, is not another reservation, so a retry never meets its own), so the Hub admits at most `authorizedReruns` re-runs of one run (`authorizedReruns` is a write-gating policy fact the host rechecks at its source, as above), and no interfering reservation or unresolved `possibly-started`/`running`/`possibly-sent`/`escalated` effect on the real source branch or shared tracker item. Append decided reservation to recovery log, commit `reservationId` with an unconsumed expiry at `reservationExpiresAtMs` bound to `effectDigest`, and return that same instant as `effect.reserved.payload.expiresAtMs` (default 60 seconds after reservation). Exact repeat under same `idempotencyKey` and digest returns the existing `reservationId`; changed content fails `409 key-reused`. Refusal returns `effect.refused` (with `reservationId` omitted, HTTP `409` or `403`).
- **Allowed effects:** Reserves exclusivity against rival Jig writers. **Grants no permission to launch or send.**
- **Transport / Route & Proof:** `POST /v1/effect/reserve` on `host` · Dedicated non-blocking lane; Layer 1 `RFC 9421`; hub-signed reply (`effect.reserved` or `effect.refused`)
- **Limits, Timeouts & Retries:** Body max 64 KiB; 5s deadline; safe idempotent retry with same `idempotencyKey` and fresh `RFC 9421` nonce
- **Coded failure modes:** `invalid-request`, `signature-invalid`, `signature-expired`, `nonce-reused`, `credential-revoked`, `outside-scope`, `owner-ineligible`, `grant-stale`, `authority-unverified`, `effect-forbidden`, `stale-revision`, `stale-generation`, `stale-recovery-epoch`, `incarnation-fenced`, `lease-lost`, `lease-expired`, `attempt-closed`, `exclusivity-held`, `work-stopped`, `budget-exhausted`, `key-reused`, `quarantine-active`, `recovery-paused`, `hub-busy`, `internal-defect`

### `OP-EFF-02` — `effect.consume` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Dispatcher / Trusted Host Publisher → Hub · `host`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · reserved `(reservationId, invocationId)`
- **Permission:** Same enrolled `dispatcher` + active `(hostId, incarnation)` that created `reservationId` + Layer 1 `RFC 9421` + current `recoveryEpoch` + live `leaseId` + matching `grantRevision` (+ live `ownerLeaseId` + `ownerGeneration` for owner duties)
- **Preconditions:** Before sending `effect.consume`, dispatcher appends `(seq, prevDigest, entryKind: "consume-pending", reservationId, invocationId, recordedAtMs, entryDigest)` to its unified single-writer hash-chained per-host admission journal and sends its current `journalTipSeq` and `journalTipDigest` (plus optional contiguous `anchorExtension[]` entries up to 256 entries when advancing past the Hub's last anchor). `reservationId` is still `reserved` and unexpired (a reservation counts as expired from its `expiresAtMs` instant: unexpired means the Hub clock is still before `expiresAtMs`); `invocationId` is a fresh random 128-bit lowercase-hex identifier; automatic transport retries are disabled. For patch publications (`git.push`), a matching durable `work.result` proposal (`resultKind: "proposal"` with matching `(attempt, patchDigest)`) must already be committed.
- **State transition / Durable decision point:** **Serialized irrevocable admission commit:**
  1. Acquire exclusive work-partition writer lock.
  2. Validate completely against current committed state: `workAppliedWatermark >= latestSourceWatermark` with zero unapplied source-to-work invalidation obligations, Layer 1 `X-Jig-Incarnation === currentIncarnation` (eliminating commit-time incarnation races), then `reservationId` still `reserved` (neither consumed nor abandoned) and unexpired (Hub clock before its `expiresAtMs`) before all remaining admission checks. Thus an unconsumed expired reservation returns `409 reservation-expired` even if another check, such as its lease, has also expired. Then verify `attempt` not closed, `authorityGeneration` and `bindingAuthorityGeneration` current, live `leaseId`, live `ownerLeaseId` + `ownerGeneration` (for owner duties), `grantRevision` enabled in work partition, no active stop/hold, `evidenceRevision === expectedEvidenceRevision` (for a conflict-resolution round the base branch may have advanced while still containing the merged base commit, with the pull request's head still matching the round offer and the publisher having rechecked the gating policy facts), matching durable proposal `(attempt, patchDigest)` for patch publications, every [review page admission](ordering-and-recovery.md#review-page-admission) condition for a `launch`, and branch/item exclusivity intact (no interfering `possibly-started`/`running`/`possibly-sent`/`escalated` effect; a settled `launch` via `launch-exited` does not block publication). If `journalTipSeq > lastAnchoredJournalSeq`, verify `anchorExtension[]` starts from a Hub-retained anchor (either `lastAnchoredJournalSeq` or an earlier retained anchor), recomputes every `entryDigest` over canonical `RFC 8785` entry fields, and passes contiguously through `(lastAnchoredJournalSeq, lastAnchoredTipDigest)` to `(journalTipSeq, journalTipDigest)` (matching burn rule 4 so overlapping concurrent consumes never fail needlessly); concurrent out-of-order lanes whose `journalTipSeq <= lastAnchoredJournalSeq` are **not** rejected—they simply record `reservation.consumeAnchorSeq = lastAnchoredJournalSeq`. If any check fails, return `effect.refused` (HTTP `409` or `403`) without writing the recovery log.
  3. Append the exact decided transition (`effect-consumed`, `possibly-started` for `launch` or `possibly-sent` for writes/merges, `reservationId`, `invocationId`, `incarnation`, branch/item exclusivity lock, `reservation.consumeAnchorSeq`, and—when `anchorExtension[]` verified—the advanced `(lastAnchoredJournalSeq, lastAnchoredTipDigest)` recorded in the incarnation's retained anchor map `(seq -> tipDigest)`) to the **independent write-ahead recovery log** with current `coordinatorFenceToken` and wait for durable acknowledgement.
  4. Commit the local work-partition transaction advancing state, anchored journal tip and recovery sequence, then release the writer lock.
  5. Sign and return `effect.admitted` containing the one-use receipt bound to `(instanceId, reservationId, invocationId, effectKind, effectDigest, hostId, incarnation, authorityGeneration, grantRevision, admittedAtMs, evidenceDeadlineAtMs, receiptExpiresAtMs)` where `receiptExpiresAtMs = min(leaseExpiresAtMs, evidenceDeadlineAtMs)`.
  A stop, revocation or `effect.abandon` winning before Step 2 blocks admission cleanly. Replay of an already-consumed `reservationId` never returns usable admission—it fails with `409 already-consumed`. Consuming a reservation that is still `reserved` but has reached its `expiresAtMs` fails with `409 reservation-expired`: it was never consumed, admits nothing, and the publisher reserves again under a new `idempotencyKey` if it still intends the effect.
- **Allowed effects:** Trusted host adapter executes handoff **at most once**, strictly in the **original invocation** that received the authenticated `effect.admitted` reply, only after checking header/body binding, `now < receiptExpiresAtMs`, monotonic elapsed time (rejecting observed suspend or clock jump), current prerequisites and known cancellations, and atomically appending `handoff-started` to the unified hash-chained per-host admission journal **and advancing its independent local monotonic rollback counter outside the workspace** (advancing the local journal tip `checkpointSeq` to the new `handoff-started` entry, mutually exclusive with `burned-unused`) before invoking the runtime or remote transport with retries disabled. On lost reply, host must not hand off and must run `OP-EFF-03` + `OP-EFF-04` (or `OP-EFF-09`).
- **Transport / Route & Proof:** `POST /v1/effect/consume` on `host` · Dedicated non-blocking lane; Layer 1 `RFC 9421`; hub-signed reply (`effect.admitted` or `effect.refused`)
- **Limits, Timeouts & Retries:** Body max 16 KiB; 5s deadline; **zero automatic retries**
- **Coded failure modes:** `invalid-request`, `signature-invalid`, `signature-expired`, `nonce-reused`, `credential-revoked`, `outside-scope`, `owner-ineligible`, `grant-stale`, `authority-unverified`, `effect-forbidden`, `stale-revision`, `stale-generation`, `stale-recovery-epoch`, `incarnation-fenced`, `lease-lost`, `lease-expired`, `attempt-closed`, `proposal-mismatch`, `exclusivity-held`, `already-consumed`, `reservation-expired`, `work-stopped`, `budget-exhausted`, `quarantine-active`, `recovery-paused`, `hub-busy`, `deadline-passed`, `internal-defect`

### `OP-EFF-03` — `effect.status` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Dispatcher / Trusted Host Publisher → Hub · `host`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · lookup by `reservationId` **or** `idempotencyKey`
- **Permission:** Enrolled `dispatcher` credential owning the reservation + Layer 1 `RFC 9421` + active `incarnation` + current `recoveryEpoch`
- **Preconditions:** Exactly one of `reservationId` or `idempotencyKey` supplied
- **State transition / Durable decision point:** Read-only lookup returning `effect.status` (`reservationId`, optional `invocationId`, `workId`, `attempt`, `effectKind`, `state`: `reserved | abandoned | possibly-started | running | settled | possibly-sent | confirmed-applied | definite-refusal | confirmed-absent | escalated | operator-resolved`, `exclusivityHeld`, optional `admittedAtMs`, optional `evidenceDeadlineAtMs`, optional Hub-verified `hubFenceDigest` and `hubFenceVerifiedAtMs` when the hub has independently confirmed an invocation-bound destination exclusion fence usable in `OP-EFF-04`, optional `lastJournalCheckpointSeq`, optional `lastAnchoredJournalSeq` and `lastAnchoredTipDigest` exposing the hub's durable per-host journal chain anchor, `serverTimeMs`). Never returns a signed admission receipt.
- **Allowed effects:** Diagnostic / reconciliation input only; **never reconstructs permission to launch or send from status**. Seeing `state: "reserved"` does not guarantee an in-flight consume will not arrive later—host must call `OP-EFF-08` (`effect.abandon`) to fence a timed-out reserve/consume.
- **Transport / Route & Proof:** `POST /v1/effect/status` on `host` · Layer 1 `RFC 9421`; hub-signed reply (`effect.status`)
- **Limits, Timeouts & Retries:** Body max 8 KiB; 2s deadline; safe idempotent retry; allowed during `quarantine-active`
- **Coded failure modes:** `invalid-request`, `signature-invalid`, `signature-expired`, `nonce-reused`, `credential-revoked`, `outside-scope`, `not-found`, `stale-recovery-epoch`, `incarnation-fenced`, `recovery-paused`, `internal-defect`

### `OP-EFF-04` — `effect.reconcile` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Dispatcher / Trusted Host Publisher → Hub (`POST /v1/effect/reconcile` on `host`) for host-provable settlements; Hub Administrator → Server Admin CLI (`jig hub resolve-effect`), or for a write the Hub itself or a person in the dashboard, for `operator-resolved`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · consumed `(reservationId, invocationId)`; for `operator-resolved` also an unconsumed reservation that a revocation escalated (`OP-ID-09`), named by `reservationId` alone
- **Permission:** Active incarnation of the enrolled `dispatcher` owning `(workId, attempt)` (for host route, including reconciling its own prior fenced incarnation's effects where provable, but never an escalated effect of an enrollment that has ended (`OP-ID-08`, `OP-ID-09`), also when the host is enrolled again); server OS admin, or for a write the Hub or a dashboard operator as in path 4, for `operator-resolved` (the `/v1/effect/reconcile` HTTP route **never** accepts `operator-resolved`)
- **Preconditions (mutually exclusive settlement paths):**
  1. **`confirmed-applied` (host `/v1/effect/reconcile` — mandatory on every successful publication, launch handoff and launch exit):** Must include a typed, non-empty `appliedProof` matching `effectKind` (see table above). For `launch`, `launch-started` transitions `possibly-started` → `running` (retaining launch exclusivity), and **`launch-exited`** (`workerRunId`, `exitCode`, `zeroLiveProcesses: true`, `exitedAtMs`) transitions `running` → `settled` (releasing launch exclusivity while keeping the attempt open for `work.result` and publication). A paged review's `launch-exited` may carry `reviewPageResult`; the Hub records it when its `assignmentDigest` matches the launch's `reviewAssignment`, and refuses the whole settlement as `reconciliation-proof-invalid` when it does not match, the launch named no page or the exit code is not zero. For `git.push`, the hub verifies `observedCommitSha === target.expectedNewHeadSha`; for `pr.merge`, `mergedHeadSha === target.expectedHeadSha`.
  2. **`definite-refusal` (host `/v1/effect/reconcile`):** For authoritative synchronous rejection after handoff on the same `invocationId` with retries disabled (`git --force-with-lease` rejection, HTTP `403`/`405`/`409`, OS spawn error before process start). Must include typed `refusalProof` (`kind`, `httpStatus?`, `observedHeadSha?`, `refusedAtMs`, `reason`). Releases exclusivity cleanly. Ambiguous timeouts or dropped connections are refused with `409 reconciliation-proof-invalid`.
  3. **`confirmed-absent` (host `/v1/effect/reconcile`):** Permitted **only** with:
     - **(a) Pre-handoff durable local-burn attestation (`local-burn-attestation`):** Signed with host Ed25519 key (`jig-burn-v1` canonical bytes binding `(baseAnchorSeq, baseAnchorDigest)`, `(anchoredTipSeq, anchoredTipDigest)`, `journalSeq`, `journalPrevDigest`, `checkpointKind`, `checkpointSeq` and `checkpointTipDigest`—identifying the newest entry (chain tip) of the host's local handoff journal that the proof ends at (any entry kind: `consume-pending`, `handoff-started`, or `burned-unused`)—and `chainProof[]` of up to 256 canonical `journalChainEntry` records) proving `invocationId` transitioned atomically from `consume-pending` to `burned-unused` before any handoff started. Before signing, the host locally checks its independent monotonic rollback guard (outside the workspace) and **refuses to attest** if the counter exceeds what the journal holds (cloned/restored host images must be revoked per `hub-interfaces.md`). The Hub verifies: (1) `(baseAnchorSeq -> baseAnchorDigest)` matches the incarnation's retained anchor map (initialized at genesis `seq = 0`) with `baseAnchorSeq < journalSeq <= checkpointSeq`; (2) every contiguous link `k` in `chainProof[]` satisfies `prevDigest === previousEntryDigest` and `entryDigest === sha256(RFC 8785({ entryKind, invocationId, prevDigest, recordedAtMs, reservationId, seq }))`; (3) the link at `journalSeq` binds `entryKind === "burned-unused"`, `reservationId`, and `invocationId`; (4) the Hub's live `(lastAnchoredJournalSeq, lastAnchoredTipDigest)` lies on the verified chain (proving an overtaken burn—e.g., lane A burned at `seq 10` after lane B advanced the anchor to `seq 12`—shares one unbroken hash chain with the live tip); and (5) if `checkpointSeq > lastAnchoredJournalSeq`, advances `(lastAnchoredJournalSeq, lastAnchoredTipDigest)` and stores it in the retained anchor map. **Concurrent burn recovery & overflow:** if lane A signed before lane B advanced the live anchor, the Hub returns `409 reconciliation-proof-invalid` carrying `{ lastAnchoredJournalSeq, lastAnchoredTipDigest }` and the host may **re-sign A once** against the live anchor with a fresh `idempotencyKey` (providing `chainProof[]` from a retained `baseAnchorSeq < journalSeq` through `checkpointSeq >= lastAnchoredJournalSeq`); if unanchored local entries exceed 256, the host escalates via `OP-EFF-09` rather than truncating the chain, **or**
     - **(b) For `launch` (`runtime-fence`):** Invocation-bound runtime handle (`workerRunId`, `runtimeHandleId`), explicit OS fence (`fenceKind`: `cgroup-exited | job-object-closed | process-group-terminated`) barring future starts, `observedProcesses: 0`, and `terminalExitObservedAtMs`, **or**
     - **(c) For external writes (`destination-fenced-guarantee`):** Strictly Hub-verified destination exclusion (`fenceKind`: `destination-token-revoked | pr-closed-before-push | branch-deleted-and-protected`, `hubVerifiedAtMs`, `hubVerificationDigest` issued by the hub via `OP-EFF-03` `effect.status`) paired with authoritative invocation outcome evidence proving both that the target invocation did not already commit and that no already-accepted in-flight request for this `invocationId` can still commit at the destination. Token revocation combined with a point-in-time forge/reflog read alone—or deleting a ref before proving whether the original push already landed—never qualifies and fails closed.
     A plain point-in-time forge read (including seeing the branch head moved) or a self-asserted new `incarnation` after a post-handoff crash is **never** sufficient to clear an uncertain push or merge; callers must invoke `OP-EFF-09` (`effect.escalate`).
  4. **`operator-resolved` (Server Admin CLI `admin.effect.resolve`, or the Hub for a write; never `/v1/*`):** The Hub records `applied` by itself, as `jig:hub`, only for a push, a pull request or a review reply that GitHub shows as this very write, or for a thread that is resolved. In the dashboard a person with `work.operate` on the repository who may see the host answers `applied` or `absent` (`write.check` and `write.settle`, `browser`); the answer is bound to a digest of the write and of what GitHub shows, and refused as `stale-revision` when a new read differs. `absent` is accepted there no earlier than 10 minutes after the handoff, unless the reservation was never consumed. That is the expired destination request window: a host waits 5 minutes for a push and 20 seconds for any other write, the rest of the 10 minutes is for a request that GitHub accepted and has not finished, and the host looks for the write again right before it repeats it. Git can go on with a push after the host gave up, so for a push the window alone excludes nothing: its lease does, which moves the branch only from the commit that the host named. The sender exclusion is the host's own escalation, or for a revoked host the person's confirmation that its machine sends nothing any more. A `launch` and a `pr.merge` are never decided there. Mutually exclusive `oneOf` by `decision`:
     - **`decision: "applied"`:** Requires authoritative **application evidence** (`appliedEvidence: { proofKind: "commit-sha" | "forge-record-id" | "tracker-revision" | "merge-sha" | "runtime-exit", targetRef, observedAtMs }`) alongside `operatorId`, `externalCheckSummary`, `reason` and `resolvedAtMs` proving the escalated effect landed—never requires absence or exclusion proofs. For a push or a pull request the Hub reads the destination itself and compares it with the reservation. Refused for a `launch`, whose end only its host can prove, and for a reservation that was never consumed.
     - **`decision: "absent"`:** Requires **both** verified sender exclusion (`senderExclusionProof`) and authoritative absence plus destination exclusion (`destinationExclusionProof` naming concrete source/runtime proof: e.g., forge ref state + branch-update freeze/protection ruleset and revoked publisher token / expired destination request window, or verified non-existence of the created PR/comment/issue + fenced writer, never deleting a ref before verifying outcome) alongside `operatorId`, `externalCheckSummary`, `reason` and `resolvedAtMs`; keeps exclusivity locked whenever evidence is inconclusive. Refused for a `launch`, which may have run, unless the enrollment that made it has ended (`OP-ID-08`, `OP-ID-09`), also when that host is enrolled again: then the proofs state why none of its processes runs or can start. Omits `invocationId` for a reservation that was never consumed. The same attempt may reserve the absent write again under a new reservation with the same `effectDigest`; until that write is made, the Hub refuses any other write of its kind and action with `effect-forbidden`.
- **State transition / Durable decision point:** Under serialized work-partition writer lock: validate proof completely, append decided transition to recovery log with `coordinatorFenceToken`, update effect state (`running | settled | confirmed-applied | definite-refusal | confirmed-absent | operator-resolved`) and anchored host journal tip `(lastAnchoredJournalSeq, lastAnchoredTipDigest)`, release exclusivity only on terminal settlement (`settled` for launch, or terminal publication settlement—never while `launch` is `running`), bump `evaluationGeneration`, and return `effect.reconciled` (carrying optional updated `lastAnchoredJournalSeq` and `lastAnchoredTipDigest`)
- **Allowed effects:** Releases branch/item exclusivity safely so work can advance or be reassigned; a late result from an earlier superseded attempt can inform reconciliation but never settles a later attempt
- **Transport / Route & Proof:** `POST /v1/effect/reconcile` on `host` (allowed during `quarantine-active`, Layer 1 `RFC 9421` + hub-signed reply) and Server Admin CLI or `write.settle` on `browser` for `operator-resolved`
- **Limits, Timeouts & Retries:** Body max 64 KiB; 5s deadline; idempotent by `(reservationId, invocationId, idempotencyKey)` (lost reply to `confirmed-applied` is safely retried with same `idempotencyKey`)
- **Coded failure modes:** `invalid-request`, `signature-invalid`, `signature-expired`, `nonce-reused`, `credential-revoked`, `outside-scope`, `not-found`, `stale-recovery-epoch`, `incarnation-fenced`, `reconciliation-proof-invalid`, `key-reused`, `recovery-paused`, `hub-busy`, `internal-defect`

### `OP-EFF-05` — `merge.delegate` (`v: 1`)

- **Disposition / Scope:** `replaced` (admission via `OP-EFF-01`–`OP-EFF-04`, retaining `ADR-0030` rules) · `cutover`
- **Owner:** `dispatcher` / `hub`
- **Sender → Recipient / Audience:** Trusted Host Publisher → Hub (`effect.*` `pr.merge`) → Dedicated GitHub Merge App · `host` + `outbound`
- **Hub instance / Subject:** `(forgeId, repoId, pullId, certifiedHeadSha)` under `ADR-0030`
- **Permission:** Only the dispatcher may issue delegated merge; dedicated repository-scoped GitHub App (`Contents: write`, `Pull requests: write`, `Checks: read`, zero ruleset bypass); no active `$JIG_HOME/merge.pause`
- **Preconditions:** Fresh default-branch merge policy (`mode: "merge"`), every required check and AI reviewer green on `certifiedHeadSha`, zero unresolved threads, no hold/HITL/excluded labels or protected paths, and every admission fact read within the preceding 60 seconds (`now - evidenceCheckedAtMs <= 60000`)
- **State transition / Durable decision point:**
  1. Reserve (`OP-EFF-01`) and consume (`OP-EFF-02`) with `effectKind: "pr.merge"`, recording `possibly-sent` in hub recovery log and local merge journal.
  2. Issue GitHub merge mutation pinning `sha: certifiedHeadSha` under the dedicated Merge App (`ADR-0021` governed transport, automatic retries disabled).
  3. On authoritative synchronous rejection (`405`/`409`/`403` without merge), settle via `OP-EFF-04` (`definite-refusal`).
  4. On merge reply, execute mandatory post-merge PR re-read to verify merge destination and `certifiedHeadSha`: if verified, settle via `OP-EFF-04` (`confirmed-applied` with `mergeCommitSha` and `mergedHeadSha`); on mismatch, missing answer or lost reply, write `$JIG_HOME/merge.pause`, keep unfinished journal fence active, raise human need and call **`OP-EFF-09` (`effect.escalate`)**. Never auto-revert.
- **Allowed effects:** Merges eligible certified head once and releases exclusivity on verified settlement; triggers normal post-merge follow-up (`OP-WORK-06`)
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
  2. Drain active attempts and settle **every** `possibly-started`, `running`, `possibly-sent` and `escalated` effect (`OP-EFF-04`).
  3. Fence previous publishers at the forge and tracker (revoke/disable old automation credentials).
  4. Advance protected append-only mode registry (`OP-ID-11`) to `(newInstanceId, authorityGeneration + 1)` (or explicit `mode: "unmanaged"` at `authorityGeneration + 1`).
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
  - **Narrowing / Revocation:** (1) under directory lock, append write-ahead authorization ledger, (2) block new admissions in directory and reject affected credentials/tokens, (3) close held polls and recheck scope before releasing any reply, (4) disable old `grantRevision` and affected leases in every affected partition under each partition's writer lock, (5) confirm revocation in directory only after every affected partition closes, (6) emit `grant.changed` on host feed and `scopeInvalidation` + `reset: true` on viewer feed.
  - **Exact race semantics with `OP-EFF-02`:** Directory closure gates all new requests; the work partition's single-writer commit orders `effect.consume` against local `grantRevision` disable. If disable wins, `effect.consume` fails closed with `403 grant-stale`; if `effect.consume` committed before local disable, that single already-admitted operation and its exclusivity lock are preserved until settled via `OP-EFF-04` (while every subsequent admission is blocked).
  - **Enabling / Widening:** Approve fresh `grantRevision` in directory first, then enable in affected partitions. Reject out-of-order updates; incomplete changes stay closed and resume from durable progress.
- **State transition / Durable decision point:** Every work-partition claim, lease renewal and `effect.consume` compares its checked `grantRevision` against the partition's local enabled `grantRevision` in the same serialized transaction
- **Allowed effects:** Prevents any post-revocation admission under a stale revision even if access is later re-granted at a higher revision
- **Transport / Route & Proof:** Internal partition transactions + write-ahead authorization ledger + `host.feed` / `viewer.changes`
- **Limits, Timeouts & Retries:** Resumable from durable progress across restarts; fails closed (`recovery-paused`) on ledger gap
- **Coded failure modes:** `grant-stale`, `outside-scope`, `credential-revoked`, `recovery-paused`

### `OP-EFF-08` — `effect.abandon` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Dispatcher / Trusted Host Publisher → Hub · `host`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · unconsumed `reservationId`
- **Permission:** Active incarnation of enrolled `dispatcher` owning the reservation (including abandoning unconsumed reservations from its own prior fenced incarnation) + Layer 1 `RFC 9421` + current `recoveryEpoch`
- **Preconditions:** Host decided not to consume `reservationId` (for example, local pre-handoff check failed, worker cancelled, or timed-out `effect.consume` read back `state: "reserved"` and wants to fence any delayed in-flight consume)
- **State transition / Durable decision point:** Under serialized work-partition writer lock: conditionally transition `reservationId` from `reserved` → `abandoned` (appended to recovery log), releasing its provisional lock and guaranteeing that any later delayed `effect.consume` fails closed (`409 lease-lost` / `409 already-consumed`). If `effect.consume` already won before `effect.abandon` arrived, `effect.abandon` fails with `409 already-consumed` and leaves the consumed effect intact for `OP-EFF-04`.
- **Allowed effects:** Safely closes an unused reservation and fences delayed consumes; returns `effect.abandoned`
- **Transport / Route & Proof:** `POST /v1/effect/abandon` on `host` (allowed during `quarantine-active`) · Layer 1 `RFC 9421`; hub-signed reply (`effect.abandoned`)
- **Limits, Timeouts & Retries:** Body max 16 KiB; 2s deadline; idempotent (abandoning an already-abandoned reservation returns `200` `already-abandoned`)
- **Coded failure modes:** `invalid-request`, `signature-invalid`, `credential-revoked`, `outside-scope`, `not-found`, `already-consumed`, `stale-recovery-epoch`, `incarnation-fenced`, `recovery-paused`, `hub-busy`, `internal-defect`

### `OP-EFF-09` — `effect.escalate` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Dispatcher / Trusted Host Publisher → Hub · `host`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · uncertain or mismatched `(reservationId, invocationId)`
- **Permission:** Active incarnation of enrolled `dispatcher` owning `(workId, attempt)` + Layer 1 `RFC 9421` + current `recoveryEpoch`
- **Preconditions:** Effect is in `possibly-started`, `running`, or `possibly-sent` and cannot be safely cleared automatically (post-handoff crash on external write, ambiguous network timeout, `ADR-0030` post-merge re-read mismatch, or corrupt local journal); supplies `idempotencyKey`, `reservationId`, `invocationId`, `reason` (`crash-after-handoff | ambiguous-network-timeout | post-merge-mismatch | local-journal-corrupt`), `observedStateSummary`, and `escalatedAtMs`
- **State transition / Durable decision point:** Under serialized work-partition writer lock: append escalation to recovery log, transition effect to `escalated` while **keeping `exclusivityHeld: true` indefinitely past lease expiry**, create an Inbox human decision/need item, and return `effect.escalated`. An administrator's host revocation (`OP-ID-09`) escalates the host's open effects without this request, unconsumed reservations included, with the reason `host-revoked`
- **Allowed effects:** Surfaces uncertainty cleanly to a person without releasing branch/item exclusivity; cleared only by the host's later proof of the exact outcome (`OP-EFF-04` `confirmed-applied` for an external write, or `runtime-fence` for a launch) or by `operator-resolved` (`OP-EFF-04`, requiring `appliedEvidence` for `decision: "applied"` or verified `senderExclusionProof` + `destinationExclusionProof` for `decision: "absent"`)
- **Transport / Route & Proof:** `POST /v1/effect/escalate` on `host` (allowed during `quarantine-active`) · Layer 1 `RFC 9421`; hub-signed reply (`effect.escalated`)
- **Limits, Timeouts & Retries:** Body max 32 KiB; 5s deadline; idempotent by `(reservationId, invocationId, idempotencyKey)`
- **Coded failure modes:** `invalid-request`, `signature-invalid`, `credential-revoked`, `outside-scope`, `not-found`, `stale-recovery-epoch`, `incarnation-fenced`, `key-reused`, `recovery-paused`, `hub-busy`, `internal-defect`
- **Beside the frozen contract — `effect.sent-text` (`v: 1`):** `POST /v1/effect/sent-text` on `host`, Layer 1 `RFC 9421`, hub-signed reply, allowed during `quarantine-active`. The limits and failure codes above are those of `effect.escalate`; this message has its own:
  - **What it carries:** Right before it escalates a `pr-open` or a `reply-thread`, the host may hand over `sent: { title | null, text, cut }` for its own `(reservationId, invocationId)`: at most 256 characters of the title and 2,000 of the text
  - **What the Hub does with it:** It takes the text only while the effect is `possibly-sent` or `escalated`. A title or a text that does not match its reserved digest must be marked as cut and reach its bound. It keeps the first one as evidence revision 1 of the effect: its bytes in the independent store, its digest in the log and the database. `write.check` returns it as `text` to a page that asks with `x-jig-write-text`, or `null` when it is not known. The Hub purges it once the effect is settled
  - **Limits, Timeouts & Retries:** Body max 16 KiB; the host waits at most 3s and does not retry; sending the same text again changes nothing
  - **Coded failure modes:** `reconciliation-proof-invalid` (another text than the reserved or the kept one, one that was purged, or a settled effect or mismatched `invocationId`), `not-found` (an unknown reservation, one owned by another host, or a Hub without this route), `grant-stale`, and those of any signed host request. After each of them the host escalates all the same

### `OP-EFF-10` — `merge.send` (`v: 1`)

- **Disposition / Scope:** `new` · `later`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Trusted Host Publisher → Hub · `host`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · one dashboard wish and its exact repository, pull, base and head.
- **Permission:** Active scoped dispatcher incarnation and a current isolation report bound to the dashboard origin and front secret commitment. A host that sends no merges reports with `report`, which names no repository and no secret; it counts toward every host's isolation and never toward sending. New admissions require the requester's active `work.merge` grant and forge write access. Publisher identity reuse requires explicit private host configuration and one dispatcher and one merge-capable person.
- **Preconditions:** Poll offers an exact target to read or a continuation for another bounded page. Reserve binds the fingerprint also seen by the Hub's governed GitHub reader. Consume repeats the readiness, scope, authority, fingerprint and reservation checks under the same writer as withdrawal. This host duty takes no attempt lease.
- **State transition / Durable decision point:** Consume changes `sending` to `verifying` before replying, once per reservation. A repeat gets a refusal. Poll may return a read-back instruction; that instruction cannot authorize a merge. A host that may send in the repository names with `waiting` why it leaves an offered merge waiting; the Hub keeps the reason on the waiting request for the dashboard and drops it at the next reservation. A single press stays valid while its base branch moves: it is pinned to the new base and judged again there before it is offered, and a new head, another base branch or a hold still end it. An unresolved handoff holds repository exclusivity. A scoped isolated successor may verify it, with no send admission. An administrator may acknowledge a recorded forge contradiction to clear the repository lock.
- **Allowed effects:** The original consumer reads GitHub again and sends once, with the exact head SHA and forge attribution. Reconciliation confirms a matching merge commit, records a contradiction for a person, or records a definitive refusal. A switch may retry a definitively refused send at most twice. A pre-handoff check that prevents the write may return a switch to waiting with a separate bounded and paced retry limit.
- **Transport / Route & Proof:** `POST /v1/merge/send` on `host` · Layer 1 `RFC 9421`; hub-signed reply (`merge.send.reply`).
- **Limits, Timeouts & Retries:** A reservation lasts 30 seconds; the original publisher stops before handoff after its shorter local deadline. An unknown write is reconciled by reading GitHub only.
- **Coded failure modes:** `invalid-request`, `outside-scope`, `grant-stale`, `not-found`, `effect-forbidden`, `stale-revision`, `already-consumed`, `quarantine-active`, `hub-busy`.

## Boundary 7: Extensions

All extensions (`OP-EXT-01`–`OP-EXT-19`), including Slack notifications and the
`ADR-0022` Socket Mode chat bridge (`OP-EXT-01`, `OP-EXT-02`), are deferred
past cutover.

### `OP-EXT-01` — `chat.slack.notify` (`v: 1`)

- **Disposition / Scope:** `retained` · `later`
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

- **Disposition / Scope:** `retained` · `later`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Slack Socket Mode → Hub Chat Bridge → Checked Request · `outbound` (bridge-initiated)
- **Hub instance / Subject:** One interactive click on a posted decision or work action (`ADR-0022`)
- **Permission:** Outbound Socket Mode connection; verifies Slack workspace ID, linked forge login and live repository rights; named bridge-identity exception applies strictly to this bridge
- **Preconditions:** Valid interactive payload matching an open occurrence
- **State transition / Durable decision point:** Submits one checked durable request (`work.retry`/`work.hold`/`work.release`/`work.stop`) or named bridge comment under `ADR-0022`, deduplicated by Slack trigger/interaction ID. `/jig release <repo> <work> <revision> <name>` names one hold, `/jig retry … attempt:<number>` and `/jig stop <repo> <work> attempt:<number> <reason>` one attempt. Without the name nothing changes, and the private reply lists what there is to name
- **Allowed effects:** Translates verified person click into one checked request; never impersonates a person directly
- **Transport / Route & Proof:** Outbound Slack Socket Mode WebSocket + internal hub request submission
- **Limits, Timeouts & Retries:** 3s Slack ack budget; idempotent by interaction ID
- **Coded failure modes:** `unauthorized`, `outside-scope`, `stale-revision`, `key-reused`, `work-stopped`

### `OP-EXT-03` — `outbound.webhook.deliver` (`v: 1`)

- **Disposition / Scope:** `new` · `later`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Hub → Administrator-approved External HTTPS Receiver · `outbound`
- **Hub instance / Subject:** Registered `subscriptionId` + deterministic source transition `deliveryId`
- **Permission:** Admin-approved service identity, fixed HTTPS URL, repo scope, event filter, permitted fields, cost budget and egress policy
- **Preconditions:** Policy rechecked before every send; DNS resolved immediately before connect and bound to connection; rejects loopback, link-local, metadata, unauthorized private addresses and all HTTP redirects; carry `origin`/`cause` chain to suppress loops
- **State transition / Durable decision point:** Pending delivery committed atomically with triggering source change; first send time, `deliveryId` and receipt persisted outside restore set through replay horizon; receiver must deduplicate by `deliveryId` before starting work
- **Allowed effects:** Notifies external service even when dispatchers are offline; grants no access to isolated Jig procedures (`ADR-0032`) or personal credentials
- **Transport / Route & Proof:** Governed HTTPS (`ADR-0021`) signed with hub integration key over `(destination, timestamp, deliveryId, sha256(body))`
- **Limits, Timeouts & Retries:** Body max 256 KiB; 10s deadline; retries only within receiver's deduplication window under same `deliveryId`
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
- **Preconditions:** Command sequence `poolCommandSeq` strictly next; capacity checks `T[h] <= S[h]`, total `<= C`, dispatch `<= C - R`. Under managed mode (`ADR-0016` v1.11), **offline and quarantine starts (`F[h]`/`G[h]`) are superseded and prohibited**; pool capacity grants no work authority.
- **State transition / Durable decision point:** Single-partition conditional write reserving one slot (5-minute lease)
- **Allowed effects:** Reserves capacity before workspace open; cannot authorize process spawn until `OP-EXT-06` and `OP-EFF-02`
- **Transport / Route & Proof:** `POST /v1/slot/acquire` on `host` · Layer 1 `RFC 9421`; hub-signed reply
- **Limits, Timeouts & Retries:** Max 4 pools/host, 500 places/host; 2s deadline; no inline write retry
- **Coded failure modes:** `invalid-request`, `signature-invalid`, `outside-scope`, `grant-stale`, `stale-recovery-epoch`, `quarantine-active`, `hub-busy`.
  Successful typed pool-acquire replies may instead deny admission with the
  separate envelope outcomes `pool-capacity`, `pool-share` or `worker-reserve`.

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
- **State transition / Durable decision point:** Batch renews live holds, ends proven-exited holds, or replaces full host slot inventory on reconnect/restore recovery (preserving pre-existing uncertain starts)
- **Allowed effects:** Maintains accurate shared-pool occupancy without dropping uncertain starts or admitting offline/quarantine starts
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
- **Allowed effects:** Establishes authenticated browser session with dynamic `grantRevision`, `scopeDigest` and `grantExpiresAtMs`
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
- **Permission:** Caller holds write-context permission within authorized scope (with CSRF for browser callers)
- **Preconditions:** Bounded plain text (max 8 KiB); `idempotencyKey`; a `message` (a new `question` is refused, because it belongs to a topic; one with a known key gets its receipt); the due date, what an answer frees (the work that waits for it), whether a phone is enough or a computer is needed, and where the answer is given, each `null` when the sender does not state it
- **State transition / Durable decision point:** Stores context message scoped to authorized recipients, at most 60 a sender per hour in one repository; **never** triggers retry, authorizes a write, answers a parked decision or alters eligibility (`ADR-0014` v1.3)
- **Allowed effects:** Advisory context visible only to authorized recipients
- **Transport / Route & Proof:** `POST /feed/inbox` (`feed`/`auth`, built outside the frozen Hub 1.0 contract) or `POST /v1/inbox` (`host`, Layer 1 `RFC 9421`, not yet built)
- **Limits, Timeouts & Retries:** Body max 16 KiB; 2s deadline; idempotent by `idempotencyKey`
- **Coded failure modes:** `invalid-request`, `unauthorized`, `csrf-failed`, `outside-scope`, `key-reused`, `payload-too-large`, `rate-limited`

### `OP-EXT-13` — `inbox.list` (`v: 1`)

- **Disposition / Scope:** `new` · `later`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Viewer, CLI or Enrolled Host → Hub · `feed`, `auth` or `host`
- **Hub instance / Subject:** Scoped inbox messages for an issue, pull request or attempt
- **Permission:** Caller's current grant covers the target
- **Preconditions:** Bounded `limit` (`1..100`) and optional `pageCursor` (not yet built: a reply counts what it leaves out)
- **State transition / Durable decision point:** Read-only query returning sanitized context messages tagged as untrusted data, as one list: the first due first, those without a due date after them; a message leaves the list 14 days after it was posted, and the Hub's upkeep removes it within ten minutes, purges its text and frees its key
- **Allowed effects:** Display/context read only; reading inbox text never confers authority
- **Transport / Route & Proof:** `POST /feed/inbox/list` (`feed`/`auth`, built outside the frozen Hub 1.0 contract) or `POST /v1/inbox/list` (`host`, Layer 1 `RFC 9421`, not yet built)
- **Limits, Timeouts & Retries:** Response max 512 KiB; 2s deadline
- **Coded failure modes:** `invalid-request`, `unauthorized`, `outside-scope`, `grant-stale`, `rate-limited`

### `OP-EXT-14` — `analytics.export` (`v: 1`)

- **Disposition / Scope:** `new` · `later`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Viewer or CLI → Hub · `feed` or `auth`
- **Hub instance / Subject:** Authorized analytics comparison window or paged JSON Lines export
- **Permission:** Active viewer grant applied **before** joins, totals, filter choices, charts and export; excludes credentials, local paths, prompts, diffs and comment bodies
- **Preconditions:** Export pins an immutable `revisionSetId`, fixed `observationCutoffAtMs` and `grantRevision`
- **State transition / Durable decision point:** Serves `PagedCollection<T>` pages (`items[]` + `page: { limit, nextCursor, hasMore, watermarkRevision, totalEstimate }`; no `offset`) against the pinned revision set and rechecks `(grantRevision, scopeDigest)` on every page; cancels immediately (`403 grant-changed` / `403 grant-stale` or `409 stale-revision`) if the grant narrows/revokes or any contributing row is pruned/corrected mid-export
- **Allowed effects:** Returns versioned comparison tables or paged JSON Lines download with definitions, units, window, coverage and source revisions
- **Transport / Route & Proof:** `POST /feed/analytics/query` and `POST /feed/analytics/export` on `feed`/`auth`
- **Limits, Timeouts & Retries:** Bounded page size (max 1000 rows/page, 2 MiB); 10s deadline; dedicated non-critical lane behind live renewals and webhooks
- **Coded failure modes:** `invalid-request`, `unauthorized`, `outside-scope`, `grant-stale`, `stale-revision`, `rate-limited`, `hub-busy`, `internal-defect`

### `OP-EXT-15` — `teams.hierarchy` (`v: 1`)

- **Disposition / Scope:** `new` · `later`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Hub Administrator / External Directory Sync / Manager Viewer → Hub · `local`, `feed`, `auth`
- **Hub instance / Subject:** Hierarchical team graph (teams containing child teams) and read-only `"scoped"` manager visibility
- **Permission:** Admin or verified directory sync mutates team graph; managers receive read-only `"scoped"` visibility without `work.operate` unless granted separately
- **Design contract (post-cutover extension built on the three cutover hooks in [README.md](README.md#cutover-hooks-for-future-hierarchical-teams)):**
  - **Acyclic hierarchy (directed acyclic graph and tree separation):** Teams may contain child teams
    (organizations → departments → squads). Every parent-link update runs
    cycle detection under the directory partition lock and rejects cycles fail
    closed (`400 invalid-request`). Reporting trees (single-parent org chart)
    stay structurally distinct from cross-cutting working groups when both are
    modeled.
  - **Read-only manager visibility intersecting repository access and 4-tier `fleetScope`:** A manager's
    effective `"scoped"` view is strictly `teamSubtree(viewer) ∩ readRepositories(viewer)`—
    exposing team member work statuses, activity timelines and aggregated
    metrics without exposing raw personal workstation `machine` paths, local
    handles, or execution/takeover/dispatch rights (preserving `ADR-0028` and
    the `work.read` vs `work.operate` capability split; read-only managers never
    receive `work.operate` or any future hub-mediated `work.dispatch` right).
    Host visibility follows the four-tier `fleetScope` model: `none` (cutover),
    `owned` (cutover: the individual's own hosts), `team-scoped` (reserved
    post-cutover tier: hosts owned by members in the manager's team subtree plus
    shared team pool hosts, showing status, capacity, active workload and
    rolling 24-hour metrics without private workstation paths, local diagnostics
    or host takeover/admin controls), and `all` (cutover: fleet administrators).
  - **Shared multi-contributor host model:** Multiple contributors can share one
    physical or headless host (`hostKind: "shared"`, `ownerPrincipalId: null`)
    without requiring a dedicated workstation or virtual machine per person:
    1. **Decoupled ownership and attribution:** Host ownership stays `null` on
       shared hosts while every attempt carries its own contributor attribution
       (`assignee`, `requestedBy`, `actorAttribution.principalId`, `repoId`),
       and shared hosts publish strictly through dedicated automation identities.
    2. **Per-attempt isolation on shared hardware:** Each attempt runs in a
       disposable git worktree with an isolated per-launch harness configuration
       (for example, per-launch `$XDG_CONFIG_HOME/opencode/`), zero worker
       credentials, attempt-scoped `ADR-0032` host-brokered read-only connectors,
       and immutable read-only shared `contextBundles[]`.
    3. **Post-grant shared-host visibility (`OP-VIEW-15`):** On a shared host
       running tasks across several repositories, the hub applies the viewer's
       repository and team grant **before** computing workload-derived summaries
       (`usedSlots`, `availableSlots`, `activeAttemptCount`,
       `unresolvedEffectCount`, `ownerLeaseRepos[]`, `metrics24h`) for every
       non-`all` viewer so a viewer can never subtract visible runs from exact
       host-wide totals to infer hidden work on unauthorized repositories.
       Host-wide posture fields visible per `fleetScope` tier are explicitly
       enumerated in `OP-VIEW-15` (`host.capacity`), and `hostCapacityEntry`
       enforces `ownerPrincipalId: null` whenever `hostKind === "shared"`.
  - **Live membership vs point-in-time historical attribution:** Live dashboards
    filter by current team subtree membership and trigger coarse `reset: true`
    via `scopeDigest` + opaque monotonic `grantRevision` when membership or
    ancestor edges change; historical analytics join the day-one
    `actorAttribution` (`sourceSystem`, `externalActorId`, `principalId`)
    against effective-dated team membership intervals so reorganizations never
    rewrite past periods.
  - **External directory sync:** Supports future read-only sync from GitHub
    Teams, OIDC group hierarchies or System for Cross-domain Identity Management
    (`SCIM`) through governed outbound adapters (`ADR-0021`), failing closed on
    incomplete syncs without widening grants.
- **State transition / Durable decision point:** Directory partition commits versioned team edges and membership intervals to write-ahead authorization ledger, advancing `grantRevision` and recomputing affected `scopeDigest`s
- **Allowed effects:** Extends scoped read visibility and analytics slicing without changing cutover wire envelopes or widening execution authority
- **Transport / Route & Proof:** Deferred post-cutover admin/sync routes and `feed`/`auth` filter extensions
- **Limits, Timeouts & Retries:** Bounded tree depth (max 16) and fan-out; cycle-checked atomically
- **Coded failure modes:** `invalid-request`, `unauthorized`, `outside-scope`, `grant-stale`, `recovery-paused`

### `OP-EXT-16` — `scaffolding.bundles` (`v: 1`)

- **Disposition / Scope:** `new` · `later`
- **Owner:** `hub` / `dispatcher` / `harness`
- **Sender → Recipient / Audience:** Repository Policy / Hub / Dispatcher → Harness Adapter · `host`, `local`
- **Hub instance / Subject:** Pinned organizational agent-scaffolding bundles (`contextBundles[]`) and host-brokered logical connectors (`requiredConnectors[]`, `contextMounts[]`, `approvedConnectors[]`)
- **Permission:** Hub and repository policy pin immutable bundle references and name logical connector profiles; only the enrolled host's local operator approval table authorizes concrete connector endpoints
- **Design contract (post-cutover extension built on the cutover hooks in [README.md](README.md#cutover-hooks-for-shared-scaffolding-per-model-token-metrics-and-learnings)):**
  - **Organizational problem:** Large research and development organizations
    curate shared agent skills, engineering rules, specifications, architecture
    decision records, helper tools, knowledge bases, knowledge graphs and Model
    Context Protocol (`MCP`) configurations in dedicated organizational
    scaffolding repositories outside each individual target repository so teams
    do not copy and drift governance files across hundreds of repositories.
  - **Trust split ([ADR-0032](../../docs/adr/ADR-0032-procedure-permissions.md)):**
    - *Hub and repository policy (`policy.sync`, `work.offered`, `duty.offered`):*
      Pin passive scaffolding bundles strictly by immutable
      `(bundleId, repoId, commitSha, digest, role)` (never mutable branch or tag
      refs) and list `requiredConnectors[]` strictly as logical profile
      identifiers (such as `mcp:org-knowledge-ro`), never raw web addresses,
      shell commands or credentials.
    - *Dispatcher and host:* Independently fetches or reads each pinned
      `(repoId, commitSha)`, verifies its content `digest` locally, materializes
      passive context read-only **outside** the target git worktree (so shared
      scaffolding never dirties `git status`, working-tree diffs or proposed
      patches), and checks every requested `requiredConnectors[]` entry against
      **local host-approval table** *before* calling `work.claim`, **again at
      worker launch** before installing the broker endpoint into the harness
      configuration, and **on every broker call** while the worker runs (binding
      every broker call to the exact approved `connectorId`, destination, and
      active `(workId, attempt)` so a mid-run approval revocation takes effect
      immediately and all connectors remain strictly `readOnly: true`). If a
      pinned bundle cannot be fetched or fails digest verification, the
      dispatcher declines with `work.decline` (`reason: "bundle-unavailable"`);
      if any requested connector profile is unapproved locally, it declines with
      `work.decline` (`reason: "connector-unapproved"`). Workers never receive
      raw organizational, forge or connector credentials.
  - **Harness-adapter translation boundary ([provider-accounts.md](../provider-accounts.md)):**
    The hub wire stays harness-agnostic; each harness adapter translates the
    verified `contextMounts[]` and `approvedConnectors[]` into its own isolated
    per-launch configuration:
    - *OpenCode 2.x adapter:* Stages read-only skill bundles into the isolated
      per-launch `$XDG_CONFIG_HOME/opencode/skills/` directory while protecting
      Jig's built-in skills from shadowing, passes explicit rule files through
      `instructions` in `OPENCODE_CONFIG_CONTENT` alongside read-only mount
      paths for on-demand specifications, architecture decision records and
      knowledge documents, leaves Jig's earliest-loaded-wins `policies` in
      `$XDG_CONFIG_HOME/opencode/opencode.json` untouched (preserving the
      provider pin from [provider-accounts.md](../provider-accounts.md#the-provider-pin)),
      and injects only host-approved, host-brokered `mcp` entries (over
      `unix-socket` or `loopback-http`) via `OPENCODE_CONFIG_CONTENT`—never
      loading raw `opencode.json` from a scaffolding or target repository.
    - *Claude Code and Codex adapters:* Translate the exact same pinned
      `contextBundles[]`, read-only `contextMounts[]` and host-brokered
      `approvedConnectors[]` into their own isolated per-launch configuration
      directories and instruction/skill flags without exposing host state or
      ambient configuration.
  - **Prompt-cache efficiency payoff:** [Prompt-cache prefix](../../GLOSSARY.md#prompt-cache-prefix) layout remains a
    harness-layer responsibility rather than a hub wire concern, and immutable
    pinned `contextBundles[]` give every harness a deterministic, stable
    cacheable prefix across turns and across tasks sharing the same scaffolding
    pin. Recording `appliedContextBundles[]` alongside `usage.tokenBreakdown[]`
    in `work.result` lets operators measure cache hit-rate and cost changes
    across scaffolding revisions directly.
- **State transition / Durable decision point:** Repository policy pins advance only via reviewed default-branch commits (`OP-ID-10`); each attempt records `appliedContextBundles[]` and `approvedConnectorIds[]` in `work.result.executionMeta` (`OP-HOST-07`)
- **Allowed effects:** Supplies verified read-only organizational context and host-brokered read/tool access to isolated workers without weakening credential or worktree boundaries
- **Transport / Route & Proof:** Optional cutover fields on `policy.sync`, `work.offered`, `duty.offered`, `work.decline`, local work orders and `work.result`; future bundle-registry status and approval-audit routes deferred post-cutover
- **Limits, Timeouts & Retries:** Max 32 `contextBundles[]`, 32 `requiredConnectors[]`, 32 `contextMounts[]`, 32 `approvedConnectors[]` per order; every `contextMount` enforces `readOnly: true`
- **Coded failure modes:** `invalid-request`, `outside-scope`, `effect-forbidden`.
  Work-offer declines use the separate `work.decline` reason vocabulary:
  `bundle-unavailable` or `connector-unapproved`.

### `OP-EXT-17` — `learnings.loop` (`v: 1`)

- **Disposition / Scope:** `new` · `later`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Hub Learnings Aggregator → Issue Tracker / Forge Draft Pull Requests (Human Reviewers) · `outbound`, `feed`, `auth`
- **Hub instance / Subject:** Aggregated recurring `learningSignals[]`, review dispositions, retry/conflict rates and per-model token/cache metrics across repositories
- **Permission:** Read-only hub aggregation scoped to authorized repositories; proposing an improvement uses governed tracker/forge creation (`ADR-0021`) strictly as a human-reviewable draft or issue
- **Design contract (post-cutover extension linked to [design/reflection.md](../reflection.md) and `OP-HOST-14` reflection duty):**
  - **Day-one advisory signal capture:** Workers and dispatchers may attach up
    to 20 advisory `learningSignals[]` entries (`{ signalId, category,
    targetRef, summaryDigest, artifactId? }` with `category` in
    `"scaffolding" | "config" | "procedure" | "gate" | "rule"`) to worker
    replies and `work.result` (`OP-HOST-07`). Signals complement the reflection
    store contract in [design/reflection.md](../reflection.md) and the
    `OP-HOST-14` (`duty.reflection`) owner duty.
  - **Cross-repository aggregation into reviewable proposals:** Post-cutover,
    the hub correlates recurring `learningSignals[]` with review finding
    dispositions, retry and conflict rates, gate failures and per-model
    `usage.tokenBreakdown[]` / prompt-cache hit rates across repositories to
    surface systemic friction (for example, an unhelpful rule wasting cached
    tokens or a gate causing repeated false failures) and propose concrete,
    evidence-backed tracker issues or draft pull requests against repository
    configuration, procedures or the shared organizational scaffolding
    repository (`OP-EXT-16`).
  - **Strict safety invariant (zero self-mutation):** `learningSignals[]` are
    **strictly advisory**. Emitting, storing or aggregating learning signals
    grants zero execution authority and never automatically modifies active
    repository policy, pinned `contextBundles[]`, host connector approval tables
    or procedure permissions. Only normal human review and merged, pinned
    commits advance active policy or scaffolding revisions.
- **State transition / Durable decision point:** Hub records advisory `learningSignals[]` durably on `work.result` at cutover; post-cutover aggregation jobs produce evidence-linked tracker issues or draft pull requests under explicit human review
- **Allowed effects:** Produces reviewable human proposals only; never mutates active policy, pins or grants directly
- **Transport / Route & Proof:** Day-one optional `learningSignals[]` on `work.result` and worker replies; post-cutover aggregation queries and governed outbound proposal drafts
- **Limits, Timeouts & Retries:** Max 20 `learningSignals[]` per attempt; bounded aggregation windows on non-critical analytics lane
- **Coded failure modes:** `invalid-request`, `outside-scope`, `rate-limited`, `hub-busy`

### `OP-EXT-18` — `host.config.manage` (`v: 1`)

- **Disposition / Scope:** `new` · `later`
- **Owner:** `hub` / `dispatcher`
- **Sender → Recipient / Audience:** Fleet Administrator → Hub → Enrolled Dispatcher · `feed`, `auth`, `host`
- **Hub instance / Subject:** Per-host hub-managed operational overlay configuration (`host-managed-config.yaml`) identified by `(instanceId, hostId, configRevision)`
- **Permission:** Caller holds `"fleet.admin"` capability (strictly separate from `"work.operate"` and read-only team managers), passes exact `Origin` + `X-Jig-Csrf` on browser writes, and supplies `idempotencyKey` and optimistic-concurrency `expectedConfigRevision`
- **Design contract (post-cutover extension with cutover feedback hook on `OP-HOST-03` `host.status`):**
  - **Whole-YAML operational overlay model:** The hub stores each host's
    hub-managed operational configuration YAML verbatim (`configYaml`,
    `configSchemaVersion`, `configDigest = sha256(canonicalYaml)`, monotonic
    `configRevision`, `expectedConfigRevision`, `idempotencyKey`, 64 KiB cap).
  - **Strict two-file host separation:** Every host maintains two physically
    separate configuration files: the hub-managed operational overlay file
    (`host-managed-config.yaml`, written strictly after local validation) and
    the host-sovereign local configuration file (never stored in, served by, or
    writable through the hub).
  - **Strict dual-side validation:**
    1. **At hub write (`OP-EXT-18`):** The hub parses `configYaml` strictly
       (forbidding duplicate keys, YAML anchors/aliases, and unsafe tags; max
       64 KiB), validates it against the closed operational schema for
       `configSchemaVersion`, rejects any unknown key, and explicitly **forbids**
       every host-sovereign key (signing keys, provider/forge/tracker
       credentials, `base_url` / `provider_hosts` endpoint pins, `ADR-0032`
       connector/MCP approvals, and physical hard safety ceilings). On success,
       the hub commits the new `configRevision` alongside an immutable audit
       record (`actorPrincipalId`, `beforeDigest`, `afterDigest`,
       `configRevision`, `appliedAtMs`), exposes the active `configRevision` in
       `host.hello`, and emits a `host.config.updated` notice on `host.feed`.
    2. **On apply at host (signed readback and monotonic apply guard):** The
       host fetches the verified YAML through signed per-host readback
       (`POST /v1/config/get` `host.config.get` on `host`, Layer 1 `RFC 9421` +
       hub-signed reply), verifies `configDigest`, and executes an atomic
       **monotonic apply check**: it compares the fetched `configRevision`
       against its durable `appliedConfigRevision` and **ignores** any delayed
       fetch with `configRevision <= appliedConfigRevision` (intentional
       rollbacks publish prior YAML content at a new higher `configRevision`).
       For any strictly newer revision, the host **re-validates locally**
       against its tested-set operational schema and local physical safety
       ceilings (refusing any sovereign key or ceiling exceedance). If local
       validation fails, the host keeps its last known-good operational overlay
       active and reports `rejectedConfigRevision` + `configStatus: "rejected"`
       + `configErrorCode` in `OP-HOST-03` (`host.status`); on success it
       atomically replaces `host-managed-config.yaml`, persists
       `appliedConfigRevision = configRevision`, and echoes
       `appliedConfigRevision` + `configStatus: "applied"` in `host.status`.
- **State transition / Durable decision point:** Serialized directory/host-partition commit writes verified `configYaml`, advances `configRevision`, appends immutable audit log, and emits `host.config.updated`; host independently validates and enforces monotonic `configRevision > appliedConfigRevision` before applying
- **Allowed effects:** Updates bounded operational knobs (slot targets below local physical ceilings, schedules, routing preferences) without ever touching host-sovereign identity, credentials, endpoint pins or connector approvals
- **Transport / Route & Proof:** Deferred `POST /feed/fleet/hosts/:hostId/config` (plus dry-run validate/diff) on `feed`/`auth`, signed host readback `POST /v1/config/get` (`host`), `host.config.updated` on `host.feed`, and cutover-reserved config feedback fields on `OP-HOST-03` (`host.status`)
- **Limits, Timeouts & Retries:** Max 64 KiB YAML payload; `idempotencyClass: "keyed-replay"`; 5s deadline; optimistic concurrency via `expectedConfigRevision`
- **Coded failure modes:** `invalid-request`, `unauthorized`, `csrf-failed`, `outside-scope`, `stale-revision`, `key-reused`, `payload-too-large`, `recovery-paused`, `internal-defect`

### `OP-EXT-19` — `host.ownership.reassign` (`v: 1`)

- **Disposition / Scope:** `new` · `later`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Fleet Administrator → Hub Directory · `feed`, `auth`
- **Hub instance / Subject:** Enrolled host metadata (`hostId`, `hostKind`, `ownerPrincipalId`, `teamIds[]`, `poolId`) guarded by `expectedHostRevision`
- **Permission:** Caller holds `"fleet.admin"` capability (never available to `"work.operate"` or read-only team managers), passes exact `Origin` + `X-Jig-Csrf` on browser writes, and supplies `idempotencyKey` and `expectedHostRevision`
- **Design contract (post-cutover extension):**
  - Updates `hostKind` (`"personal" | "shared"`), `ownerPrincipalId` (individual
    principal ID for personal hosts or `null` for shared hosts), and
    post-cutover `teamIds[]` / `poolId` directly in the hub directory with
    **zero host re-enrollment** required.
  - Atomically appends an immutable audit record (`actorPrincipalId`,
    `hostId`, previous and new ownership/team assignments, `appliedAtMs`),
    advances `grantRevision` and recomputes `scopeDigest` over the full
    effective repository, team and visible-host set for every affected viewer,
    then executes ordered `OP-EFF-07` (`grant.propagate`)—including the
    in-flight reply fence that rechecks `(grantRevision, scopeDigest)` before
    emitting any constructed read/poll response—and delivers `scopeInvalidation`
    (`reset: true`) to both the previous and new owners and teams so no
    in-flight old-scope response escapes.
- **State transition / Durable decision point:** Directory partition commits ownership/team reassignment and write-ahead authorization ledger entry atomically, then executes `OP-EFF-07` propagation
- **Allowed effects:** Reassigns host visibility and team/pool affiliation cleanly when contributors change teams or convert hardware to shared pools without rotating host signing keys
- **Transport / Route & Proof:** Deferred `POST /feed/fleet/hosts/:hostId/ownership` on `feed`/`auth`
- **Limits, Timeouts & Retries:** Body max 16 KiB; `idempotencyClass: "keyed-replay"`; 5s deadline; optimistic concurrency via `expectedHostRevision`
- **Coded failure modes:** `invalid-request`, `unauthorized`, `csrf-failed`, `outside-scope`, `not-found`, `stale-revision`, `key-reused`, `recovery-paused`, `internal-defect`
