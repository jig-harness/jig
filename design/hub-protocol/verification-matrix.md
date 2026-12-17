# Hosted Hub Protocol — Verification Matrix

This matrix maps every cataloged operation (`OP-ID-01` through `OP-EXT-19`,
96 operations total) to its risk class and verification obligations under
[hub-verification.md](../hub-verification.md). It distinguishes **design-time**
checks (executed in this repository now via
`tools/design/verify-hub-protocol.ts`, including single-source-of-truth
operation registry validation and shared runtime semantic checks) from
**implementation-time** checks (executed as `packages/protocol`, hub services
and client adapters are built).

---

## 1. Risk classes and obligations

| Risk class | Reader / writer conformance | Hostile input suite | Quint model | Lean 4 theorem | Implementation replay / chaos |
| --- | --- | --- | --- | --- | --- |
| **A — Authority & exclusivity** | Round-trip schema + TypeBox + canonical digest parity | Required (duplicate headers, skew boundaries, wrong instance/epoch/incarnation, forged proofs, replay attacks) | Required (fault-injected concurrency + crash + restore + delayed destination commit) | Required (exclusivity, single-use admission, incarnation/restore fencing, cross-operation preservation) | Required (real SQLite + crash-before/after recovery-log append + lost-reply harness) |
| **B — State, ordering & scope** | Round-trip schema + cursor HMAC + split-batch / pagination parity | Required (stale revisions, expired cursors, scope narrowing, `snake_case`, unknown fields, CSRF/Origin mismatches) | Required (partition reorder, cross-partition crash, cursor/grant invalidation) | Cross-operation preservation obligations where coupled to Class A state | Required (webhook redelivery, restore replay, grant-change propagation) |
| **C — Local boundary & telemetry** | Round-trip schema + stdio framing + exit-code table parity | Required (`leaseId` leak check, malformed stdio frames, non-JSON stdout, bad manifest digest) | Optional | None | Required (spawned subprocess exit/cancel/timeout tests) |
| **D — Post-cutover extension** | Deferred until extension design enters build | Deferred until extension build | Deferred until extension build | Deferred unless Class A | Deferred until extension build |

---

## 2. Explicit cross-operation Lean 4 & Quint obligations

Beyond single-operation safety checks, the formal verification suite must prove
and model-check the following cross-operation invariants before cutover:

### Lean 4 cross-operation preservation theorems

1. **Exclusivity preservation across `lease.renew` (`OP-HOST-05`), `lease.release` (`OP-HOST-06`) and `work.result` (`OP-HOST-07`):**
   - `lease.renew` never extends a lease whose `incarnation` is fenced, whose work item carries an active stop, or while restore quarantine is active.
   - `lease.release` never releases branch or tracker-item exclusivity while any admitted effect for that attempt remains in `possibly-started`, `running`, `possibly-sent`, or `escalated`.
   - `work.result` (`resultKind: "terminal"`) fails closed or preserves exclusivity if an unresolved admitted effect exists; `work.result` (`resultKind: "proposal"`) binds `(attempt, patchDigest)` before `effect.consume` (`OP-EFF-02`) can admit `git.push`.
2. **Authoritative source intake preservation (`OP-SRC-01`, `OP-SRC-02`, `OP-SRC-03`..`06`, `OP-SRC-08`):**
   - Every accepted webhook or connector write persists its cross-partition invalidation obligation atomically before returning `2xx`; `work.claim` (`OP-HOST-04`) and `effect.consume` (`OP-EFF-02`) check for pending invalidation obligations so stale eligibility cannot pass after a crash between partitions.
   - Hub-assigned `evidenceRevision` is strictly monotonic across restore and never regresses when connector `sourceRevision` resets.
