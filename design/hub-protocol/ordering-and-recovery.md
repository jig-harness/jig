# Ordering, identifiers and recovery

This chapter specifies the complete identifier taxonomy, canonical byte and
digest encodings, serialized write-ahead recovery log commit order, attempt and
effect state machines, host incarnation restart rules, restore fence and
opening predicate, grant-revision propagation, tightened four-way
reconciliation and writer exclusion at cutover for the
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
| `authorityGeneration` | Layer 1 header + per-binding target + local work orders | Source owner / protected registry, or the hub's store | Strictly increasing integer (`>= 1`) per hub instance / managed source binding; advanced on cutover, restore transfer or mode removal | Safe integer `1..9007199254740991` | Monotonic per source; persisted outside hub backups, in the registry or the recovery log |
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
4. **`localBurnAttestation` & hash-chained journal digest inputs:**
   - Empty journal (`seq = 0`) genesis digest:
     `sha256(RFC 8785({ hostId, incarnation, instanceId, kind: "journal-genesis" }))`,
     initialized in the Hub's retained per-incarnation anchor map
     `(seq -> tipDigest)` at enrollment or incarnation advance.
   - Each journal entry (`seq >= 1`) digest:
     `entryDigest = "sha256:" + hex(SHA-256(RFC 8785({ entryKind, invocationId, prevDigest, recordedAtMs, reservationId, seq })))`.
   - Ed25519 signature over exact UTF-8 bytes:
     `jig-burn-v1\n<instanceId>\n<hostId>\n<incarnation>\n<reservationId>\n<invocationId>\n<baseAnchorSeq>\n<baseAnchorDigest>\n<anchoredTipSeq>\n<anchoredTipDigest>\n<journalSeq>\n<journalPrevDigest>\n<checkpointKind>\n<checkpointSeq>\n<checkpointTipDigest>\n<burnedAtMs>\nlocal-burn-unused`
     (binding every burn attestation to the Hub-retained `baseAnchorSeq`, live
     anchor `(anchoredTipSeq, anchoredTipDigest)`, canonical `chainProof[]`
     through `journalSeq` to `(checkpointSeq, checkpointTipDigest)`, and the
     host's independent local monotonic rollback guard).
5. **`scopeDigest`:** `sha256:<hex>` over `RFC 8785` canonicalization of
   `{ fleetScope, repositories: sorted, teamIds: sorted, visibleHostIds: sorted, capabilities: sorted }`
   (using empty arrays `[]` where a viewer has no teams or no visible hosts,
   where `visibleHostIds` is the sorted canonical set of every host visible
   under the viewer's `fleetScope`—owned hosts, authorized shared hosts and
   post-cutover team hosts). Cursor validation, `OP-EFF-07` (`grant.propagate`)
   and `OP-EXT-19` (`host.ownership.reassign`) all derive `scopeDigest` from
   this single canonical input so any repository, team, capability or
   visible-host transition deterministically changes the digest.
6. **Content & bundle digests (`contextBundle`, `body`, `workspace`, `summary`):**
   - `contextBundle.digest`: `sha256:<hex>` over the deterministic sorted-path
     manifest of `(relativePath, fileMode, sha256(fileBytes))` for all regular
     files in the bundle at `commitSha` (rejecting symlinks and `..`).
   - `bodyDigest` / `titleDigest` / `summaryDigest`: `sha256:<hex>` over exact
     UTF-8 bytes of the normalized content string (`LF` line endings, no trailing
     transport framing).
   - `workspaceDigest`: `sha256:<hex>` over `RFC 8785` canonicalization of
     `{ repo, baseSha, headSha, dirtyTrackedFileHashes: sorted }`.
7. **Review page digests:**
   - `assignmentDigest`: `sha256:<hex>` over `RFC 8785` canonicalization of
     `{ workId, attempt, inventoryDigest, offset, count, total, orderId, targets }`,
     where `targets` lists the page's occurrences in inventory order: each
     thread as `{ threadId, threadRevision }` and each summary finding as
     `{ sourceKind, sourceId, sourceRevision, findingId }`. The Hub computes
     it from its own frozen inventory, never from the dispatcher's copy.
   - `resultDigest`: `sha256:<hex>` over `RFC 8785` canonicalization of the
     `review.proposed` payload the dispatcher verified for that page.

## Protocol idempotency classes

Every operation in [schemas/registry.json](schemas/registry.json) and
[catalog.md](catalog.md) belongs to exactly one of five closed
`idempotencyClass` categories governing retries and lost-reply recovery:

| `idempotencyClass` | Retry & lost-reply rule | Examples |
| --- | --- | --- |
| `read-idempotent` | No requested business mutation. Retry within budget with a fresh Layer 1 `RFC 9421` nonce where applicable | `epoch.fetch`, `join.status`, `viewer.token.list`, `hub.version`, `host.capacity`, `host.feed`, `host.resync`, `host.held-state`, `world.read`, `effect.status`, `viewer.snapshot` |
| `state-idempotent` | Convergent state update guarded by monotonic sequence, generation or tombstone; safe to retry with a fresh Layer 1 nonce | `host.hello`, `host.leave`, `host.ack`, `host.status`, `lease.renew`, `lease.release`, `worker.cancel`, `webhook.github`, `webhook.linear`, `viewer.token.revoke` |
| `keyed-replay` | Mutation keyed by `idempotencyKey` or the retained logical identity below (same key + same canonical payload digest replays stored outcome; same key + different digest fails `409 key-reused`) | `work.claim`, `work.decline`, `work.result`, `effect.reserve`, `effect.abandon`, `effect.reconcile`, `effect.escalate`, `policy.sync`, `work.retry`, `work.hold`, `work.release`, `work.stop` |
| `at-most-once-no-retry` | Single-use admission, secret-once issuance, or direct external write; **never** retried on lost reply — caller must inspect state (`effect.status`, `host.held-state`, `viewer.token.list`) and revoke, reconcile or escalate | `join.start`, `join.redeem`, `viewer.token.issue`, `viewer.token.refresh`, `effect.consume`, `merge.delegate`, `browser.personal.write`, `slot.pool.start` |
| `local-one-use-handoff` | Local subprocess invocation bound to a consumed launch admission receipt; never re-spawned without a fresh reservation/consume after settling the prior launch. Within one attempt only a paged review launches again, once per page ([review page admission](#review-page-admission)); any other workflow re-spawns in a new attempt | `pickup.execute`, `conflict.resolve`, `review.respond`, `ci.repair`, `followup.execute`, `owner.duty` |

### Storage identity and replay horizon

A keyed request normally supplies `idempotencyKey`. Event-only and retained
transports keep their existing shapes. Within the instance, caller and
operation, derive the logical key from owner and `offerId` for `duty.offered`
(`OP-HOST-10` through `OP-HOST-16`), destination and notice occurrence for
`OP-EXT-01`, workspace and interaction or trigger ID for `OP-EXT-02`, and
subscription and `deliveryId` for `OP-EXT-03`. Encode composite keys as the
digest of a canonical JSON array in that order. Bind each to the canonical
logical payload, excluding transport retry metadata. A claim or effect still
requires its own key. Local deduplication never licenses a blind external retry.

The log's `opId` identifies one decision, distinct from the registry's
operation code. Its `idempotencyKey` holds this logical key for keyed replay and
`null` otherwise. Keep the actual sequence, generation, spent identity or
other class-specific guard in `decidedTransition`. Preserve the authorized
outcome through all valid retries, delivery windows, pending settlement and
supported restores. Without a proven upper bound, age alone cannot retire a
key. See [storage retention](../hub-storage/README.md#replay-horizons).

The retry class describes the caller's action. A read may still consume
budget or persist observations. `OP-SRC-03` and `OP-SRC-04` perform network
reads outside the writer lock, then fence and invalidate source changes as
for intake. A retry of `OP-EXT-08` starts a fresh expiring challenge. It
grants no session and cannot reuse a redeemed flow.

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
   verify `authorityGeneration`, enabled `grantRevision`, durable
   `currentIncarnation` (comparing Layer 1 `X-Jig-Incarnation` against the
   partition's committed active incarnation to eliminate commit-time races),
   live `leaseId` (and `ownerLeaseId` + `ownerGeneration` for owner duties),
   source watermark / pending invalidation obligations, `evidenceRevision`,
   idempotency table, active stops/holds, matching durable proposal (for patch
   publication) and branch/item exclusivity. If refused, record nothing in the
   recovery log (or record only an explicit idempotent refusal if required) and
   release the lock immediately.
3. **Append the exact decided transition to the independent external recovery
   log with a monotonic `coordinatorFenceToken`:** write ahead outside the
   SQLite backup set carrying
   `{ instanceId, partition, coordinatorFenceToken, seq: appliedSeq + 1,
   expectedPrevSeq: appliedSeq, opId, idempotencyKey, payloadDigest,
   decidedTransition }`. The external recovery-log anchor checks
   `coordinatorFenceToken === anchorFenceToken` and `expectedPrevSeq ===
   anchorSeq` in one atomic compare-and-append (and persists any referenced
   immutable payload first). Wait for durable acknowledgement from the anchor.
4. **Commit the local SQLite partition transaction** applying the exact same
   `decidedTransition`, advancing `appliedSeq` to `appliedSeq + 1`, and writing
   the idempotency outcome atomically. Release the partition writer lock.
5. **Sign and return the reply** only after Step 4 commits, verifying the
   coordinator still holds the current `coordinatorFenceToken` inside the
   signing boundary.

**Crash, timeout and delayed-append recovery:**

- *Crash before Step 3 reaches the anchor:* Anchor has no entry at
  `appliedSeq + 1`; local database is unchanged.
- *Step 3 times out / unacknowledged, or Step 4 fails:* The writer immediately
  raises the in-process reconciliation fence (`503 recovery-paused` on all
  admissions for that partition) and never allocates `appliedSeq + 2`.
  **Before reading the anchor tail, recovery atomically advances
  `coordinatorFenceToken` on the external anchor** (and invalidates the prior
  coordinator's fence token on the signing boundary). That fence guarantees any
  delayed in-flight append carrying the older `coordinatorFenceToken` fails
  closed at the anchor and can **never** land after recovery reads an absent
  tail and reopens the partition. Recovery then reads the fenced anchor tail:
  if `appliedSeq + 1` is absent, that absence is final; if `appliedSeq + 1` is
  present, recovery applies that exact decided transition idempotently to local
  SQLite and advances `appliedSeq` before lifting the fence.

### Source batch replay

Each [intake batch](catalog-identity-and-sources.md#intake-batch-boundary)
for `OP-SRC-05`, `OP-SRC-06` or `OP-SRC-07` is one keyed mutation.
Recheck all grants under the deciding locks. Within the instance,
caller and operation, bind Layer 2 message `id` and Layer 3
`idempotencyKey` one-to-one to the canonical payload digest.
Serialize lookups across partitions for both identifiers. An exact
repeat returns the original `intake.accepted` before checking source
freshness. Reusing either identifier with a different partner or
digest fails with `409 key-reused`.

Process a fresh batch in array order. Count stale revisions in
`ignoredStaleCount` without changing those facts. Assign evidence
revisions to accepted observations only. Commit all accepted changes,
affected target watermarks and invalidation obligations, the paired
identifiers and complete reply in one source partition decision,
including an outcome when every observation was stale. Replaying a
confirmed append after a crash must restore that exact outcome.

Compare an observation with the stored one at the same source revision
by its canonical content, leaving out `observedAtMs`: a later re-read
of an unchanged revision is a repeat. Compare the coverage a connector
claims, never the coverage the hub stores after a dispute.
Recognise a repeat before checking history, because the retained
history can already hold corrections that the replayed revision
predates. A repeat changes nothing and counts in `ignoredStaleCount`;
the other observations in the batch are still recorded. Different
content at an equal revision rejects the whole batch with
`409 stale-revision`.

For [delivery history](catalog-identity-and-sources.md#delivery-history),
apply the outer source fence before folding inner events. Key them by
canonical source, target and event ID. Check that the event kind and
target binding are immutable. Compare canonical event content within
that identity. A smaller revision is historical, an equal identical
revision adds nothing and conflicting content at the same revision
rejects the batch with `invalid-request`. A higher correction replaces
its prior measurement contribution, never an unrelated commitment.
Commit event observations and coverage with the same decision. A
connector backfilling an old event must send it in a fresh source
revision with current source facts. Never use delivery order as the
event clock.

Never treat an omitted event as a deletion. A claim of complete
history that drops a retained event or regresses its correction
revision disputes coverage. So does a different merge event ID for
the same pull. Keep the conflicting observations under retention,
count at most one merge per canonical pull and withhold affected
measurements until an authoritative read reconciles the disagreement.
A repeated claim, and a connector that sends the dropped event again,
reconcile nothing.

### Approval replay

For [approval evidence](catalog-identity-and-sources.md#pull-request-approval-evidence)
assemble a paged snapshot before applying the outer source fence: a delayed
page for the same snapshot must not be discarded merely because a later page
advanced the source revision. Once assembled, apply the outer source fence and
compare event revisions. Scope
the event key to the producer, immutable repository and pull. A report
can contain an event ID once. Ignore older revisions and exact repeats.
Reject conflicting equal revisions or changed identity as
`invalid-request` before committing a batch. A higher correction can
repair a time but cannot reassign the subject, actors, action or commit.
Validate corrections against retained events as well as the received
slice. Conflicting chronology, a missing retained event in a supposedly
complete history or a regressed event revision disputes that history.
Preserve the disagreement and withhold affected conclusions until
authoritative reconciliation. Do not infer deletions or use delivery
order to break ties.

For a bounded approval-history snapshot, retain at most 1,024 untrusted slices
under the immutable source identity and `historySnapshot.snapshotDigest`. The
digest is SHA-256 over the canonical JSON encoding of that identity, base ref,
effective decision, requirements digest (or null), and the ordered complete
event sequence. A receiver cannot recompute it from one page, so it first
retains bounded slices without deriving any history conclusion. Once it has a
common page count, one slice per page and the final-page `complete` marker, it
assembles the pages in page order, verifies consistent base, decision and
requirements fields, recomputes the digest over the full sequence and only
then uses the snapshot. Reject a page outside the declared count, a duplicate
page with different canonical content, inconsistent page counts, repeated
event IDs, a digest mismatch, or a completion marker on any page other than
the final one as `invalid-request`. Withhold all assembled-history conclusions
until every page and the final marker are present. The marker confirms delivery
of that snapshot only; every paged slice remains `coverage: "partial"`.

The digest covers neither the head nor the base commit. Accept an unchanged
history reported again at a new commit, including when the commit moved
between two of its pages, and record each event once.

Keep the pages of each reporting credential apart. One credential's pages
never count against, displace or contradict another's, although its newer
report of the pull supersedes them as below. For each credential, retain at
most:

| Scope | Pages | Page content |
| --- | --- | --- |
| One pull request | 1,024 | 8 MiB |
| One source partition | 4,096 | 32 MiB |

Past a bound, keep the snapshots that received a page most recently and fit,
and drop the others whole. Dropping is chosen over refusing the batch because a
refused page would stop the connector's other reports. A dropped snapshot, or
one larger than the bound, never yields an assembled history until all its
pages arrive again within the bound. The observations that carried its pages
stand with their `partial` coverage.

Release the pages of a snapshot when:

- it completes and its events are recorded; or
- a newer connector observation of the pull that does not belong to the same
  snapshot supersedes it. A page that arrives after that observation is
  held within the same bounds, and is released when its snapshot turns out
  to be complete but superseded.

Release each page that the Hub received more than 24 hours before a later batch
that it records for the partition, whatever the age of its snapshot's other
pages. Before retaining a page, release the abandoned pages of its own history
first, so that a leftover page cannot refuse its history's reports for longer
than that. An incomplete snapshot delivered over a longer time needs a fresh
copy of its released pages.

One batch releases at most 16 MiB of pages, counted as the recovery log records
them and oldest first. Later batches release the rest. The log keeps every
released page in the entry of its batch, and an entry past the log's limit
would pause the Hub. A complete snapshot that its batch may not release whole
stays retained. It is recorded when one of its pages arrives again in a newer
report, or is abandoned like any other.

Of a snapshot only partly older than the superseding observation, release the
older pages and keep the newer ones, which a fresh copy of the others can
still complete.

Fence each trusted read against newer observations and grant changes.
A delayed response cannot replace a newer decision. Keep unconfirmed
claims separate and request a governed refresh. They cannot overwrite
verified facts, confer eligibility or extend expiry. On confirmed change
to a decision, requirement or review at unchanged commits, commit the
new evidence revision and durable invalidation before acknowledging.
Refresh dependent displays together, including Work and Merge. Retire
stale judgments and apply the existing admission rechecks. Historical
coverage alone never determines readiness. Recovery must preserve the
original expiry, invalidation obligations and purge boundaries.

### Cross-partition source-to-work shared ordering and invalidation obligation

When any operation from `OP-SRC-01` through `OP-SRC-08` commits a source update in a repository or tracker
partition, it atomically records a **resumable invalidation obligation**
(`{ sourcePartition, targetKey, sourceWatermark, appliedToWork: false }`) and
advances the target's shared `latestSourceWatermark` in the same intake
transaction before returning `202`/`200`. A tracked branch push is the
exception: its base-move decision records the base-move event and one
invalidation for each open pull on that ref, and leaves neither a watermark nor
an obligation on the pushed ref itself (see `OP-SRC-01`).

- **Mandatory shared ordering point through durable admission:** A work
  partition must **never** read `latestSourceWatermark` without a fence shared
  with source writers, because a concurrent source commit could land and
  acknowledge an invalidation between the read and the work-partition recovery
  log append. Every deciding admission (`work.claim`, `effect.reserve`, and
  `effect.consume`) must serialize with source commits for `targetKey` through
  one common ordering point held through the durable admission decision: either
  (a) hold a shared per-target fence across both the `latestSourceWatermark`
  verification (`workAppliedWatermark >= latestSourceWatermark` with zero
  unapplied obligations) and the durable admission recovery-log append, **or**
  (b) execute an atomic compare-and-append against the target's shared
  `latestSourceWatermark` at the deciding recovery-log commit (aborting the
  admission cleanly if a source writer advanced the watermark first). A
  concurrent source update therefore cannot overtake an admission.
- **Idempotent apply-by-watermark across crashes:** A background worker (and
  any duplicate webhook delivery) applies each obligation idempotently keyed by
  `(targetKey, sourceWatermark)`: if the work partition already committed
  `workAppliedWatermark >= sourceWatermark` before a crash prior to marking
  `appliedToWork: true`, replay treats the work update as a no-op and marks the
  obligation complete cleanly.

### Persistence-before-ack across clients

- **Dispatcher feed (`OP-HOST-01`, `OP-HOST-02`):** Durably fsync received
  events/offers to the local journal before sending `host.ack` or advancing
  cursor. Never acknowledge an unvalidated message.
- **Dispatcher pre-consume journaling (`OP-EFF-02`):** Before sending
  `effect.consume`, the dispatcher must durably journal
  `(reservationId, invocationId, effectKind, effectDigest, target, journalSeq,
  journalPrevDigest, state: "consume-pending")` under its single-writer local
  admission journal so a crash during consume preserves both the invocation
  identity and the exact external `target` needed for post-crash verification.
- **Viewer feed and CLI watch (`OP-VIEW-03`, `OP-VIEW-06`):** Apply all
  `updates` and `removals` (or all parts `1..N` of a split batch) atomically
  before saving `cursor`. The parts carry consecutive `streamSeq` values, and
  the final part's is the committed one (rule in `OP-VIEW-03`).
  `jig hub watch --cursor-file` flushes stdout before atomically renaming the
  cursor file.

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
  LaunchReserved --> Running : effect.consume (launch) + launch-started
  LaunchReserved --> Uncertain : effect.consume reply lost (possibly-started)
  Running --> LaunchSettled : effect.reconcile (launch-exited, zeroLiveProcesses)
  LaunchSettled --> LaunchReserved : next assigned review page only, fresh effect.reserve (launch)
  LaunchSettled --> Proposed : work.result (proposal, complete review if paged)
  LaunchSettled --> Closed : work.result (terminal, no publication effects)
  Proposed --> PublishReserved : effect.reserve (git.push / forge.write / tracker.write / pr.merge)
  PublishReserved --> PublishSettled : effect.consume -> confirmed-applied / definite-refusal
  PublishReserved --> Uncertain : effect.consume reply lost (possibly-sent)
  PublishSettled --> Closed : work.result (terminal) + lease.release
  Uncertain --> Closed : effect.reconcile (confirmed-applied / definite-refusal / confirmed-absent)
  Uncertain --> Escalated : effect.escalate / proof invalid
  Escalated --> Closed : operator-resolved
  Escalated --> Closed : effect.reconcile (confirmed-applied of a write / runtime-fence of a launch)
```

**Successive review launches (`OP-WORK-04`).** Only a paged review may
take the `LaunchSettled` → `LaunchReserved` loop. Keep the same live lease
and attempt. Every launch of a paged review names its page in
`target.reviewAssignment`, so the `effectDigest` and the one-use launch
receipt bind that page. Before advancing, the dispatcher verifies the
preceding worker's proposal against exactly its assigned page and persists
the result with its page binding. Each page requires a fresh reservation
key, reservation, invocation, journal entry and one-use launch receipt
under `OP-EFF-01` and `OP-EFF-02`. A replay can recover an existing
decision only. It cannot authorize another handoff.

<a id="review-page-admission"></a>**Review page admission.** The Hub
decides each page launch from its own records: the frozen inventory it
served through `OP-HOST-08` and the launch effects it recorded for the
attempt. It keeps both durably in the work partition until the attempt
closes. Retention is storage, not use: an inventory expires once its binding
stops being current (any field the `inventoryDigest` binds changes, or the
grant or scope behind it is revoked). From then on `OP-HOST-08` refuses it,
as `outside-scope` or `grant-stale` when the grant or scope was revoked and as
`not-found` otherwise, and no page of it is admitted. The Hub still keeps the
expired inventory to settle launches already consumed and for audit. An
attempt whose inventory expired admits no further page; close it, and a
later attempt reads a fresh inventory. A `reviewContinuation` or a locally held
page proposal never authorizes a launch. A review attempt is paged once its
first consumed launch carries a `reviewAssignment`. A page is identified by
`(attempt, inventoryDigest, offset, count)`; the dispatcher's `orderId` is
not part of that identity. Under the work-partition writer lock,
`effect.reserve` and again `effect.consume` refuse a `launch` unless every
condition holds:

1. A launch without `reviewAssignment` is admitted only when the attempt has
   no consumed launch. A `review.respond` launch without one also needs a
   current inventory the Hub served for the work, holding no summary finding
   and served as a single page. It is refused as `stale-revision` when the
   inventory the Hub served for the work has expired, and as
   `effect-forbidden` when the Hub served none.
   Every later launch in the attempt names a review page.
2. `inventoryDigest` names an inventory the Hub retains for this work,
   whose binding is still current. `total` equals its size, and `offset`
   with `count` is a page boundary the Hub served from it.
3. The Hub recomputes `assignmentDigest` over its own ordered occurrences in
   that page, and the result matches.
4. At offset zero, `predecessorReservationId` is `null` and the attempt has
   no consumed launch. Past zero, it names the attempt's most recently
   consumed launch. That launch assigned the page of the same inventory
   ending exactly at `offset`, and it settled through `launch-exited` with
   exit code zero and a recorded `reviewPageResult`.
5. No other consumed launch in the attempt holds the same page. A
   reservation that expired or was abandoned unconsumed does not count, and
   of two reservations for one page only the first consume is admitted.

A changed or expired inventory binding is refused as `stale-revision`, any
other failed condition as `effect-forbidden`. A `launch-exited` settlement
whose `reviewPageResult` does not match its launch's `assignmentDigest`, or
that carries one for a launch with no page, is refused whole as
`reconciliation-proof-invalid`, and so is a `reviewPageResult` on a
non-zero exit: the Hub records a page result only with exit code zero. A
refused settlement records nothing, and the launch stays `running`. The
host may send `launch-exited` again under a new key, with a matching result
or without one. A settlement without a result, a
non-zero exit, `definite-refusal` or `confirmed-absent` leaves the page
unfinished, so no later page can be admitted in the attempt.
`work.result (proposal)` for a paged review is refused as `effect-forbidden`
unless recorded page results cover offsets zero through `total` without a
gap.

A recorded page result is the dispatcher's attestation, in the same class as
the exit code it reports: the Hub guarantees the order, uniqueness and
binding of pages, not the content of each page's outcomes. It retains each
`resultDigest` as an audit commitment to the `review.proposed` payload the
dispatcher verified.

Hold page proposals locally until the full round is verified. Only then
can the dispatcher submit a combined proposal or publish, or report a
completed terminal outcome. A missing, ambiguous or stale binding prevents
advancement. Reconcile uncertain effects before closing the incomplete
attempt. A later attempt starts at offset zero and inherits no outcomes.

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
  (`confirmed-applied` with `launch-started` carrying `workerRunId` and
  `startedAtMs`), transitions to `running` (holding launch exclusivity).
- `running` (`launch`) → once the worker subprocess exits and the host confirms
  zero live processes in its isolation group, the dispatcher sends the typed,
  idempotent **`effect.reconcile` (`confirmed-applied` with `launch-exited`:
  `{ workerRunId, exitCode, zeroLiveProcesses: true, exitedAtMs }`)**, which
  transitions the launch effect from `running` to `settled` and releases the
  launch lock while keeping the attempt open for the guarded next review
  page above or for `work.result (proposal)` and subsequent publication effects (`git.push`, `forge.write`, `tracker.write`,
  `pr.merge`). Under the same work-partition lock, `work.result (terminal)` and
  `lease.release` verify that no unsettled launch (`possibly-started`/`running`)
  or publication (`possibly-sent`/`escalated`) remains before releasing attempt
  exclusivity.
- `possibly-sent` (writes/merges) → **every successful publication flow must
  call `effect.reconcile` (`confirmed-applied`)** with typed `appliedProof` to
  settle the effect and release branch/item exclusivity. If the reply to
  `confirmed-applied` is lost, retrying `effect.reconcile` with the same
  `idempotencyKey` is safe and idempotent.
- **Four mutually exclusive settlement paths:**
  1. **`confirmed-applied` (`POST /v1/effect/reconcile`):** Requires a typed,
     non-empty `appliedProof` matching `effectKind`:
     - `git.push`: `git-push-applied` where `observedCommitSha === expectedNewHeadSha`
       from the reserved `gitPushTarget` (never an arbitrary SHA).
     - `forge.write`: `forge-write-applied` carrying the created/updated
       `forgeRecordId`. The proof of a `pr-open` also names the `pullRequest`
       it found (`repo`, `baseBranch`, `headBranch`, `headCommitSha`). The Hub
       compares the names with the reservation, and the commit with the last
       settled `git.push` of the same work to that branch. It reserves no
       `pr-open` for a branch without such a push.
     - `tracker.write`: `tracker-write-applied` carrying the observed
       `trackerRevision`.
     - `pr.merge`: `pr-merge-applied` carrying both `mergeCommitSha` and
       `mergedHeadSha === expectedHeadSha`.
     - `launch`: `launch-started` moves `possibly-started` → `running` (keeping
       launch exclusivity held); `launch-exited` (`workerRunId`, `exitCode`,
       `zeroLiveProcesses: true`, `exitedAtMs`) moves `running` → `settled`
       (releasing launch exclusivity while leaving the attempt open for
       publication). A restarted dispatcher that finds the worker gone without
       having seen it exit reports `exitCode: 255`. One of two things shows
       that the worker is gone. The same machine has another boot ID. Or the
       worker was isolated, so that it could not leave the dispatcher's systemd
       service, and a later run of that service finds no process but its own in
       the service's control group (version 2) and the groups below it. Any
       other worker can leave the control group that it was started in.
  2. **`definite-refusal` (`POST /v1/effect/reconcile`):** For authoritative
     synchronous rejection after local handoff on the **same `invocationId`**
     with transport retries disabled (e.g., `git push --force-with-lease`
     non-fast-forward reject, GitHub HTTP `403`/`405`/`409` branch protection or
     merge conflict, or local OS spawn error before process start). Carries a
     typed `refusalProof` (`{ kind, httpStatus?, observedHeadSha?, refusedAtMs,
     reason }`) and releases exclusivity cleanly without requiring a reboot or
     human escalation. Ambiguous timeouts or dropped connections never qualify
     as `definite-refusal`.
  3. **`confirmed-absent` (`POST /v1/effect/reconcile`):** Permitted **only**
     when sender impossibility and absence are proved without relying on an
     unverified self-assertion or point-in-time read alone:
     - **(a) Durable pre-handoff local-burn attestation (`local-burn-attestation`):**
       All local admission transitions (`consume-pending`, `handoff-started`,
       `burned-unused`) append to a single hash-chained per-host journal
       initialized at `seq = 0` with genesis digest
       `sha256(RFC 8785({ hostId, incarnation, instanceId, kind: "journal-genesis" }))`
       in the Hub's retained per-incarnation anchor map `(seq -> tipDigest)`.
       Every entry `seq >= 1` carries `{ seq, prevDigest, entryKind,
       reservationId, invocationId, recordedAtMs, entryDigest }` where
       `entryDigest = sha256(RFC 8785({ entryKind, invocationId, prevDigest,
       recordedAtMs, reservationId, seq }))`, and `checkpointSeq` /
       `checkpointTipDigest` identify the newest entry (chain tip) of the
       host's local handoff journal that the proof ends at (any entry kind:
       `consume-pending`, `handoff-started`, or `burned-unused`).
       At `OP-EFF-02` (`effect.consume`), the host sends `journalTipSeq` and
       `journalTipDigest` (plus optional contiguous `anchorExtension[]`, max
       256 entries, whenever `journalTipSeq > lastAnchoredJournalSeq`). Parallel
       out-of-order consumes with `journalTipSeq <= lastAnchoredJournalSeq` are
       **not** rejected—they record `reservation.consumeAnchorSeq =
       lastAnchoredJournalSeq`; when `journalTipSeq > lastAnchoredJournalSeq`,
       the Hub advances `(lastAnchoredJournalSeq, lastAnchoredTipDigest)` and
       adds `(journalTipSeq -> journalTipDigest)` to the incarnation's retained
       anchor map **only** after cryptographically verifying that
       `anchorExtension[]` starts from a Hub-retained anchor (either
       `lastAnchoredJournalSeq` or an earlier retained anchor), recomputes every
       `entryDigest` cleanly, and passes contiguously through
       `(lastAnchoredJournalSeq, lastAnchoredTipDigest)` to
       `(journalTipSeq, journalTipDigest)` (matching burn rule 4 so overlapping
       concurrent consumes never fail needlessly). Before signing a `local-burn-attestation`, the host
       checks its independent monotonic rollback guard (outside the workspace)
       and **refuses to attest** if the counter exceeds what the journal holds
       (restored or cloned host images must be revoked per `hub-interfaces.md`).
       On `OP-EFF-04`, the host supplies `baseAnchorSeq` (any Hub-retained
       anchor with `baseAnchorSeq < journalSeq`, such as
       `reservation.consumeAnchorSeq` or genesis `0`), `baseAnchorDigest`, and
       contiguous `chainProof[]` (max 256 entries) from `baseAnchorSeq + 1`
       through `checkpointSeq >= max(journalSeq, lastAnchoredJournalSeq)`. The
       Hub verifies: (1) `(baseAnchorSeq -> baseAnchorDigest)` exists in the
       incarnation's retained anchor map; (2) every link chains `prevDigest`
       and matches recomputed `entryDigest`; (3) the entry at `journalSeq`
       matches `entryKind: "burned-unused"`, `reservationId`, and
       `invocationId`; (4) the Hub's live `(lastAnchoredJournalSeq,
       lastAnchoredTipDigest)` lies on the verified chain (either
       `baseAnchorSeq === lastAnchoredJournalSeq` or the link at
       `lastAnchoredJournalSeq` has `entryDigest === lastAnchoredTipDigest`),
       allowing an overtaken burn (e.g., lane A burned at `seq 10` after lane B
       advanced the anchor to `seq 12`) to prove unbroken membership on the live
       chain; and (5) if `checkpointSeq > lastAnchoredJournalSeq`, advances the
       Hub's anchor and stores it in the retained anchor map. If lane A signed
       before lane B advanced the live anchor, the Hub returns `409
       reconciliation-proof-invalid` with `{ lastAnchoredJournalSeq,
       lastAnchoredTipDigest }` and the host may **re-sign A once** against the
       live anchor with a fresh `idempotencyKey`. If more than 256 unanchored
       entries accumulate, the host escalates via `OP-EFF-09` rather than
       truncating the chain.
     - **(b) For `launch` after crash/restart (`runtime-fence`):** Invocation-bound
       runtime handle (`workerRunId`, `runtimeHandleId`), explicit OS isolation
       fence (`fenceKind`: `cgroup-exited | job-object-closed |
       process-group-terminated`) barring future starts under that handle,
       `observedProcesses: 0`, and `terminalExitObservedAtMs`. The Hub takes it
       only from its `currentIncarnation`, which must be a later one than the
       `previousIncarnation` that launched.
     - **(c) For external writes (`destination-fenced-guarantee`):** Strictly
       Hub-verified destination exclusion (`hubVerifiedAtMs`,
       `hubVerificationDigest` issued via `OP-EFF-03` `effect.status`, with
       `fenceKind` in `destination-token-revoked | pr-closed-before-push |
       branch-deleted-and-protected`) paired with authoritative invocation
       outcome evidence proving both that the target invocation did not already
       commit and that no already-accepted in-flight request for this
       `invocationId` can still commit at the destination. Token revocation
       combined with a point-in-time ref or reflog read alone—or deleting a ref
       before proving whether the original push already landed—never qualifies.
       A plain point-in-time forge read (such as observing the remote head moved
       past expected) or a self-asserted new `incarnation` after a post-handoff
       crash is **never** sufficient to clear an uncertain push or merge—those
       must call `effect.escalate` (`OP-EFF-09`) and keep exclusivity held.
  4. **`operator-resolved` (Server Admin CLI — `admin.effect.resolve` — or the Hub for a write, never accepted on `/v1/*`):**
     The Hub records `applied` by itself when GitHub shows this very write, and
     otherwise takes the answer of a dashboard operator, bound to what GitHub
     shows (`OP-EFF-04`, path 4). For everything else an
     authenticated hub administrator runs `jig hub resolve-effect <reservationId>`
     under a strict mutually exclusive `decision` contract:
     - **`decision: "applied"`:** Supplies authoritative application evidence
       (`appliedEvidence`: `{ proofKind, targetRef, observedAtMs }` recording
       the observed commit SHA, created PR/comment/issue ID, tracker revision,
       merge SHA or runtime exit) alongside `externalCheckSummary`,
       `operatorId`, `reason` and `resolvedAtMs`—never requires absence proofs.
       The administrator names the commit or the pull request. The Hub reads it
       at the destination, shows it, and refuses it with
       `reconciliation-proof-invalid` unless it fits the reservation as a
       host's proof must.
     - **`decision: "absent"`:** Establishes **both** verified sender exclusion
       (`senderExclusionProof`: host/process dead or credential revoked so no
       queued write can still depart) **and** authoritative absence plus
       destination exclusion (`destinationExclusionProof`: concrete source or
       runtime proof such as branch-update freeze/protection ruleset plus forge
       ref state and expired destination request window or push audit log, or
       verified non-existence of the created artifact plus fenced writer—never
       deleting a ref before verifying outcome and never relying on token
       revocation plus a point-in-time read alone) alongside
       `externalCheckSummary`, `operatorId`, `reason` and `resolvedAtMs`. When
       either proof is inconclusive, the operator keeps exclusivity held.
       The same attempt may then reserve the absent write again, under a new
       reservation with the same `effectDigest`. Until that write is made, the
       Hub refuses any other write of its kind and action.

     Neither decision applies to a launch. The Hub cannot see the host's
     processes, so only the host's proof ends one.

An `escalated` effect keeps two ways out besides the operator's decision,
because each proves the outcome beyond doubt: `confirmed-applied` for the exact
external write, and `runtime-fence` for a launch. The host therefore keeps
looking at the destination after it has escalated. The Hub refuses every other
proof of an escalated effect with `409 reconciliation-proof-invalid`. Finding
nothing at the destination still proves nothing, so the host never repeats an
escalated write by itself.

## Host incarnation restart and fencing

A clean host restart or crash recovery with an intact persistent Ed25519
[host signing key](../../GLOSSARY.md#host-signing-key) does **not** require
manual administrator re-approval:

1. The restarted dispatcher generates a globally fresh, never-reused
   `incarnation` (for example, `boot7`) and calls `OP-ID-06` (`POST /v1/hello`)
   signed with its intact Ed25519 signing key under Layer 1
   `X-Jig-Incarnation: "boot7"`, carrying `previousIncarnation: "boot6"` in
   `payload`. Retired incarnation identifiers are recorded in the directory
   tombstone set and may never be reused (`409 incarnation-fenced`).
2. **Two-phase directory-to-work fencing with commit-time checks:**
   - First, the directory partition appends the incarnation advance (`boot6 ->
     boot7`) to the authorization ledger, marks `boot6` fenced, and records a
     durable propagation obligation across every affected work partition.
   - Next, each affected work partition records `currentIncarnation = "boot7"`
     and fences `boot6` under its own serialized writer lock. Every deciding
     work-partition operation (`work.claim`, `lease.renew`, `effect.reserve`,
     `effect.consume`, `policy.sync`) compares Layer 1 `X-Jig-Incarnation`
     against the partition's committed `currentIncarnation` inside the writer
     lock, eliminating commit-time races from delayed old-incarnation requests
     that already passed listener auth.
   - If the hub crashes mid-propagation, startup/recovery resumes the durable
     propagation obligation before lifting the partition fence; any already-admitted
     effect under `boot6` keeps its original `(hostId, incarnation: "boot6")`
     binding and exclusivity lock until settled via `OP-EFF-04` or `OP-EFF-09`.
   - **Lost-reply retry of `host.hello`:** If `boot6 -> boot7` committed and
     the reply was lost, retrying `host.hello` signed under `boot7` with
     `previousIncarnation: "boot6"` is `state-idempotent` and returns `200
     host.hello` with `incarnation: "boot7"` and `fencedIncarnation: "boot6"`.
3. Immediately after `host.hello` succeeds, the dispatcher calls paged
   `OP-HOST-20` (`POST /v1/held-state`) to discover every work lease, owner
   lease, unconsumed reservation (with its `target`) and unresolved effect (with
   its `target`) belonging to `boot6` or `boot7`. The active incarnation
   (`boot7`) of the same enrolled host is authorized to call `effect.abandon`
   for unconsumed `boot6` reservations, `effect.reconcile` for `boot6` effects
   that satisfy the strict proof rules above (`runtime-fence` for `launch`,
   `confirmed-applied` if source confirms the exact expected write landed), and
   `effect.escalate` for any post-handoff uncertain external write.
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
| Startup / post-restore quarantine | Minimum 6 minutes (`quarantineEndsAtMs`); a long hold after it has no deadline while a restored effect waits for disposition | Accepts `epoch.fetch`, `host.hello`, `host.hello.v2`, `host.ack`, `host.status`, `host.held-state`, `host.feed` (read-only status/stops, zero new offers), `host.resync`, `lease.renew` (returns per-lease `quarantine-active` without extending leases), `work.result`, `lease.release`, `effect.status`, `effect.abandon`, `effect.reconcile`, `effect.escalate`, source intake (`tracker.observed`, `forge.observed`, `ci.observed`, `intake.inventory.start`, `intake.inventory.submit`), `credential.refresh` and `host.leave`; refuses `work.claim`, `owner.lease.acquire`, `effect.reserve`, `effect.consume` and every other host operation with signed `503 quarantine-active`. |

The same operations stay open through a long recovery hold that has no
deadline because a restored effect waits for its host or for a person:

- **Source intake** records or reconciles source observations only. It admits
  no work, grant, lease or effect, and keeps the Hub's source facts current
  through the hold.
- **`credential.refresh`** stages a replacement credential under the same
  enrollment, grant revision and scope. First use of the replacement
  advances the grant revision for the same scope. The old credential keeps
  its expiry, and neither step admits work or an effect.
- **`host.leave`** revokes the host's enrollment and releases its leases.
  It admits no work or effect, so a host that will not return can still
  leave during a hold.

**Stop/hold propagation and quarantine/outage handling for running workers:**

- When `work.stop` commits, the hub immediately pushes
  `work.stopped` on `host.feed` (`OP-HOST-01`) and returns `status: "work-stopped"`
  with `stopReason: "stop"` on the host's next `lease.renew` (`OP-HOST-05`).
  Upon receiving either signal (or `lease-lost` / `lease-expired`), the dispatcher sends `worker.cancel`
  (`OP-WORK-10`) over `stdin` with a bounded cleanup deadline (default 15s),
  force-kills uncooperative workers on cleanup expiry, retains local capacity
  until verified process exit, and reports `work.result (aborted)`.
- When `work.hold` commits, the next `lease.renew` extends the lease and answers
  `status: "work-stopped"` with `stopReason: "hold"` and the new
  `leaseExpiresAtMs`. The running worker finishes. The hub refuses every
  `effect.reserve` and `effect.consume` of the attempt until `work.release`, so
  the publisher waits, also between a push and its pull request, and goes on
  after the release.
- An attempt whose `work.result (proposed)` is recorded has no worker any more.
  Its publication waits for approval or a release as long as it takes, and
  `lease.renew` from the same incarnation extends its lease also after it ran
  out during a hub outage. The attempt still holds its exclusive targets.
- A restarted dispatcher can finish the saved publication of an issue with an
  unexpired lease and a recorded proposal. A dispatcher that stops in order
  keeps such a lease instead of releasing it. While the attempt has made no
  push, the successor waits for the approval and may reserve that one push. After
  the push it confirms the approved commit at the destination and uses the
  publication mark to find a draft the forge already accepted. To reserve a
  new draft, it needs the same attempt's proven push.
- The same holds for a repair round or a follow-up whose agent had ended: the
  dispatcher keeps the agent's result on disk before it writes anything. The
  successor first reports that result (`work.result (proposed)`, under the same
  key) and renews the lease only once the Hub holds it. It may then reserve the
  round's one push, its replies and resolutions, or the follow-up's tracker
  writes, each of which the effect journal and the destination show as made or
  not. A round whose branch moved meanwhile pushes nothing and ends `failed`
  with the reason.
- No write of a successor is admitted while an effect of the attempt is
  unresolved. The reservation binds the lease to the new incarnation for
  publication only, never for a worker. The Hub checks the grant, evidence and
  active controls at admission as usual.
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

1. **Durable exclusive coordinator fence (`coordinatorFenceToken`):** Acquire an
   exclusive monotonic `coordinatorFenceToken` on the external recovery-log
   anchor and bind the hub signing key module to that exact token so loss of
   coordinator ownership immediately closes both external log appends and signed
   replies.
2. **Complete contiguous recovery-log and authorization-ledger replay:** Replay
   every entry from `restoredApplied + 1` through the fenced anchor's highest
   sequence in order across every partition (restoring revocations, narrowings,
   stops, pending requests, retry-budget debits, `evidenceRevision` watermarks
   and unresolved effects). Any gap, missing immutable payload, behind anchor or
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
5. **Minimum 6-minute quarantine and explicit disposition of every outstanding
   effect:** Hold `quarantineEndsAtMs >= startAtMs + 360000` while reconnecting
   hosts run `host.hello`, `host.held-state`, `effect.status`, `effect.abandon`,
   `effect.reconcile`, `effect.escalate`, source intake, `credential.refresh`
   and `host.leave`. Before lifting quarantine, every
   replayed outstanding effect and affected target must have an explicit durable
   disposition: either **settled** (`confirmed-applied`, `definite-refusal`,
   `confirmed-absent`, `operator-resolved`, or `abandoned`) or **explicitly
   locked/escalated** (`escalated`, holding branch/item exclusivity past
   quarantine opening). A consumed effect that a host revocation
   escalated (`OP-ID-09`) reopens nothing until an administrator resolves
   it. A reservation that was never consumed holds only its target. No unexamined outstanding effect may ever silently open
   for fresh admission.
6. **Verified and advanced source authority bindings:** Advance
   `authorityGeneration` in the protected forge/tracker mode registry per
   [hosted-hub.md § Recovery](../hosted-hub.md#changing-mode-and-recovering-authority) (`OP-EFF-06`)
   and verify every bound repository and tracker generation (`OP-ID-11`) before
   reopening admissions so pre-restore credentials or stale instances cannot
   publish under the superseded generation. A binding in the hub's own store has
   nothing outside to verify: its owner stays paused after the restore until the
   operator confirms that no other hub works for it.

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

## Keyset paging watermarks and recent-done retention

- **HMAC-bound keyset cursors (`PagedCollection<T>`):** Every paginated read
  (`work.list`, `host.capacity`, paged `viewer.snapshot`, `host.resync`,
  `host.held-state`, `viewer.token.list`, future `analytics.export`) pins a
  `watermarkRevision` in its `page` block and authenticates `page.nextCursor`
  via HMAC over `(instanceId, audience, operation, principal, grantRevision,
  scopeDigest, queryDigest, watermarkRevision, seekTuple)`. Replaying a cursor
  against a different operation, tampering with its seek tuple, or changing
  `filter` or `sort` between pages fails closed with `400 cursor-invalid`;
  changing the effective grant between requests—or between page construction
  and reply emission under `OP-EFF-07`—fails closed with `403 grant-changed`
  (or `403 grant-stale`). `offset` pagination is never accepted. Every `sort`
  list terminates in a deterministic tie-breaker on the stable entity identifier
  (`workId` on `work.list`) so keyset pages never skip or duplicate rows.
- **Recent-done retention window:** Completed and cancelled tracker items
  (`workflowState` in `"done" | "cancelled"` with non-null `closedAtMs`) remain
  retained in the hub's active queryable view for a bounded recent-done
  retention window (default **14 days** from `closedAtMs`), allowing Epic
  Progress (`filter.includeRecentlyDone: true` and `filter.closedAfterMs`) to
  display full epic completion alongside in-progress and queued children while
  keeping active query indexes bounded. Older closed items age out of the hot
  work view while preserving raw historical analytics evidence.

## Existing automation at cutover

[First installation](../hub-storage/cutover.md) starts with empty stores.
There is no plugin database prerequisite or data migration. When taking
over a scope where automation has run, verify the following obligations
before advancing authority. The listed files are possible evidence on
the earlier installation. They are never inputs to hub provisioning.
Absence of a file alone cannot prove that a writer or effect is gone.

| Evidence where applicable | Required outcome before enabling the affected scope |
| --- | --- |
| `state.sqlite`, launch records, process inventory | Verify all launches stopped. Settle outstanding attempts and retry budgets. Block any uncertain retry. Rebuild links from current sources. |
| `hub-report.sqlite` | Settle pending outcomes at their original destination. Record gaps in historical usage without manufacturing zeroes. |
| `disables.json`, offline `OwnerReleaseProof` | Reverse outstanding offline releases while prior peers can acknowledge revocation. Disable the route. |
| Merge journal, `merge.pause`, `jig send hold`, `jig:hold` labels | Reconcile every uncertain merge at the destination. Honor existing stops and holds until authorized release. Require equivalent controls before allowing other work on that scope. |
| Rearm requests, steward submissions, waivers, parked questions and answers | Settle with the original receiver by occurrence or obtain explicit disposition from the responsible person. Keep unresolved work blocked. Never automatically resubmit. |
| Notice receipts (`noticeKey`, `occurrenceId`) | Suppress previously sent notices. Resolve uncertain delivery before sending again. |
| External forge and tracker claims and drive ledger | Retain human-readable markers and checkpoints. Close claims only on proof. Revoke previous automation credentials and verify exclusion at the source. |
| Timers and cached launchers | Stop old jobs and prevent restart. Verify the signed package set (`OP-WORK-01`) and enroll hosts afresh (`OP-ID-02` through `OP-ID-05`). |

For a binding already managed by another hosted instance,
[`OP-EFF-06`](catalog-effects-and-extensions.md) also requires a drained
authority transfer. No local reset can bypass that requirement.
