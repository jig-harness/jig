# Ordering, identifiers and recovery

This chapter specifies the complete identifier taxonomy, canonical byte and
digest encodings, serialized write-ahead recovery log commit order, attempt and
effect state machines, host incarnation restart rules, restore fence and
opening predicate, grant-revision propagation, tightened four-way
reconciliation and per-store cutover migration for the
[hosted hub protocol](README.md).

## Identifier taxonomy

Every identifier in the protocol has one authoritative owner, one monotonicity
or uniqueness rule, one syntactic bound and one lifetime. Never reuse one
identifier for two purposes or infer authority from a display name.

| Identifier | Layer | Owner | Scope & ordering rule | Format & bounds | Lifetime |
| --- | --- | --- | --- | --- | --- |
| `instanceId` | Layer 1 header (and signed grants/receipts/cursors) | Hub provisioning | Globally unique per [hub instance](../../GLOSSARY.md#hub-instance); constant across authorized moves and key rotation | `^[A-Za-z0-9._-]{1,128}$` | Permanent for the instance |
| `workId` / `subject` | Layer 3 payload | Hub work partition | Stable logical identity of one work item; preserved across retries | `^[A-Za-z0-9._:-]{1,128}$` | Until work closes/merges and retention expires |
| `id` | Layer 2 envelope | Message sender | Unique per logical message within `(instanceId, sender, kind)`; reused unchanged across retries | `^[A-Za-z0-9._-]{1,128}$` | Retained through deduplication/replay window |
| `idempotencyKey` | Layer 3 payload | Requesting client / dispatcher | Unique per logical mutation within `(instanceId, caller, op)`; bound to canonical `SHA-256` payload digest | `^[A-Za-z0-9._:-]{1,128}$` | Retained across restarts through replay horizon |
| `sourceRevision` | Layer 3 payload | External source / integration runtime | Monotonic sequence or version assigned by the connector/source per `(sourceInstanceId, target, factFamily)` | Safe integer `1..9007199254740991` | Monotonic within connector/source |
| `evidenceRevision` | Layer 3 payload | Hub source/work partition exclusively | Strictly increasing integer (`>= 1`) per target (`workId`, PR or issue) inside one `instanceId`; persisted in write-ahead log so it never resets on restore | Safe integer `1..9007199254740991` | Monotonic per target; never resets |
| `hostSampleSeq` | Layer 3 payload | Enrolled dispatcher | Strictly increasing integer (`>= 1`) per `(hostId, incarnation)` for `host.status` samples | Safe integer `1..9007199254740991` | Monotonic per incarnation; resets on new `incarnation` |
| `requestRevision` | Layer 3 payload | Hub work partition | Strictly increasing integer (`>= 1`) per durable `requestId` (`work.retry`, `work.hold`, `work.release`, `work.stop`) | Safe integer `1..9007199254740991` | Monotonic per request |
| `streamSeq` | Layer 3 payload | Hub feed writer | Strictly increasing integer (`>= 0`) per feed partition or subscriber stream | Safe integer `0..9007199254740991` | Monotonic per stream; reset on restore/re-snapshot |
| `evaluationGeneration` | Layer 3 payload | Hub work partition | Strictly increasing integer (`>= 1`) per `workId`; incremented on every source change, request, result or due deadline | Safe integer `1..9007199254740991` | Monotonic per `workId`; older evaluations discarded in full |
| `attempt` | Layer 3 payload | Hub work partition | Strictly increasing integer (`>= 1`) per `workId`; incremented on every new granted attempt | Safe integer `1..9007199254740991` | Monotonic per `workId`; never reused on retry |
| `leaseId` | Layer 3 payload (hub ↔ dispatcher only) | Hub work partition | Random 128-bit lowercase hex identifying one attempt lease; **never passed to local worker** | `^[a-f0-9]{32}$` | 5-minute renewable lifetime (+ 60s drain margin) |
| `ownerLeaseId` / `ownerGeneration` | Layer 3 payload | Hub work partition | Random 128-bit lowercase hex + strictly increasing integer (`>= 1`) per repository owner acquisition | `^[a-f0-9]{32}$` / safe integer `>= 1` | 5-minute renewable lifetime (+ 60s drain margin) |
| `offerId` | Layer 3 payload | Hub work partition | Random 128-bit lowercase hex binding one `work.offered` / `duty.offered` to `(workId, evaluationGeneration, hostId, incarnation, grantRevision)` | `^[a-f0-9]{32}$` | Short bounded expiry (default 60s) or invalidated on next `evaluationGeneration` |
| `reservationId` | Layer 3 payload | Hub work partition | Random 128-bit lowercase hex identifying one `effect.reserve` record bound to `(workId, attempt, effectKind, effectDigest)` | `^[a-f0-9]{32}$` | 60s unconsumed; permanent through settlement once consumed |
| `invocationId` | Layer 3 payload | Dispatcher / trusted publisher | Random 128-bit lowercase hex identifying one single handoff attempt for `effect.consume` | `^[a-f0-9]{32}$` | Single-use; journaled locally before `effect.consume`, burned unused or consumed once |
| `grantRevision` | Layer 3 payload | Hub directory partition | Opaque strictly increasing integer (`>= 1`) per viewer grant and (separately) per host grant; persisted across restarts | Safe integer `1..9007199254740991` | Monotonic per principal; mirrored to partitions |
| `scopeDigest` | Layer 3 payload & viewer cursor | Hub directory partition | Canonical `sha256:<hex>` hash of a viewer's sorted effective scope (repositories, hosts, capabilities and future team subtree) | `^sha256:[a-f0-9]{64}$` | Recomputed on every effective-scope change |
| `authorityGeneration` | Layer 1 header + per-binding target + local work orders | Source owner / protected registry | Strictly increasing integer (`>= 1`) per hub instance / managed source binding; advanced on cutover, restore transfer or mode removal | Safe integer `1..9007199254740991` | Monotonic per source; persisted outside hub backups |
| `recoveryEpoch` | Layer 1 header + `POST /v1/epoch` | Hub external recovery anchor | Strictly increasing integer (`>= 0`) per `instanceId`; incremented outside backup set on every restore before opening listeners | Safe integer `0..9007199254740991` | Monotonic per instance; invalidates all pre-restore signed proofs |
| `incarnation` | Layer 1 header (and grant terms) | Enrolled host / integration runtime | Unique identifier of one local process-state boot; advanced via authenticated `host.hello` restart handshake while fencing prior incarnation | `^[A-Za-z0-9._-]{1,128}$` | Constant while process lives; superseded incarnation is fenced |
| `cursor` | Layer 3 payload | Hub feed writer | Opaque base64url HMAC-signed token (max 4096 chars) binding `(instanceId, audience, caller, grantRevision, scopeDigest, filters, streamHeads)` | `^[A-Za-z0-9_-]{1,4096}$` | Expires on retention trim, restore or scope change; confers zero authority |
| `threadRevision` | Layer 3 payload | Hub / forge adapter | Monotonic revision of one PR review thread frozen in `review.respond` | Safe integer `1..9007199254740991` | Monotonic per thread |

## Canonical encodings and digest definitions

All digests and custom signatures use deterministic canonical JSON (`RFC 8785`
JSON Canonicalization Scheme, UTF-8 encoded, no trailing newline) or explicit
newline-delimited UTF-8 tuples:

1. **Canonical request/idempotency digest:** `sha256:<hex>` over `RFC 8785`
   canonicalization of the Layer 3 `payload` object (excluding `idempotencyKey`
   when comparing content equivalence under the same key).
2. **`effectDigest`:** `sha256:<hex>` over `RFC 8785` canonicalization of
   `{ effectKind, workId, attempt, target }` so every effect reservation and
   admission receipt binds the exact operation target, commits and artifact
   digests.
3. **`policyDigest`:** `sha256:<hex>` over `RFC 8785` canonicalization of the
   parsed repository policy document (`{ defaultBranchCommitSha, normalizedPolicy }`)
   supplied by `OP-ID-10` (`policy.sync`).
4. **`localBurnAttestation` signature input:** Ed25519 signature computed with
   the host's persistent signing key over exact UTF-8 bytes:
   `jig-burn-v1\n<instanceId>\n<hostId>\n<incarnation>\n<reservationId>\n<invocationId>\n<burnedAtMs>\nlocal-burn-unused`.
5. **`scopeDigest`:** `sha256:<hex>` over `RFC 8785` canonicalization of
   `{ fleetScope, repositories: sorted, ownedHosts: sorted, capabilities: sorted }`.

## Serialized write-ahead recovery log and persistence-before-ack

### Single-writer serialized partition decision order

A hub partition must **never** append a tentative admission to its external
recovery log before the deciding partition check has ruled that the transition
is allowed. Otherwise a race with `work.stop`, `grant.propagate` or lease
expiry could append `possibly-sent` for an operation the partition subsequently
refused, corrupting restore replay.

Every partition (directory, work, repository, tracker) enforces one serialized
single-writer critical section (exclusive per-partition writer mutex in SQLite;
serializable/row-locked partition fence in PostgreSQL) for all consequential
mutations—access revocations and narrowings, stops, holds, retry requests,
retry-budget debits, `evidenceRevision` increments, `work.claim` grants,
`effect.reserve`, `effect.consume`, `effect.abandon`, `effect.reconcile`,
`effect.escalate` and outbound delivery identities:

1. **Acquire exclusive partition writer lock** (holding no remote network call
   while inside the lock except the bounded local/anchor recovery log append
   step below).
2. **Validate and decide completely against committed partition state:**
   verify `authorityGeneration`, enabled `grantRevision`, live `leaseId` (and
   `ownerLeaseId` + `ownerGeneration` for owner duties), `evidenceRevision`,
   idempotency table, active stops/holds, matching durable proposal (for patch
   publication) and branch/item exclusivity. If refused, record nothing in the
   recovery log (or record only an explicit idempotent refusal if required) and
   release the lock immediately.
3. **Append the exact decided transition to the independent external recovery
   log** (write-ahead outside the SQLite backup set) carrying:
   `{ instanceId, partition, seq: appliedSeq + 1, expectedPrevSeq: appliedSeq,
   opId, idempotencyKey, payloadDigest, decidedTransition }`, using an exclusive
   conditional create on `seq` (and persisting any referenced immutable payload
   first). Wait for durable acknowledgement from the external anchor.
4. **Commit the local SQLite partition transaction** applying the exact same
   `decidedTransition`, advancing `appliedSeq` to `appliedSeq + 1`, and writing
   the idempotency outcome atomically. Release the partition writer lock.
5. **Sign and return the reply** only after Step 4 commits.

**Crash and failure recovery at each step:**

- *Crash before Step 3 commits:* Anchor has no entry at `appliedSeq + 1`; local
  database is unchanged; restart sees `anchorHighest === appliedSeq` and resumes
  cleanly.
- *Step 3 unacknowledged or Step 4 fails:* The writer immediately raises the
  in-process reconciliation fence (`503 recovery-paused` on all admissions for
  that partition) and never allocates `appliedSeq + 2`. Recovery reads the
  anchor's highest sequence: if `appliedSeq + 1` is absent, no transition took
  effect; if `appliedSeq + 1` is present, recovery applies that exact decided
  transition idempotently to local SQLite and advances `appliedSeq` before
  lifting the fence. Because Step 2 already validated and decided the transition
  under the exclusive partition writer lock before Step 3 appended it, **every
  record in the external recovery log is a valid, decided transition** that
  replay can always apply safely.

### Cross-partition source-to-work invalidation obligation

When `OP-SRC-01` (`webhook.github`), `OP-SRC-02` (`webhook.linear`) or
`OP-SRC-05`–`OP-SRC-08` commits a source update in a repository or tracker
partition, it atomically records a **resumable invalidation obligation**
(`{ sourcePartition, targetKey, sourceWatermark, appliedToWork: false }`) in
the same intake transaction before returning `202`/`200`:

- A background worker (and any duplicate delivery of the same webhook) resumes
  every unapplied obligation by updating the work partition's `evidenceRevision`
  and bumping `evaluationGeneration`, then marking `appliedToWork: true`.
- Before admitting `work.claim` or `effect.consume`, the work partition verifies
  that no unapplied invalidation obligation exists for the target repository or
  tracker item (or applies pending obligations first). A crash between source
  intake and work-partition update can never leave stale eligibility claimable.

### Persistence-before-ack across clients

- **Dispatcher feed (`OP-HOST-01`, `OP-HOST-02`):** Durably fsync received
  events/offers to the local journal before sending `host.ack` or advancing
  cursor. Never acknowledge an unvalidated message.
- **Dispatcher pre-consume journaling (`OP-EFF-02`):** Before sending
  `effect.consume`, the dispatcher must durably journal
  `(reservationId, invocationId, effectKind, effectDigest, state: "consume-pending")`
  under its single-writer local admission journal so a crash during consume
  never loses track of the in-flight invocation.
- **Viewer feed and CLI watch (`OP-VIEW-03`, `OP-VIEW-06`):** Apply all
  `updates` and `removals` (or all parts `1..N` of a split batch) atomically
  before saving `cursor`. `jig hub watch --cursor-file` flushes stdout before
  atomically renaming the cursor file.

## Attempt and effect state machines

### Work attempt state machine

```mermaid
stateDiagram-v2
  [*] --> Offered : evaluationGeneration commits
  Offered --> Declined : work.decline (triggers immediate re-offer)
  Offered --> Expired : offerExpiresAtMs passes (triggers re-offer)
  Offered --> Claimed : work.claim -> work.granted (leaseId)
  Claimed --> LaunchReserved : effect.reserve (launch)
  Claimed --> Closed : lease.release / work.result (terminal)
  LaunchReserved --> Running : effect.consume (launch) + confirmed-applied
  LaunchReserved --> Uncertain : effect.consume reply lost (possibly-started)
  Running --> Proposed : work.result (resultKind: proposal, patchDigest)
  Running --> Closed : work.result (terminal, no pending effects)
  Proposed --> PublishReserved : effect.reserve (git.push / forge.write / tracker.write / pr.merge)
  PublishReserved --> PublishSettled : effect.consume -> confirmed-applied / definite-refusal
  PublishReserved --> Uncertain : effect.consume reply lost (possibly-sent)
  PublishSettled --> Closed : work.result (terminal) + lease.release
  Uncertain --> Closed : effect.reconcile (confirmed-applied / definite-refusal / confirmed-absent)
  Uncertain --> Escalated : effect.escalate / proof invalid
  Escalated --> Closed : Admin CLI operator-resolved
```

**Strict `work.claim` replay and freshness ordering (`OP-HOST-04`):**

1. Verify authentication, scope, `grantRevision` and `authorityGeneration`.
2. **Look up `(instanceId, hostId, "work.claim", idempotencyKey)` first** (before
   checking `offerId` expiry or `evaluationGeneration` freshness):
   - If found with a different payload digest → fail `409 key-reused`.
   - If found with matching digest and the granted `leaseId` is still live →
     return the **exact same live `work.granted`** (same `attempt` and
     `leaseId`).
   - If found with matching digest and the lease already lapsed → return
     `409 lease-expired` (or `409 attempt-closed` if closed), never silently
     minting a second attempt.
3. For a new `idempotencyKey`, enforce `offerId` live and bound to `(hostId,
   incarnation, grantRevision)`, `evaluationGeneration` current,
   `evidenceRevision === expectedEvidenceRevision`, no active stop/hold, and
   exclusivity free.

**Proposal vs terminal `work.result` (`OP-HOST-07`):**

- `resultKind: "proposal"` records a durable worker proposal (`attempt` +
  `patchDigest` + `executionMeta` + `usage` + `actorAttribution`) while keeping
  the attempt active so publication can proceed. `effect.reserve` may run in
  parallel with `work.result (proposal)`, **but `effect.consume` for any patch
  publication (`git.push`) requires a matching durable proposal with the exact
  `(attempt, patchDigest)` already committed** (otherwise `409 proposal-mismatch`).
- `resultKind: "terminal"` (`completed | refused | failed | aborted`) closes
  the attempt once no unresolved effect remains; if a terminal result arrives
  before a pending `effect.consume`, `effect.consume` fails closed with
  `409 attempt-closed`.

### Unified effect state machine and four-way reconciliation

Every consequential action (`launch`, `git.push`, `forge.write`, `tracker.write`,
`pr.merge`) transitions through one closed set of states:

- `reserved` → may transition to `abandoned` via conditional `effect.abandon`
  (`OP-EFF-08`, serialized against `effect.consume`), or expire cleanly after
  60s, or transition to `possibly-started` (`launch`) / `possibly-sent`
  (writes/merges) via `effect.consume` (`OP-EFF-02`).
- `possibly-started` (`launch`) → on successful spawn + `effect.reconcile`
  (`confirmed-applied` with runtime fence token), transitions to `running`
  (exclusivity remains held until verified terminal process exit is settled via
  `work.result (terminal)` + `lease.release` or final exit reconciliation).
- `possibly-sent` (writes/merges) → **every successful publication flow must
  call `effect.reconcile` (`confirmed-applied`)** with typed `appliedProof` to
  settle the effect and release branch/item exclusivity. If the reply to
  `confirmed-applied` is lost, retrying `effect.reconcile` with the same
  `idempotencyKey` is safe and idempotent.
- **Four mutually exclusive settlement paths:**
  1. **`confirmed-applied` (`POST /v1/effect/reconcile`):** Requires a typed,
     non-empty `appliedProof` matching `effectKind` (e.g., `git.push` requires
     `observedNewHeadSha === expectedNewHeadSha` matching `patchDigest`;
     `forge.write` requires created `commentId`/`reviewId` or verified label
     delta; `tracker.write` requires observed `trackerRevision`; `pr.merge`
     requires `mergeCommitSha` + `mergedHeadSha === certifiedHeadSha`; `launch`
     requires runtime isolation handle + `startedAtMs` and keeps exclusivity
     held in `running` until verified terminal exit).
  2. **`definite-refusal` (`POST /v1/effect/reconcile`):** For authoritative
     synchronous rejection after local handoff on the **same `invocationId`**
     with transport retries disabled (e.g., `git push --force-with-lease`
     non-fast-forward reject, GitHub HTTP `403`/`405`/`409` branch protection or
     merge conflict, or local OS spawn error before process start). Carries a
     typed `refusalProof` (`{ refusalSource, httpStatus?, gitExitCode?,
     observedHeadSha?, rejectedAtMs }`) and releases exclusivity cleanly without
     requiring a reboot or human escalation. Ambiguous timeouts or dropped
     connections never qualify as `definite-refusal`.
  3. **`confirmed-absent` (`POST /v1/effect/reconcile`):** Permitted **only**
     when sender impossibility and absence are proved without relying on an
     unverified self-assertion or point-in-time read alone:
     - **(a) Durable pre-handoff local-burn attestation:** Under the host's
       protected single-writer admission journal (with monotonic local counter /
       rollback detection and crash-unknown state), `invocationId` transitioned
       atomically from `consume-pending` to `burned-unused` **before** any
       handoff could start (mutually exclusive with `handoff-started`), signed
       with the persistent Ed25519 signing key (`jig-burn-v1` canonical bytes),
       **plus** absence confirmation (`checkedAtMs` within bounded ±30s skew of
       hub-observed `admittedAtMs`, or verified via Hub-side source read).
     - **(b) For `launch` after crash/restart:** Verified OS/runtime fence
       (for example, systemd scope/cgroup exited with zero surviving processes)
       plus terminal process confirmation.
     - **(c) For external writes (`git.push`, `forge.write`, `tracker.write`,
       `pr.merge`):** A destination or transport guarantee proving a potentially
       submitted request cannot still land (for example, revoked/expired
       short-lived push/merge credential at destination or destination token
       fence) plus Hub-verified source absence. A point-in-time forge read alone
       or a self-asserted new `incarnation` after a post-handoff crash is
       **never** sufficient to clear an uncertain push or merge—those must call
       `effect.escalate` (`OP-EFF-09`) and keep exclusivity held.
  4. **`operator-resolved` (Server Admin CLI only — never accepted on `/v1/*`):**
     Authenticated hub administrator runs `jig hub resolve-effect <reservationId>`
     after inspecting the real machine/source state, recording `operatorId`,
     `decision` (`applied | absent`), `externalCheckSummary`, `reason` and
     `resolvedAtMs` in the recovery log and audit log.

## Host incarnation restart and fencing

A clean host restart or crash recovery with an intact persistent Ed25519
[host signing key](../../GLOSSARY.md#host-signing-key) does **not** require
manual administrator re-approval:

1. The restarted dispatcher generates a fresh `incarnation` (for example,
   `boot7`) and calls `OP-ID-06` (`POST /v1/hello`) signed with its intact
   Ed25519 signing key under Layer 1 `X-Jig-Incarnation: "boot7"`, carrying
   `previousIncarnation: "boot6"` in `payload`.
2. In one directory + work-partition transaction (after write-ahead ledger
   append), the hub verifies the host's persistent signing key and
   `previousIncarnation === activeIncarnation`, atomically promotes `boot7` as
   the host's active incarnation, and **fences `boot6`** so any delayed or
   replayed request carrying `X-Jig-Incarnation: "boot6"` fails closed with
   `409 incarnation-fenced`.
3. Immediately after `host.hello` succeeds, the dispatcher calls `OP-HOST-20`
   (`POST /v1/held-state`) to discover every lease, unconsumed reservation and
   unresolved effect belonging to `boot6` (or `boot7`). The active incarnation
   (`boot7`) of the same enrolled host is authorized to call `effect.abandon`
   for unconsumed `boot6` reservations, `effect.reconcile` for `boot6` effects
   that satisfy the strict proof rules above (runtime fence for `launch`,
   `confirmed-applied` if source shows the write landed), and `effect.escalate`
   for any post-handoff uncertain external write.
4. **When manual re-approval is still required:** A lost, replaced or suspected
   compromised Ed25519 signing key, an expired 90-day credential, or a cloned /
   restored host image still requires administrator revocation (`OP-ID-09`) and
   fresh enrollment (`OP-ID-02`–`OP-ID-05`).

## Expiry, quarantine, outage and stop propagation

| Object / Check | Lifetime / Bound | Expiry & quarantine behaviour |
| --- | --- | --- |
| Work attempt lease (`leaseId`) | 5 minutes, renewed ~60s (+ 60s drain margin) | Expiry stops new `effect.reserve`/`effect.consume`. Never releases exclusivity while any `possibly-started`, `running`, `possibly-sent` or `escalated` effect exists. |
| Owner lease (`ownerLeaseId`) | 5 minutes, renewed ~60s (+ 60s drain margin) | Failover to another `ownerEligible: true` host after 6 minutes without renewal (outside quarantine). |
| Work/duty offer (`offerId`) | Default 60s (`offerExpiresAtMs`) | Unclaimed expired offers trigger hub deadline re-evaluation to re-offer to the next eligible host. |
| Unconsumed `effect.reserve` | Default 60s (`reservationExpiresAtMs`) | Expires cleanly or cleared early via conditional `OP-EFF-08` (`effect.abandon`). |
| Signed admission receipt (`effect.admitted`) | `receiptExpiresAtMs = min(leaseExpiresAtMs, evidenceDeadlineAtMs)` where `evidenceDeadlineAtMs` is the earliest expiry of all gating evidence (60s for `pr.merge`, 10 min for readiness, 5 min default for other writes) | Host checks monotonic elapsed time since request start and rejects observed suspend or clock jump before local handoff. |
| `RFC 9421` signature & nonce | `expires - created <= 60s` (±30s skew); nonce retained until `(expires + 30) * 1000` | Rejects expired proofs and closes trailing-skew replay window completely. |
| Merge readiness evidence | 10-minute active bound (`readinessExpiresAtMs`) | Browser/CLI computes remaining lifetime against `serverTimeMs` offset (not raw client wall clock) and clears rank/command offline when expired. |
| Delegated merge admission (`ADR-0030`) | 60 seconds (`evidenceCheckedAtMs`) | Every admission fact read within 60s before send. |
| Startup / post-restore quarantine | Minimum 6 minutes (`quarantineUntilAtMs`) | Accepts `epoch.fetch`, `host.hello`, `host.status`, `host.held-state`, `effect.status`, `effect.reconcile`, `effect.escalate`; refuses `work.claim`, `owner.lease.acquire`, `effect.reserve`, `effect.consume` with signed `503 quarantine-active`. |

**Stop/hold propagation and quarantine/outage handling for running workers:**

- When `work.stop` or `work.hold` commits, the hub immediately pushes
  `work.stopped` on `host.feed` (`OP-HOST-01`) and returns `status: "work-stopped"`
  on the host's next `lease.renew` (`OP-HOST-05`). Upon receiving either signal
  (or `lease-lost` / `lease-expired`), the dispatcher sends `worker.cancel`
  (`OP-WORK-10`) over `stdin` with a bounded cleanup deadline (default 15s),
  force-kills uncooperative workers on cleanup expiry, retains local capacity
  until verified process exit, and reports `work.result (aborted)`.
- **During 6-minute quarantine or hub outage:** Because quarantine (6 minutes)
  matches/exceeds the 5-minute lease + 60-second drain, any running worker whose
  lease cannot be renewed before `leaseExpiresAtMs` is **not** silently
  re-adopted after reconnect: the dispatcher cancels the worker cleanly when its
  local lease deadline passes (preventing wasted spend), discards unsent
  patches, reconciles any already-consumed effects via `OP-HOST-20` +
  `OP-EFF-04` once hub contact returns, and waits for a fresh hub offer after
  quarantine lifts.

## Restore fence, recovery epoch and reopening predicate

After a hub database restore or host replacement from backup, admissions stay
closed until **all six conditions** of the restore-open predicate hold:

1. **Durable exclusive coordinator fence:** Acquire an exclusive external lease
   or fence token on the recovery-log anchor (incrementing `fenceEpoch` in the
   anchor) and disable/revoke the old coordinator's signing key access so no
   stale replica can sign replies or append to the external log.
2. **Complete contiguous recovery-log and authorization-ledger replay:** Replay
   every entry from `restoredApplied + 1` through the anchor's highest sequence
   in order across every partition (restoring revocations, narrowings, stops,
   pending requests, retry-budget debits, `evidenceRevision` watermarks and
   unresolved effects). Any gap, missing immutable payload, behind anchor or
   version mismatch keeps the hub permanently in `503 recovery-paused`.
3. **External `recoveryEpoch` advance:** Increment `recoveryEpoch` in the
   external anchor outside the backup set before opening any listener,
   cancelling all in-flight joins/challenges and invalidating all feed cursors.
   Every client persists its highest verified `recoveryEpoch` per `instanceId`
   and rejects any reply carrying a lower epoch.
4. **Bounded unauthenticated `POST /v1/epoch` lane:** Serve `POST /v1/epoch` on
   a dedicated rate-limited, bounded-concurrency lane separate from
   authenticated recovery traffic so unauthenticated probes cannot starve
   reconnecting hosts.
5. **Minimum 6-minute quarantine elapsed:** Hold `quarantineUntilAtMs >= startAtMs + 360000`
   while reconnecting hosts run `host.hello`, `host.held-state`, `effect.status`,
   `effect.reconcile` and `effect.escalate`.
6. **Verified source authority bindings:** Where the restore transfers authority
   or replaces a compromised instance, advance `authorityGeneration` in the
   protected forge/tracker mode registry (`OP-EFF-06`) and verify every bound
   repository/tracker generation (`OP-ID-11`) before reopening admissions.

## Grant-revision propagation order

Access changes span the directory partition and all affected work, repository
and host partitions (`OP-EFF-07`):

```mermaid
flowchart TD
  Start["Grant narrowed or revoked"] --> L["1. Append write-ahead authorization ledger"]
  L --> DIR1["2. Block new admissions in directory; reject credentials & close held polls"]
  DIR1 --> P["3. Disable old grantRevision & leases in every affected partition"]
  P --> DIR2["4. Confirm revocation in directory"]
  DIR2 --> F["5. Emit grant.changed (host) & scopeInvalidation + reset (viewer)"]
```

- **Exact race boundary between revocation and `effect.consume`:** Directory
  closure immediately gates all new requests at the HTTP/directory boundary, and
  revocation is confirmed in the directory only after every affected partition
  disables the old `grantRevision`. Inside the work partition's single-writer
  commit order, either (a) partition disable commits first—causing any in-flight
  `effect.consume` under the old `grantRevision` to fail closed with
  `403 grant-stale`—or (b) `effect.consume` committed before local disable, in
  which case that single already-admitted operation and its branch/item
  exclusivity lock remain preserved until settled via `OP-EFF-04` (while every
  subsequent admission under the old revision is blocked).
- **Enabling / widening:** Approve the fresh higher `grantRevision` in the
  directory first, then enable it in affected partitions. Reject out-of-order
  updates; incomplete changes stay closed and resume from durable progress.

## Pending-record cutover migration

Cutover from the legacy plugin/dispatcher to the hosted hub is one coordinated
drained migration. Every existing local and external store must be accounted for
before `authorityGeneration` advances; any unsettled store blocks activation:

| Legacy store / record | Cutover disposition | Verification before enabling managed mode |
| --- | --- | --- |
| `state.sqlite` (drive/pickup history, launch records, outcome log) | **Drain + import** active stops, retry budgets and open item/PR links into hub work partition; archive historical rows read-only | Zero live local launches; all active stops and retry counts verified in hub recovery log |
| `hub-report.sqlite` (unsent host report outbox) | **Drain / flush** all pending usage and outcome reports to settled snapshot, then discard local outbox | Zero unacknowledged usage or outcome rows remaining |
| `disables.json` and offline `OwnerReleaseProof` (`owner_release_proof`) | **Undo + discard** all offline owner releases while previous peers acknowledge revocation | Zero active offline owner disables; legacy route removed |
| Merge journal (`merge-journal`) and `$JIG_HOME/merge.pause` (`ADR-0030`) | **Settle + import** any unfinished/mismatched merge fence into hub `escalated` effect state; carry active `merge.pause` stop | Zero unresolved merge journal entries without matching hub `escalated` lock |
| `jig send hold` records and `jig:hold` PR labels | **Import** every active hold and human stop into hub work partition (`work.hold` / `work.stop`) | Count and keys of imported holds match legacy holds 1-to-1 |
| Pending re-arm requests (`dispatch-rearm-request`) | **Settle or import** open unconsumed rearms as durable `work.retry` requests in hub work partition | No pending rearm dropped silently |
| Local steward submission files (`steward-records`) | **Drain / apply** or explicitly reject pending submissions before stopping legacy tick | Zero unapplied steward submission files on disk |
| Follow-up waivers and terminal waiver records | **Import** active waivers into hub follow-up settlement rules | All active waivers preserved across cutover |
| External forge/tracker claims & PR ledger checkpoints (`dispatch-launch-claim`, `drive-takeover-claim`, `followup-claim`, `tracker-claim-marker`, `drive-ledger`) | **Reconcile + retain** external records; close stale dead-host claims cleanly; keep external markers readable for humans | Zero orphaned active claims from decommissioned legacy identities; old automation credentials revoked at forge/tracker |
| Legacy cron/systemd timers and plugin-cache `launcher.ts` | **Stop + remove** all timers and replace cache launchers with pinned standalone `jig` harness | Verified zero running legacy timers; signed release manifest verified locally (`OP-WORK-01`); hosts enrolled afresh (`OP-ID-02`–`OP-ID-05`) |
