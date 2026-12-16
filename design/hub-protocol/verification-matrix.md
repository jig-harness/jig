# Protocol verification matrix

This matrix maps every operation in the [operation catalog](catalog.md) to its
verification obligations by risk class per
[design/hub-verification.md](../hub-verification.md#what-a-change-must-show),
distinguishing what is verified at **design time** (this Stage 2 commit) from
what must be verified at **implementation time** before cutover or post-cutover
activation.

## Risk classes

| Class | Behaviour covered (`hub-verification.md`) | Required evidence before implementation merge |
| --- | --- | --- |
| **A** | Local computation, display or argument parsing | Type checks, focused unit examples, and rendered or installed UI/CLI interaction tests |
| **B** | Message, persisted record or package boundary | Schema regeneration checks (`ADR-0020`), valid + hostile input suites (including `work_id` / unknown keys / tri-state), real readers & writers from tested package set, out-of-checkout install test |
| **C** | Event order across requests, restarts or hosts changes visible data, work or progress | All **B** checks + **Quint** model checked with Apalache over bounded steps + deliberate fault caught + deterministic implementation replay |
| **D** | Multi-step rule grants or revokes authority, excludes a rival writer, settles a decision or admits an irreversible action | All **C** checks + **Lean 4** safety proof over arbitrary reachable histories (zero unapproved axioms, compiled type check) + generated vectors replayed against real TypeScript + storage adapters |

## Design-time vs implementation-time verification split

| Verification layer | Stage 2 (Design time — verified now) | Stage 3+ (Implementation time — required before merge) |
| --- | --- | --- |
| Wire & local contracts | Draft 2020-12 JSON Schemas (`schemas/*.schema.json`) compiled in strict mode via `Ajv2020`; `lowerCamelCase` and `additionalProperties: false` linted; all accepted and rejected fixtures verified by [`tools/design/verify-hub-protocol.ts`](../../tools/design/verify-hub-protocol.ts) | Portable TypeBox definitions in `packages/protocol` generating TypeScript types, validators, JSON Schemas and `ADR-0020` chapters; Eden Treaty audience isolation compile-fail tests; bundle inspection |
| Catalog & traceability | Automated check that every `OP-*` ID in `catalog.md` appears in `verification-matrix.md` and vice versa | Checked `formal/` index mapping every Class C/D operation, source path, model action, theorem name and replay test; CI fails on unclassified or unmapped transition |
| Protocol safety & races | Annotated traces (`traces.md`) and explicit invariants (`ordering-and-recovery.md`) reviewed adversarially by independent producer and consumer reviewers | Quint + Apalache models and Lean 4 proofs (`formal/JigFormal/`) with deliberate-fault mutation tests and multi-process TypeScript + SQLite (and later PostgreSQL) replay |
| Storage, restore & load | Recovery-log write-ahead ordering, quarantine and restore rules specified | Storage contract suite on SQLite (and PostgreSQL feasibility prototype in Stage 3a); backup-restore drill across revocation, pending retry and unresolved `possibly-sent`; Team-profile load test (50 hosts, 30 repos, 500 targets, 10k deliveries/day) |

## Complete per-operation verification matrix

### Boundary 1: Identity and management

| Operation ID | Kind / Verb | Risk class | Conformance & hostile inputs (B) | Quint model & deliberate fault (C) | Lean 4 theorem & replay (D) |
| --- | --- | --- | --- | --- | --- |
| `OP-ID-01` | `epoch.fetch` | **C** | Challenge bounds, wrong `instanceId`, unsigned/tampered hub signature | `HubRestoreEpoch.qnt`: fault accepts pre-restore signed proof with unseen nonce | — (boundary safety coupled with `OP-ID-06`/`OP-EFF-02` in Lean) |
| `OP-ID-02` | `join.start` | **B** | Malformed keys, rate limit, oversized scope, `snake_case` rejection | — | — |
| `OP-ID-03` | `join.approve` | **D** | Dual-fingerprint mismatch, 5-failure lockout, expired code | `HostEnrollment.qnt`: fault approves with single fingerprint or past expiry | `Enrollment.dualFingerprintAndCapSafety` + replay |
| `OP-ID-04` | `join.status` | **B** | Wrong `pollToken`, expired join, hub signature verification | — | — |
| `OP-ID-05` | `join.redeem` | **D** | Key substitution at redemption, stale `recoveryEpoch`, `host-conflict`, double redeem | `HostEnrollment.qnt`: fault redeems after restore or swaps key | `Enrollment.singleRedemptionAndOwnerIsolation` + replay |
| `OP-ID-06` | `host.hello` | **C** | Incompatible manifest digest/version, stale `recoveryEpoch`, revoked key, `nonce-reused` | `HubRestoreEpoch.qnt`: fault admits stale epoch or mismatched version | — |
| `OP-ID-07` | `credential.refresh` | **D** | Refresh outside 14-day window, stale `recoveryEpoch`, two concurrent staged replacements, pre-restore withheld refresh | `CredentialLifecycle.qnt`: fault extends old expiry or keeps predecessor valid after new use | `Credential.singleStagedRotationAndPredecessorFence` + replay |
| `OP-ID-08` | `host.leave` | **D** | Forged leave signature, retry after revocation hitting tombstone, newer enrollment isolation | `CredentialLifecycle.qnt`: fault revokes newer enrollment on retried old leave | `Credential.tombstoneScopedLeaveIdempotence` + replay |
| `OP-ID-09` | `admin.revoke` | **D** | Restore of pre-revocation backup, missing recovery ledger anchor | `GrantPropagation.qnt`: fault confirms revocation before partition disable or lifts fence on restore | `GrantRevocation.monotoneLedgerAndPartitionClosure` + replay |
| `OP-ID-10` | `policy.sync` | **C** | Non-owner host rejected, invalid/oversized YAML, stale commit | `EvaluatorGuard.qnt`: fault schedules with missing/stale policy | — |
| `OP-ID-11` | `mode.verify` | **D** | Missing registry file, denied lookup, reverted checkout policy, renamed repo | `ModeAuthority.qnt`: fault falls back to local write on missing/uncertain registry | `AuthorityBinding.monotoneEnrollmentAndRemoval` + replay |
| `OP-ID-12` | `health.check` | **B** | Fleet scrubbing by `fleetScope`, wrong audience, `grant-stale` | — | — |

### Boundary 2: Source systems and hub

| Operation ID | Kind / Verb | Risk class | Conformance & hostile inputs (B) | Quint model & deliberate fault (C) | Lean 4 theorem & replay (D) |
| --- | --- | --- | --- | --- | --- |
| `OP-SRC-01` | `webhook.github` | **C** | Invalid `HMAC`, >25 MiB body, duplicate delivery ID, out-of-order base push | `SourceInventory.qnt`: fault restores old mergeability from late base-`B` event | — |
| `OP-SRC-02` | `webhook.linear` | **C** | Invalid `Linear-Signature`, duplicate delivery, out-of-scope team | `SourceInventory.qnt`: fault applies older issue revision over newer | — |
| `OP-SRC-03` | `source.github.read` | **C** | Conditional `ETag` handling, circuit breaker open/half-open probe race, 10-min thread bound | `CircuitBreaker.qnt` + `SourceInventory.qnt`: fault lets expired probe close breaker | — |
| `OP-SRC-04` | `source.linear.read` | **C** | Paging halve on `too-costly`, circuit breaker probe race | `CircuitBreaker.qnt`: fault counts local abort as breaker failure | — |
| `OP-SRC-05` | `tracker.observed` | **C** | Missing vs `null` `assignee`, non-integration role refused, future `observedAtMs`, stale `evidenceRevision` | `SourceInventory.qnt`: fault overwrites known assignee on omitted field | — |
| `OP-SRC-06` | `forge.observed` | **C** | Invalid SHA, non-integration role refused, stale `evidenceRevision`, base-move invalidation | `SourceInventory.qnt`: fault keeps stale Merge command after base move | — |
| `OP-SRC-07` | `ci.observed` | **B** | Oversized body, outside-scope repo, verifies report cannot certify merge readiness alone | — | — |
| `OP-SRC-08` | `intake.inventory` | **C** | Partial scan (`complete: false`) must delete nothing; row-revision guard against shifting pages | `SourceInventory.qnt`: fault deletes row updated during scan | — |

### Boundary 3: Dashboard, CLI and MCP

| Operation ID | Kind / Verb | Risk class | Conformance & hostile inputs (B) | Quint model & deliberate fault (C) | Lean 4 theorem & replay (D) |
| --- | --- | --- | --- | --- | --- |
| `OP-VIEW-01` | `viewer.hello` | **B** | Version mismatch `426`, wrong listener header spoof on `auth` | — | — |
| `OP-VIEW-02` | `viewer.snapshot` | **C** | Field-level `public`/`fleet`/`machine` scrubbing, zero upstream reads, offline expiry bounds | `ViewerFeed.qnt`: fault leaks peer host detail or serves stale grant | — |
| `OP-VIEW-03` | `viewer.changes` | **D** | Tampered/wrong-instance cursor, grant narrowing `scopeInvalidation` + `reset`, late lower-`grantRevision` reply | `ViewerFeed.qnt`: fault marks scope-invalidated occurrence settled or renders late stale grant | `ParkSettlement/GrantRevocation.lean` (extended for hosted viewer batches) + replay |
| `OP-VIEW-04` | `work.list` | **B** | Pagination bounds, `snake_case` query rejected, scope isolation | — | — |
| `OP-VIEW-05` | `work.show` | **B** | Hidden out-of-scope returns `404`, scrubbed execution meta | — | — |
| `OP-VIEW-06` | `feed.watch` | **B** | JSONL per-batch framing, atomic `--cursor-file` after flush, CLI exit codes `0/2/3/4/5/6`, revocation stops stream | — | — |
| `OP-VIEW-07` | `feed.receipt.get` | **B** | Non-fleet viewer receives `404 not-found` (no existence leak), `machine` path scrubbing | — | — |
| `OP-VIEW-08` | `feed.thread.get` | **B** | Clears `author` account metadata for non-fleet viewers; excludes local `operator-conversation` | — | — |
| `OP-VIEW-09` | `work.retry` | **D** | Cross-client idempotent replay returns `r9` after revision advance; changed payload `409 key-reused`; revoked caller blocked on lookup; backup restore keeps budget debited once | `OperatorRequests.qnt`: fault double-debits budget or loses pending retry across restore | `Requests.idempotenceAndBudgetConservation` + replay |
| `OP-VIEW-10` | `work.hold` | **D** | Idempotency, CSRF on `auth`, blocks new claims and `effect.consume` | `OperatorRequests.qnt`: fault admits `effect.consume` after committed hold | `EffectAdmission.stopAndHoldFence` + replay |
| `OP-VIEW-11` | `work.release` | **D** | Service token refused when lifting human stop (`403 outside-scope`); CSRF check | `OperatorRequests.qnt`: fault allows service token to lift human stop | `EffectAdmission.humanStopReleaseRequiresHuman` + replay |
| `OP-VIEW-12` | `work.stop` | **D** | Persists across `workId`/attempt/host changes; survives backup restore via recovery log | `OperatorRequests.qnt`: fault loses stop on restore or clears on replacement task | `EffectAdmission.durableStopInvariance` + replay |
| `OP-VIEW-13` | `request.show` | **B** | Revoked caller refused lookup; unknown ID `404` | — | — |
| `OP-VIEW-14` | `browser.personal.write` | **D** | Stale readiness disables Merge locally; duplicate answer deduplicated in Inbox | `ParkSettlement` / browser unlock replay | `ParkSettlement/ExpiryFence.lean` & `AuthorityEpoch.lean` + replay |

### Boundary 4: Hub and dispatcher

| Operation ID | Kind / Verb | Risk class | Conformance & hostile inputs (B) | Quint model & deliberate fault (C) | Lean 4 theorem & replay (D) |
| --- | --- | --- | --- | --- | --- |
| `OP-HOST-01` | `host.feed` | **C** | Invalid/expired cursor, batch bounds, `grant.changed` propagation, quarantine | `HostFeed.qnt`: fault advances cursor before local durable write | — |
| `OP-HOST-02` | `host.ack` | **C** | Out-of-order older cursor no-op, never acks unvalidated message, non-blocking lane under burst | `HostFeed.qnt`: fault drops unacked offer on crash | — |
| `OP-HOST-03` | `host.status` | **C** | Rejects `incarnation` duplicated in body (`D1`), rejects older `hostSampleSeq`, delayed report never overwrites source facts | `HostFeed.qnt`: fault reopens closed PR from delayed host report | — |
| `OP-HOST-04` | `work.claim` | **D** | Offer expiry, stale `evaluationGeneration`, stale `grantRevision`, idempotent replay returns live `work.granted`, cross-instance isolation | `WorkClaim.qnt`: fault grants second rival attempt or creates new attempt on idempotent replay | `WorkPartition.uniqueAttemptAndIdempotentClaim` + replay |
| `OP-HOST-05` | `lease.renew` | **C** | Partial batch failures isolated, `owner-ineligible` refused, non-blocking deadline under load, stale `grantRevision` refused | `WorkClaim.qnt`: fault resurrects lapsed lease past 6-minute drain | — |
| `OP-HOST-06` | `lease.release` | **C** | Releasing lease while unresolved effect exists must keep `exclusivityHeld: true` | `EffectAdmission.qnt`: fault drops branch exclusivity on lease release with `possibly-sent` | — |
| `OP-HOST-07` | `work.result` | **C** | Parallel with `effect.reserve`, duplicate usage receipt counted once, delayed result from superseded attempt never settles current work | `WorkClaim.qnt`: fault lets superseded attempt settle newer attempt | — |
| `OP-HOST-08` | `world.read` | **B** | Out-of-scope target `403`, rate limit 30/min, 1 MiB cap, `grant-stale` | — | — |
| `OP-HOST-09` | `owner.lease.acquire` | **D** | Contributor host (`ownerEligible: false`) refused `403 owner-ineligible`, quarantine refused, 6-minute failover exclusivity | `OwnerLease.qnt`: fault grants dual owners before drain expiry | `OwnerLease.singleActiveOwnerAndEligibility` + replay |
| `OP-HOST-10` | `duty.notice` | **C** | Non-owner refused, occurrence deduplication | `OwnerLease.qnt`: fault emits duplicate notice across owner handoff | — |
| `OP-HOST-11` | `duty.labels` | **C** | Non-owner refused, respects `jig:hold`, rechecks live forge labels | `OwnerLease.qnt`: fault overwrites human hold label | — |
| `OP-HOST-12` | `duty.board` | **C** | Non-owner refused, serialized per shared tracker item | `OwnerLease.qnt`: fault races two board writes on shared item | — |
| `OP-HOST-13` | `duty.steward` | **C** | Validates closed `steward-records.md` shapes, non-owner refused | `OwnerLease.qnt`: fault applies unchecked steward submission | — |
| `OP-HOST-14` | `duty.reflection` | **B** | Schema validation against reflection-event/record schemas, non-owner refused | — | — |
| `OP-HOST-15` | `duty.epic-accept` | **C** | Non-owner refused, single active acceptance per epic occurrence | `OwnerLease.qnt`: fault runs concurrent epic acceptance passes | — |
| `OP-HOST-16` | `duty.maintenance` | **C** | Parity check for follow-up settlement, overlap/serial holds, progress review, conflict-rate refresh, red-base checks, release-tag observation | `EvaluatorGuard.qnt`: fault publishes stale eligibility clearing newer pending generation | — |
| `OP-HOST-17` | `host.gc.candidates` | **B** | Advisory-only list; host refuses deletion when process live, lock held or unsent result exists | — | — |
| `OP-HOST-18` | `legacy.retired` | **B** | Negative tests proving bearer-only `/v1/*`, `/v1/claim`, offline `OwnerReleaseProof` and plugin-cache launcher all fail closed at cutover | — | — |

### Boundary 5: Plugin, harness and worker

| Operation ID | Kind / Verb | Risk class | Conformance & hostile inputs (B) | Quint model & deliberate fault (C) | Lean 4 theorem & replay (D) |
| --- | --- | --- | --- | --- | --- |
| `OP-WORK-01` | `harness.handshake` | **B** | Untested/tampered plugin or harness digest refused (exit `4`), disjoint requirements block claim, zero `PATH`/checkout search | — | — |
| `OP-WORK-02` | `pickup.execute` | **B** | Rejects `leaseId` in work order (`D3`), enforces 16 KiB/64 KiB caps, zero write credentials in worker env | — | — |
| `OP-WORK-03` | `conflict.resolve` | **B** | Rejects `leaseId` in work order (`D3`), rejects mismatched `headSha`/`baseSha`/`snapshotId`, rejects `work_id` | — | — |
| `OP-WORK-04` | `review.respond` | **B** | Rejects `leaseId`, frozen `threadRevisions[]` binding | — | — |
| `OP-WORK-05` | `ci.repair` | **B** | Rejects `leaseId`, `(provider, runId, runAttempt)` binding | — | — |
| `OP-WORK-06` | `followup.execute` | **B** | Rejects `leaseId`, requires actual `mergeCommitSha` (refuses non-merged close) | — | — |
| `OP-WORK-07` | `owner.duty` | **B** | Rejects `leaseId`/`ownerLeaseId`, closed proposal outputs only | — | — |
| `OP-WORK-08` | `worker.evidence.refresh` | **C** | Out-of-scope work refused; changed prerequisite aborts worker cleanly | `WorkClaim.qnt`: fault lets worker continue on superseded head | — |
| `OP-WORK-09` | `local.unmanaged.run` | **D** | Refuses fresh clone of managed repo or reverted checkout policy without `OP-ID-11` unmanaged proof; succeeds offline on verified never-enrolled repo | `ModeAuthority.qnt`: fault writes locally on managed repo with reverted checkout config | `AuthorityBinding.unmanagedProofRequired` + replay |

### Boundary 6: Consequential actions

| Operation ID | Kind / Verb | Risk class | Conformance & hostile inputs (B) | Quint model & deliberate fault (C) | Lean 4 theorem & replay (D) |
| --- | --- | --- | --- | --- | --- |
| `OP-EFF-01` | `effect.reserve` | **D** | Invalid `effectKind`, missing `idempotencyKey`, `key-reused` on changed `patchDigest`, cross-repo shared-branch race, shared-item race | `EffectAdmission.qnt`: fault reserves rival push on same real source branch across two destination repos | `EffectAdmission.branchAndItemExclusivity` + replay |
| `OP-EFF-02` | `effect.consume` | **D** | Replay returns `409 already-consumed` (never receipt), stop/revocation before consume refuses, expired receipt refused locally, clock-jump/suspend refused, lost reply launches/sends nothing | `EffectAdmission.qnt`: fault reissues receipt on replay, or lets paused writer resume after revocation/re-grant (`hubRevocation.qnt` race) | `EffectAdmission.atMostOneHandoffAndGrantRevisionMatch` + replay |
| `OP-EFF-03` | `effect.status` | **B** | Never returns admission receipt; allowed during quarantine; unknown reservation `404` | — | — |
| `OP-EFF-04` | `effect.reconcile` | **D** | Rejects `confirmed-absent` without valid Ed25519 `localBurnAttestation` or new `incarnation` + `checkedAtMs >= admittedAtMs` absence proof; holds exclusivity past lease expiry on escalation | `EffectAdmission.qnt`: fault clears `possibly-sent` on lease expiry alone or without burn attestation on same incarnation | `EffectAdmission.reconciliationSoundnessAndExclusivityHold` + replay |
| `OP-EFF-05` | `merge.delegate` | **D** | 60s freshness bound, protected paths/labels excluded, dedicated non-bypass App, post-merge mismatch triggers `$JIG_HOME/merge.pause` | `formal/quint/delegatedMerge.qnt` (existing, extended with `effect.*` `pr.merge`) | `DelegatedMerge/Policy.lean` & `DelegatedMerge/Journal.lean` (existing, extended) + replay |
| `OP-EFF-06` | `authority.transfer` | **D** | Partial transfer or unresolved `possibly-sent` blocks activation; old hub remains closed across restart | `ModeAuthority.qnt`: fault transfers authority while an admitted write is unresolved | `AuthorityBinding.drainedFencedTransfer` + replay |
| `OP-EFF-07` | `grant.propagate` | **D** | Out-of-order revision update rejected; incomplete revocation stays closed across restart | `GrantPropagation.qnt`: fault checks enabled flag instead of exact `grantRevision` | `GrantRevocation.partitionRevisionEquivalence` + replay |

### Boundary 7: Extensions

| Operation ID | Kind / Verb | Risk class | Conformance & hostile inputs (B) | Quint model & deliberate fault (C) | Lean 4 theorem & replay (D) |
| --- | --- | --- | --- | --- | --- |
| `OP-EXT-01` | `chat.slack.notify` | **B** | Secret/prompt redaction, governed outbound budget & circuit breaker | — | — |
| `OP-EXT-02` | `chat.slack.action` | **C** | Workspace/login/repo verification, duplicate click deduplication, `ADR-0022` identity boundary | `OperatorRequests.qnt`: fault turns duplicate Slack click into two requests | — |
| `OP-EXT-03` | `outbound.webhook.deliver` | **D** | Redirect/DNS-rebinding/private-address refusal, deterministic `deliveryId` dedup across poll+webhook, restore preserves send history (`later`) | `OutboundDelivery.qnt`: fault resends past dedup window or after restore with missing send log | `OutboundDelivery.singleLogicalDeliveryAndLoopBound` + replay (`later`) |
| `OP-EXT-04` | `outbound.webhook.callback` | **C** | Wrong subscription key, cross-delivery spoof, out-of-order callback (`later`) | `OutboundDelivery.qnt`: fault settles delivery twice | — |
| `OP-EXT-05` | `slot.pool.acquire` | **D** | Pool bounds, capacity/share/worker-reserve denials, zero offline starts in managed mode (`later`) | `SlotPools.qnt`: fault overbooks ceiling `C` or dispatch `C - R` | `SlotPools.capacityAndReserveInvariant` + replay (`later`) |
| `OP-EXT-06` | `slot.pool.start` | **D** | Lost reply read-back, quarantine refusal, uncertain occupancy retained (`later`) | `SlotPools.qnt`: fault frees uncertain start on lease expiry | `SlotPools.uncertainOccupancyConservation` + replay (`later`) |
| `OP-EXT-07` | `slot.pool.renew-end-sync` | **C** | Partial renewal isolation, full inventory sync without dropping uncertain starts (`later`) | `SlotPools.qnt`: fault treats partial/empty state as zero occupancy | — |
| `OP-EXT-08` | `auth.login.start` | **B** | Open-redirect `returnTo` rejection, `https://` requirement, front headers ignored (`later`) | — | — |
| `OP-EXT-09` | `auth.login.callback` | **D** | Atomic flow consume before IdP call, PKCE/state/nonce mismatch, session fixation, viewer fence (`later`) | `HumanAuth.qnt`: fault replays callback concurrently or bypasses `hub_viewer_revocations` | `HumanAuth.atomicFlowConsumeAndViewerFence` + replay (`later`) |
| `OP-EXT-10` | `auth.session.manage` | **C** | Missing/wrong `Origin` (`Origin: null`), missing `X-Jig-Csrf`, cross-owner host revoke (`later`) | `HumanAuth.qnt`: fault allows peer to revoke another contributor's host | — |
| `OP-EXT-11` | `auth.self-enroll` | **D** | Pre-filled query code refused, dual-fingerprint confirmation, fresh live write-permission check at both approve and redeem, atomic caps (`later`) | `HostEnrollment.qnt`: fault bypasses cap or write check between approve and redeem | `Enrollment.selfEnrollWriteCheckAndCapSafety` + replay (`later`) |
| `OP-EXT-12` | `inbox.post` | **B** | Context-only test: message containing valid `work.retry` JSON never triggers retry or answers decision (`later`) | — | — |
| `OP-EXT-13` | `inbox.list` | **B** | Scope filtering, untrusted-data framing (`later`) | — | — |
| `OP-EXT-14` | `analytics.export` | **C** | Grant narrowing mid-export cancels next page; pruned/corrected row cancels pinned revision set; secret/diff redaction (`later`) | `AnalyticsExport.qnt`: fault mixes revisions or leaks narrowed repo across pages | — |

## Unverified assumptions and external boundaries

The formal models and design-time schema checks rely on the following explicit
assumptions, each of which must be tested directly at its runtime adapter
before cutover:

| Assumption | Where assumed | Adapter test required before cutover |
| --- | --- | --- |
| **Monotonic local clock without unannounced suspend jumps** | `effect.admitted` receipt freshness check (`OP-EFF-02`) and `ADR-0030` 60s window (`OP-EFF-05`) | Inject wall-clock jumps and simulated host suspend/resume; verify local adapter detects skew and refuses handoff fail-closed |
| **Independent external recovery log & authorization ledger durability** | `OP-ID-09`, `OP-EFF-02`, `OP-EFF-04`, restore quarantine | Crash-kill hub between external append and SQLite commit, restore stale SQLite backup, delete one payload file; verify replay or `503 recovery-paused` |
| **Atomic single-partition storage transactions** | Work partition, directory partition, host partition (`StoragePort`) | Race concurrent connections on SQLite (and PostgreSQL feasibility prototype in Stage 3a) for `work.claim`, `effect.consume` vs `work.stop`, and `grant.propagate` |
| **OS-level worker isolation & credential separation** | Boundary 5 (`OP-WORK-02`–`OP-WORK-07`) | Attempt from a running worker process to read host signing key, hub credential, forge/tracker write tokens, admission journal or parent `/proc` descriptors; require OS-enforced denial |
| **Git & GitHub atomic precondition enforcement** | `git.push` (`--force-with-lease`), `pr.merge` (`sha: certifiedHeadSha`) | Verify publisher refuses any destination write whose atomic precondition is unsupported, and test concurrent human push race against real git remote / simulated GitHub API |
| **Forge/tracker protected mode-history registry integrity** | `OP-ID-11` (`mode.verify`), `OP-EFF-06` (`authority.transfer`) | Test fresh clone of enrolled repo, checkout-reverted `.config/jig.yaml`, renamed repository and unreadable registry; require fail-closed refusal in all cases |
| **SQLite single-writer contention under Team load** | Work partition serialization (50 hosts, 30 repos, 500 targets, 10k deliveries/day) | Run Team benchmark profile in Stage 3a/implementation; verify p95 snapshots <= 300 ms, host reads <= 500 ms, webhook acks p99 <= 1s, and non-blocking renewal deadlines |