3. **Single-use admission, settlement & incarnation fencing (`OP-EFF-01`..`09`, `OP-ID-06`):**
   - `effect.consume` (`OP-EFF-02`) admits at most one `invocationId` per reservation and never reissues usable admission on replay.
   - `effect.reconcile` (`OP-EFF-04`) accepts `launch-exited` (moving `launch: running -> settled` to release launch exclusivity while keeping the attempt open), `confirmed-applied` (with `observedCommitSha === expectedNewHeadSha` for `git.push` and `mergedHeadSha` for `pr.merge`), `definite-refusal`, or `confirmed-absent` only with a Hub-anchored canonical hash-chain `local-burn-attestation` (`chainProof[]` of up to 256 canonical `RFC 8785` entries linking from a Hub-retained `baseAnchorSeq` through the invocation-bound `burned-unused` entry at `journalSeq` and across the live `(lastAnchoredJournalSeq, lastAnchoredTipDigest)` to `(checkpointSeq, checkpointTipDigest)`, supporting overtaken parallel-lane burns cleanly alongside the host's independent local monotonic rollback guard), a `launch` handle-bound `runtime-fence`, or a Hub-verified `destination-fenced-guarantee` paired with authoritative invocation outcome—never a bare point-in-time read or self-asserted restart after external handoff.
   - `operator-resolved` is unreachable from any `/v1/*` host route and only transitions state through the Server Admin CLI ledger (`admin.effect.resolve`), enforcing a mutually exclusive `decision` contract: `decision: "applied"` requires authoritative `appliedEvidence` (never absence proof), while `decision: "absent"` requires verified `senderExclusionProof` + authoritative absence and `destinationExclusionProof` (never deleting a ref before verifying outcome).
   - `host.hello` (`OP-ID-06`) advancing `incarnation` atomically fences the prior incarnation across the directory and deciding work partitions so all later requests bearing the fenced incarnation fail with `409 incarnation-fenced` (including commit-time rechecks in `OP-EFF-02` and `OP-HOST-05`).
4. **Restore fence, coordinator fence token & monotonic client epoch (`OP-ID-01`, `OP-ID-06`, `OP-EFF-02`):**
   - The external recovery-log anchor checks a monotonic `coordinatorFenceToken` atomically on every append and on every hub signing operation, preventing any delayed append from a prior coordinator from landing after recovery opens.
   - No new grant or effect admission occurs while the durable exclusive restore fence is active or before all six restore-open conditions hold (including durable reconciled-or-locked disposition for every outstanding effect and affected target, and generation advance per [hosted-hub.md](../hosted-hub.md#changing-mode-and-recovering-authority)).
   - Clients persist `highestVerifiedRecoveryEpoch` and reject any signed reply claiming a lower `recoveryEpoch`.

### Required Quint fault-injection scenarios

1. **Delayed destination commit after point-in-time absence read:** A host crashes after starting `git push`; a point-in-time read shows the old head SHA, yet the in-flight push lands 20 seconds later. Model must prove `confirmed-absent` is blocked and exclusivity stays held until `effect.escalate` + Admin CLI `operator-resolved` with verified sender and destination exclusion proofs.
2. **Source update lost or raced between repo and work partitions:** Webhook intake commits to the repo partition and crashes before notifying the work partition, or races against a concurrent `work.claim` / `effect.consume`; model must prove shared source-watermark ordering and idempotent invalidation-obligation replay block stale admission.
3. **Restore opening with incomplete fence or delayed prior-coordinator append:** Restore process crashes mid-replay, attempts to open before all six restore-open conditions hold, or receives a delayed in-flight recovery-log append from a fenced prior coordinator; model must prove `coordinatorFenceToken` rejects the delayed append and all new admissions fail closed with `quarantine-active` or `recovery-paused`.
4. **Concurrent `effect.consume` vs grant revocation (`OP-EFF-02` vs `OP-EFF-07`) and commit-time incarnation advance (`OP-ID-06`):** Model must prove work-partition serialization produces either a clean `grant-stale` / `incarnation-fenced` refusal or a single admitted effect whose exclusivity remains held until settled under its original binding.
5. **Parallel `work.result` (`proposal`) vs `effect.reserve` / `effect.consume`:** Model must prove `effect.consume` never admits `git.push` without a matching durable proposal `(attempt, patchDigest)` and `launch-exited` settlement releases launch exclusivity without clearing active publication locks.

### Required raw HTTP & `RFC 9421` hostile-input vectors

1. Duplicate `Signature`, `Signature-Input`, `Content-Digest`, `X-Jig-Instance-Id`, `X-Jig-Credential-Id`, `X-Jig-Incarnation`, `X-Jig-Authority-Generation`, `X-Jig-Recovery-Epoch`, or `X-Jig-Nonce` headers → `400 invalid-request`.
2. Nonce replay at exact `expiresSec + 30s` (the final accepted skew boundary) → `401 nonce-reused`; exact skew boundaries `+30s` / `-30s` accepted vs `+31s` / `-31s` rejected with `401 signature-expired`.
3. Signed reply correlation mismatch (wrong `X-Jig-Nonce`, `X-Jig-Op`, `X-Jig-Version`, `X-Jig-Instance-Id`, or regressed `X-Jig-Recovery-Epoch`) → client rejects reply and ignores `retryMs`.
4. Wrong-route signed request (valid `RFC 9421` signature over `/v1/status` replayed against `/v1/effect/consume` or wrong `X-Jig-Op` for the target path) → `401 signature-invalid` / `400 invalid-request`.
5. Browser `POST` on `feed` or `auth` missing exact `Origin` or `X-Jig-Csrf` (including trusted-front deployments, with no `Sec-Fetch-Site` fallback) → `403 csrf-failed`.
6. `RFC 8941` Structured Fields syntax smuggling (unquoted inner-list tokens, oversized parameters, trailing garbage) → `400 invalid-request`.

---

## 3. Operation-by-operation verification matrix (96 operations)

### Boundary 1: Identity, Epoch, Enrollment and Token Lifecycle (`OP-ID-01`..`OP-ID-14`)

| Operation ID | Risk | Design-time check | Implementation-time verification |
| --- | --- | --- | --- |
| `OP-ID-01` | A | Schema + accepted/rejected fixtures + Trace 5 validated | Quint restore/epoch model; Lean monotonic client epoch; raw HTTP bounded-lane rate-limit, `expectedInstanceId` check & signed challenge correlation |
| `OP-ID-02` | B | Schema + accepted fixtures + Trace 8 validated | Hostile key-format/rate-limit tests; `at-most-once-no-retry` lost-reply recovery (discard & fresh start with new ephemeral X25519 key); approval expiry replay (`join.start`) |
| `OP-ID-03` | A | Catalog contract + Admin CLI separation | Dual-fingerprint confirmation (`join.approve`); verify Admin CLI never binds to network listeners |
| `OP-ID-04` | B | Schema + accepted/rejected fixtures (`oneOf` grant guard) + Trace 8 validated | Secret `pollToken` verification; poll backoff and denied/expired terminal-state tests (`join.status`) |
| `OP-ID-05` | A | Schema + accepted/rejected fixtures + Trace 8 validated | Single-use `joinGrantToken` + `redeemChallenge` + `initialIncarnation` + `hostProofSignature` verification; `activeIncarnation` agreement; `sealedCredential` decryption; `at-most-once-no-retry` lost-reply recovery via revoke + fresh `join.start`; `409 host-conflict` (`join.redeem`) |
| `OP-ID-06` | A | Schema + fixtures + Trace 2 validated | Lean/Quint two-phase atomic incarnation fencing (`previousIncarnation` → `409 incarnation-fenced`, banned retired incarnation reuse); `lastJournalCheckpointSeq` exposure; manifest digest `426` test (`host.hello`) |
| `OP-ID-07` | A | Schema + accepted fixtures (`encryptionPublicKey` + `sealedCredential`) | Key-rotation grace window; ephemeral X25519 `encryptionPublicKey` sealing into `sealedCredential`; revoked credential rejection; idempotent refresh replay (`credential.refresh`) |
| `OP-ID-08` | A | Schema + fixtures + Trace 5 validated | Signed current-epoch retry within 24h returns `alreadyRevoked: true`; other `/v1/*` routes return `401 credential-revoked` (`host.leave`) |
| `OP-ID-09` | A | Catalog contract + Admin CLI separation | Immediate directory closure & work-partition fencing (`admin.revoke`); verify Admin CLI never binds to network listeners |
| `OP-ID-10` | B | Schema + accepted/rejected fixtures (`contextBundles[]` pin checks + `ownerLeaseId`) | `defaultBranchSha`, `policyDigest` canonical `RFC 8785` parity, owner-lease fencing, structured `policyRules`, immutable `contextBundles[]` pin & logical `requiredConnectors[]` checks (`policy.sync`) |
| `OP-ID-11` | A | Catalog contract + authority registry rules | Unmanaged proof strictly limited to explicit `mode: "unmanaged"` record, confirmed `200` registry + `404` repo record, or verified `repository_selection: "all"` org probe + `404` (never repo-list absence); otherwise fails closed `403 authority-unverified` (`mode.verify`) |
| `OP-ID-12` | C | Schema + fixtures | Unauthenticated health reflects `ok`/`quarantine`/`degraded`/`paused` without leaking secrets (`health.check`) |
| `OP-ID-13` | A | Schema + accepted fixtures (`issue`, `refresh`, `revoke`, `list`) + tuple-level registry check | Token class and `repositories[]` enforcement (`service-read` barred from `work.operate` and human-only `work.release`); `clientCorrelationId` on both `issue` and `refresh` plus bounded `60_000` ms predecessor-token rotation grace window for `viewer.token.list` + `viewer.token.revoke` recovery on lost replies; immediate revocation (`401 token-revoked`) (`viewer.token.manage`) |
| `OP-ID-14` | A | Schema + accepted fixtures (`admin.stop`, `admin.release`) | Verify `repo` and `hub` wide stops/releases execute exclusively on Server Admin CLI (`admin.stop-release`), emit `work.stopped` on host feeds, and never bind to `/v1/*` or `/feed/*` |

### Boundary 2: Source Systems and Hub (`OP-SRC-01`..`OP-SRC-08`)

| Operation ID | Risk | Design-time check | Implementation-time verification |
| --- | --- | --- | --- |
| `OP-SRC-01` | A | Catalog contract + webhook signature rules | Raw-byte `X-Hub-Signature-256` verification; duplicate handling bound to authenticated body identity/verified provider record; atomic repo+invalidation commit; crash-before-work-notify replay (`webhook.github`) |
| `OP-SRC-02` | A | Catalog contract + webhook signature rules | Raw-byte `Linear-Signature` + signed body `webhookTimestamp` skew check (no ambiguous header fallback); atomic repo+invalidation commit; redelivery idempotency (`webhook.linear`) |
| `OP-SRC-03` | B | Catalog contract | Outbound budget & circuit-breaker tests (`ADR-0021`); trusted GitHub read confirmation for merge readiness and deletion (`source.github.read`) |
| `OP-SRC-04` | B | Catalog contract | Outbound budget & circuit-breaker tests (`ADR-0021`); authoritative Linear reconciliation (`source.linear.read`) |
| `OP-SRC-05` | B | Schema + accepted/rejected fixtures (`epicId`, `blockedBy[]`, `issueLabels[]`) | `sourceRevision` vs hub `evidenceRevision` monotonicity; canonical `(sourceInstanceId, scope, trackerFactFamilies)` grant recheck at commit; tri-state `epicId`/`blockedBy`/`assignee`/`issueLabels`; `actorAttribution` capture (`tracker.observed`) |
| `OP-SRC-06` | B | Schema + tri-state accepted/rejected fixtures (`pullLabels[]`, native PR stats) | `sourceRevision` vs hub `evidenceRevision` monotonicity; canonical `(sourceInstanceId, scope, factFamilies)` grant recheck at commit; native PR stats & `actorAttribution` capture (`forge.observed`) |
| `OP-SRC-07` | B | Schema + accepted fixtures | Batch limit (100); `provider`, `runId`, `runAttempt` binding; `sourceRevision` staleness ignore count; `ciProviders[]` grant enforcement (`ci.observed`) |
| `OP-SRC-08` | A | Schema + accepted/rejected fixtures (Mode A `candidateDeletions[]` vs Mode B `providerSnapshotAttestation` `oneOf`, forbidding unsigned connector claims) | Hub-issued `scanBoundaryId` + `baselineEvidenceRevision` expiry (`409 scan-boundary-expired`); deletion requires contiguous pages `1..totalPages` with zero gaps, `complete: true`, and either Mode A Hub-executed direct source read (`OP-SRC-03`/`04`) over `candidateDeletions[]` recording internal `hubVerificationDigest` or Mode B Hub-derived deletion from a Hub-verified `providerSnapshotAttestation` (`providerSignature` over canonical `RFC 8785` snapshot with `completenessScope: "full-scope-complete"`, matching `pageChainDigest`, `1..totalPages`, `scanBoundaryId`, scope and live grant); unverified rows remain `stale-unverified` (`intake.inventory`) |

### Boundary 3: Dashboard, CLI and MCP (`OP-VIEW-01`..`OP-VIEW-15`)

| Operation ID | Risk | Design-time check | Implementation-time verification |
| --- | --- | --- | --- |
| `OP-VIEW-01` | B | Schema + fixtures + Trace 4 validated | Closed `capabilities[]` enforcement; `packageDigest`, `principalKind`, `fleetScope`, `scopeDigest` determinism; `csrfToken` issuance for browser clients (`viewer.hello`) |
| `OP-VIEW-02` | B | Schema + fixtures (`pageInfo`, `meta`) | `repoId`/`hostId` on every row; `pageCursor`/`page` keyset paging (page 1 `cursor` seeds `viewer.changes`); `meta.serverTimeMs` offline `Checking` expiry math; `Cache-Control: no-store` (`viewer.snapshot`) |
| `OP-VIEW-03` | B | Schema + fixtures + Trace 4 (part 1 & part 2) validated | HMAC cursor bound to `(grantRevision, scopeDigest)`; split-batch continuation (`batchId`, `partIndex`) with `cursor: null` until final part; `inboxUpdates`/`inboxRemovals`/`healthDelta`; top-level `reset: true` on narrowing/expiry (`viewer.changes`) |
| `OP-VIEW-04` | B | Schema + accepted/rejected fixtures (`PagedCollection<T>`, typed `filter`/`sort`, forbidden `offset`, `hostIds[]` cap, many-to-many links, `driveState`) | Scope-first filter evaluation inside `(grantRevision, scopeDigest)`; HMAC keyset cursor authenticating operation + `queryDigest` + `seekTuple` + `watermarkRevision`; grant-change check between page construction and reply emission; deterministic `workId` tie-breaker; `400 cursor-invalid` & `403 grant-changed` (`work.list`) |
| `OP-VIEW-05` | B | Schema + fixtures (`threads[]`) | Single-work view omits hidden repos (`404 not-found`); surfaces `threads[]` for `OP-VIEW-08` discovery; `serverTimeMs` agreement (`work.show`) |
| `OP-VIEW-06` | C | Schema (`watchRecord` with `complete` + `grantExpiresAtMs`) + CLI exit-code table | JSONL `--cursor-file` atomic update only on non-null cursor; `watch.reset` reload; `POST /mcp` tool schema parity (`feed.watch`) |
| `OP-VIEW-07` | B | Schema + fixtures | Unauthorized receipt returns `404 not-found` (no existence oracle); redacted summary (`feed.receipt.get`) |
| `OP-VIEW-08` | B | Schema + fixtures | Thread visibility matches repository access control; carries `threadRevision` (`feed.thread.get`) |
| `OP-VIEW-09` | A | Schema + accepted/rejected fixtures | Enforces `work.operate` + `Origin`/`X-Jig-Csrf` + `expectedEvidenceRevision` + `idempotencyKey` (`work.retry`) |
| `OP-VIEW-10` | A | Schema + fixtures | Enforces `work.operate` + `Origin`/`X-Jig-Csrf` + `expectedEvidenceRevision` + durable hold persistence (`work.hold`) |
| `OP-VIEW-11` | A | Schema + fixtures | Enforces `work.operate` + human principal (service tokens rejected `403 outside-scope`) + `Origin`/`X-Jig-Csrf` (`work.release`) |
| `OP-VIEW-12` | A | Schema + accepted/rejected fixtures (`scope: "hub"` rejected) | Enforces `work.operate` + `Origin`/`X-Jig-Csrf` + `scope` in `attempt | drive | stage` (with `stage` when `scope: "stage"`); emits `work.stopped` on host feeds and `work-stopped` on `lease.renew` (`work.stop`) |
| `OP-VIEW-13` | B | Schema + fixtures | Request status lifecycle (`recorded`/`applied`/`superseded`/`rejected`/`expired`) (`request.show`) |
| `OP-VIEW-14` | B | Catalog contract | Direct browser personal writes (`ADR-0019` / `ADR-0023`) remain client-signed/client-attributed outside hub write authority (`browser.personal.write`) |
| `OP-VIEW-15` | B | Schema + accepted/rejected fixtures (shared vs personal `oneOf`, `metrics24h` bounds) | Post-grant computation of workload-derived counts (`usedSlots`, `availableSlots`, `activeAttemptCount`, `unresolvedEffectCount`, `metrics24h`) for non-`all` viewers; keyset paging + grant-change check before emission (`host.capacity`) |

### Boundary 4: Hub and Dispatcher (`OP-HOST-01`..`OP-HOST-21`)

| Operation ID | Risk | Design-time check | Implementation-time verification |
| --- | --- | --- | --- |
| `OP-HOST-01` | B | Schema + fixtures (`host.config.updated`) + Trace 1 validated | All 8 event kinds + `reset: true`; 30s long-poll release on stop/grant change; signed reply correlation |
| `OP-HOST-02` | B | Schema + fixtures + Trace 1 validated | Persistence-before-ack; piggybacked `ackedStreamSeq` parity; redelivery on missed ack deadline |
| `OP-HOST-03` | C | Schema + fixtures (with `accountWalls` + config feedback) | Monotonic `hostSampleSeq` ordering; stale sample ignored safely |
| `OP-HOST-04` | A | Schema + fixtures + Traces 1 & 5 validated | Replay-before-freshness returns live `work.granted` (`replayed: true`), or `lease-expired`/`attempt-closed`; blocks during quarantine |
| `OP-HOST-05` | A | Schema + accepted/rejected fixtures (aggregate 200 cap) | Aggregate `leases.length + ownerLeases.length` in `1..200`; Lean preservation across `work-stopped`, `grant-stale`, `incarnation-fenced`, `quarantine-active`, `lease-lost` |
| `OP-HOST-06` | A | Schema + fixtures (work & owner leases) + Trace 1 validated | Lean preservation: `exclusivityStillHeld: true` whenever any admitted effect remains unsettled |
| `OP-HOST-07` | A | Schema + accepted/rejected fixtures (strict `resultKind`/`outcome` coupling, non-LLM & inverted window) + Trace 1 validated | Enforces `proposal` ↔ `proposed` and `terminal` ↔ `completed | refused | failed | aborted` plus authenticated `(hostId, activeIncarnation, leaseId, attempt)` ownership under lock (preserving historical-result path for superseded attempts); captures per-model `usage.tokenBreakdown[]`, `appliedContextBundles[]`, `approvedConnectorIds[]`, `actorAttribution` and strictly advisory `learningSignals[]` |
| `OP-HOST-08` | B | Schema + fixtures | Read-only snapshot consistency with `evidenceRevision` and `snapshotDigest` |
| `OP-HOST-09` | A | Schema + fixtures | Enforces `ownerEligible: true` (`403 owner-ineligible`); monotonic `ownerGeneration` fencing |
| `OP-HOST-10` | B | Catalog contract + `dutyOfferedEvent` | Owner-lease fenced notice duty; publication routed through `effect.*` with `ownerLeaseId`/`ownerGeneration` |
| `OP-HOST-11` | B | Catalog contract + `dutyOfferedEvent` | Owner-lease fenced label projection; idempotent forge write via `effect.*` |
| `OP-HOST-12` | B | Catalog contract + `dutyOfferedEvent` | Owner-lease fenced board sync; tracker write via `effect.*` |
| `OP-HOST-13` | B | Catalog contract + `dutyOfferedEvent` | Owner-lease fenced steward checks & steward-record submit path |
| `OP-HOST-14` | B | Catalog contract + `dutyOfferedEvent` | Owner-lease fenced reflection routing |
| `OP-HOST-15` | B | Catalog contract + `dutyOfferedEvent` | Owner-lease fenced epic acceptance checks |
| `OP-HOST-16` | B | Catalog contract + `dutyOfferedEvent` | Owner-lease fenced follow-up settlement & red-base/release-tag checks |
| `OP-HOST-17` | C | Schema + fixtures | Safe prune timestamps never include branches with active leases or held effects |
| `OP-HOST-18` | D | Catalog retirement entry | Verify retired routes/discovery ticks/offline `OwnerReleaseProof` are absent in cutover build |
| `OP-HOST-19` | B | Schema + fixtures | Paged `host.resync` returns `completionCursor` only on `complete: true`; replaces expired feed cursor |
| `OP-HOST-20` | A | Schema + fixtures + Trace 2 validated | Crash-recovery listing of active leases, pending reservations, and uncertain effects across prior incarnations |
| `OP-HOST-21` | B | Schema + accepted fixtures (`connector-unapproved`) | Explicit offer decline (including `bundle-unavailable` and `connector-unapproved`) releases offer immediately for re-offer without waiting for 45s expiry |

### Boundary 5: Plugin, Harness and Worker (`OP-WORK-01`..`OP-WORK-10`)

| Operation ID | Risk | Design-time check | Implementation-time verification |
| --- | --- | --- | --- |
| `OP-WORK-01` | C | Schema + fixtures | Pinned binary direct exec (no shell/`PATH`); manifest/package digest mismatch exits `4`; zero non-protocol stdout |
| `OP-WORK-02` | C | Schema + fixtures + Trace 6 validated | Proposal-only `pickup.execute` (incl. batch `subjects[]`) omits `leaseId`; artifact digests & `relativePath` verified before `work.result` |
| `OP-WORK-03` | C | Schema + accepted/rejected fixtures + Trace 1 validated | Proposal-only `conflict.resolve` omits `leaseId`, enforces `contextMounts[].readOnly: true` and `approvedConnectors[].readOnly: true`; returns per-model `usage.tokenBreakdown[]` |
| `OP-WORK-04` | C | Schema + accepted/rejected fixtures (`reviewReplyArtifactContent`, `workerSnapshotFile`) + Trace 7 validated | Uses `threadRevision` (never bare `revision`), supports `threadsInSnapshot` + `workerSnapshotFile` to stay within 64 KiB stdio cap; omits `leaseId`; validates thread dispositions and closed reply artifact schema |
| `OP-WORK-05` | C | Schema + fixtures | Proposal-only `ci.repair` omits `leaseId`; verifies local check outcome and patch digest |
| `OP-WORK-06` | C | Schema + fixtures | Proposal-only `followup.execute` omits `leaseId`; verifies settled arms evidence |
| `OP-WORK-07` | C | Schema + fixtures | Proposal-only `owner.duty` (including `red-base-check`) omits `leaseId` |
| `OP-WORK-08` | C | Schema + fixtures | Refreshes snapshot or returns `worker.evidence.superseded` cleanly without leaking credentials |
| `OP-WORK-09` | B | Catalog contract + authority registry check | Unmanaged local mode verifies `<org>/.jig-hub-authority` `404` absence before permitting local writes |
| `OP-WORK-10` | C | Schema + fixtures | Local `worker.cancel` stdio notice enforces `cleanupDeadlineAtMs` and clean subprocess termination on `work-stopped`/quarantine/outage |

### Boundary 6: Consequential Actions (`OP-EFF-01`..`OP-EFF-09`)

| Operation ID | Risk | Design-time check | Implementation-time verification |
| --- | --- | --- | --- |
| `OP-EFF-01` | A | Schema + accepted/rejected fixtures (`pr-open`, `pr-ready`, `assign`, `git.push` new-branch `expectedHeadSha: null`, `rerun-checks`, `expectedNewHeadSha`, `bindingAuthorityGeneration`) + Traces 1, 6, 7 validated | Typed `target` per `effectKind` with `bindingAuthorityGeneration`; optional `ownerLeaseId`/`ownerGeneration`; reserve refusal omits `reservationId`; parallel-safe with `work.result` (`proposal`) |
| `OP-EFF-02` | A | Schema + accepted/rejected fixtures + Traces 1, 6, 7 validated | Single-writer partition validates & decides before fenced recovery-log append; checks durable proposal `(attempt, patchDigest)`, `ownerLeaseId`/`ownerGeneration`, `currentIncarnation`, and pending invalidation obligation; replay returns `409 already-consumed` |
| `OP-EFF-03` | A | Schema + fixtures + Trace 2 validated | Lookup by `reservationId` or `idempotencyKey`; read-only; returns exact state (including `settled`) and `exclusivityHeld` |
| `OP-EFF-04` | A | Schema + accepted/rejected fixtures (`launch-exited`, plain-read rejection) + Traces 1–3, 6, 7 validated | 3 host resolutions (`confirmed-applied` with typed `appliedProof` including `launch-exited` & `observedCommitSha === expectedNewHeadSha`, `definite-refusal` with typed `refusalProof`, `confirmed-absent` with strict evidence); rejects `operator-resolved` on `/v1/*`; Lean/Quint single-use & exclusivity theorems |
| `OP-EFF-05` | A | Schema (`prMergeTarget`, `pr-merge-applied`) + `ADR-0030` | Delegated merge verifies certified head/base SHA, policy, no exclusions, and `effect.escalate` (`post-merge-mismatch`) on post-merge discrepancy |
| `OP-EFF-06` | A | Catalog contract + authority generation checks | Fenced authority transfer increments `authorityGeneration` and rejects prior-generation requests with `409 stale-generation` |
| `OP-EFF-07` | A | Catalog contract + Quint concurrency model | Directory closure gates new requests; work-partition commit orders consume vs disable; already-admitted effect preserves exclusivity until settled |
| `OP-EFF-08` | A | Schema + fixtures | Conditional abandon fails with `409 already-consumed` if `effect.consume` committed first; cleanly frees reservation otherwise |
| `OP-EFF-09` | A | Schema + fixtures + Trace 3 validated | Keeps `exclusivityHeld: true`, raises Inbox item, awaits Admin CLI `admin.effect.resolve` (`operator-resolved`) |

### Boundary 7: Extensions (`OP-EXT-01`..`OP-EXT-19`)

| Operation ID | Risk | Design-time check | Implementation-time verification |
| --- | --- | --- | --- |
| `OP-EXT-01` | B | Catalog contract (cutover retained) | Slack notification formatting and outbound redaction/budget tests (`ADR-0021`) |
| `OP-EXT-02` | B | Catalog contract (cutover retained) | `ADR-0022` Socket Mode bridge routes decisions through signed hub requests with `idempotencyKey` |
| `OP-EXT-03` | D | Catalog deferred-scope entry | Deferred past cutover (outbound webhooks) |
| `OP-EXT-04` | D | Catalog deferred-scope entry | Deferred past cutover (webhook callback verification) |
| `OP-EXT-05` | D | Catalog deferred-scope entry | Deferred past cutover (slot pool registration) |
| `OP-EXT-06` | D | Catalog deferred-scope entry | Deferred past cutover (slot pool borrow/return) |
| `OP-EXT-07` | D | Catalog deferred-scope entry | Deferred past cutover (enterprise IdP self-enrollment) |
| `OP-EXT-08` | D | Catalog deferred-scope entry | Deferred past cutover (upstream membership sync) |
| `OP-EXT-09` | D | Catalog deferred-scope entry | Deferred past cutover (SCIM/directory provisioning) |
| `OP-EXT-10` | D | Catalog deferred-scope entry | Deferred past cutover (agent inbox delivery) |
| `OP-EXT-11` | D | Catalog deferred-scope entry | Deferred past cutover (agent outbox publication) |
| `OP-EXT-12` | D | Catalog deferred-scope entry | Deferred past cutover (analytics warehouse export) |
| `OP-EXT-13` | D | Catalog deferred-scope entry | Deferred past cutover (cost attribution report API) |
| `OP-EXT-14` | D | Catalog deferred-scope entry | Deferred past cutover (custom policy webhook evaluator) |
| `OP-EXT-15` | D | Catalog deferred-scope entry (teams hierarchy) | Deferred past cutover (acyclic teams graph/cycle rejection, read-only manager `teamSubtree ∩ readRepositories`, point-in-time attribution, `IdP`/`SCIM`/GitHub Teams sync) |
| `OP-EXT-16` | D | Schema cutover hooks + accepted/rejected fixtures + catalog contract | Deferred past cutover (pinned scaffolding bundle fetch/digest verification outside target git worktree, local host-approval connector table, OpenCode 2.x/Claude Code/Codex adapter translation without shadowing Jig skills or `policies`, prompt-cache prefix validation) |
| `OP-EXT-17` | D | Schema cutover hook (`learningSignals[]`) + accepted/rejected fixtures + catalog contract | Deferred past cutover (cross-repo aggregation of `learningSignals[]`, review dispositions and per-model token/cache metrics into human-reviewed tracker issues or draft pull requests; verify zero automatic policy/pin mutation) |
| `OP-EXT-18` | D | Schema cutover hooks (`fleet.admin` capability + `host.status` config feedback fields + `host.config.updated` feed event) + accepted/rejected fixtures + catalog contract | Deferred past cutover (strict YAML parsing rejecting duplicate keys/anchors/unsafe tags/sovereign keys, signed per-host readback `POST /v1/config/get`, atomic monotonic `configRevision > appliedConfigRevision` check, dual-side host validation & last-known-good retention, immutable audit log, two-file separation) |
| `OP-EXT-19` | D | Schema cutover hook (`fleet.admin` capability) + catalog contract | Deferred past cutover (atomic host kind/owner/team reassignment, audit entry, full visible-host/team set in `scopeDigest`, `OP-EFF-07` propagation + in-flight reply fence & `scopeInvalidation` for both prior and new owners/teams with zero re-enrollment) |

---

## 4. Unverified design-time assumptions (tracked for Stage 3 / implementation)

1. **Clock-skew bound (±30 seconds):** Assumes network-time-synchronized hosts and hub nodes; implementation soak tests must measure observed skew before tightening.
2. **Minimum 6-minute restore quarantine:** Assumes all in-flight host leases (5 minutes) plus the 60-second drain margin expire before quarantine closes; if lease duration becomes configurable, quarantine minimum must remain strictly `>= maxLeaseDurationMs + drainMarginMs`.
3. **Single-writer local journal durability:** `local-burn-attestation` relies on `fsync` + directory sync on the host's local filesystem and single-process lock enforcement; implementation tests must verify rollback/crash behavior on both Linux and macOS filesystems.
4. **Bounded split-batch buffering in browser/CLI viewers:** Assumes a single atomic viewer state change fits within reasonable split-batch part counts (default cap 20 parts / 4,000 rows before falling back to coarse `reset: true`).
5. **External source revision semantics:** Some third-party trackers expose opaque timestamps or update counters rather than dense integers; connector adapters must map them deterministically to monotonic `sourceRevision` integers while letting the hub own authoritative `evidenceRevision`.
