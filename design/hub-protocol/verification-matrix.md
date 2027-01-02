# Hosted Hub Protocol — Verification Matrix

For each [catalog operation](catalog.md), this matrix identifies the
evidence needed before relying on its guarantees. The **design-time**
column identifies available specifications and examples. Run
`bun tools/design/verify-hub-protocol.ts` to check schemas, fixtures,
trace messages, selected payload rules and operation identities. It
does not execute the transitions described in prose. The
**implementation-time** column and formal obligations below describe
checks still required under [hub verification](../hub-verification.md).

Run `bun design/hub-storage/check.ts` to compare each operation and
suboperation in the [storage map](../hub-storage/operations.md) with
its registry identity and retry class. Risk measures the verification
required. Retry class determines what a caller can do after a lost
reply. For example, `OP-ID-13` has authority risk throughout, yet issue
and refresh must never replay a secret, revocation converges and listing
can be repeated. The presence of a key alone cannot determine retry safety.

---

## 1. Risk classes and obligations

| Risk class | Reader / writer conformance | Hostile input suite | Quint model | Lean 4 theorem | Implementation replay / chaos |
| --- | --- | --- | --- | --- | --- |
| **A — Authority & exclusivity** | Round-trip schema + TypeBox + canonical digest parity | Required (duplicate headers, skew boundaries, wrong instance/epoch/incarnation, forged proofs, replay attacks) | Required (fault-injected concurrency + crash + restore + delayed destination commit) | Required (exclusivity, single-use admission, incarnation/restore fencing, cross-operation preservation) | Required (real SQLite + crash-before/after recovery-log append + lost-reply harness) |
| **B — State, ordering & scope** | Round-trip schema + cursor HMAC + split-batch / pagination parity | Required (stale revisions, expired cursors, scope narrowing, `snake_case`, unknown fields, CSRF/Origin mismatches) | Required (partition reorder, cross-partition crash, cursor/grant invalidation) | Cross-operation preservation obligations where coupled to Class A state | Required (webhook redelivery, restore replay, grant-change propagation) |
| **C — Local boundary, telemetry and removed routes** | Round-trip schema + stdio framing + exit-code table parity | Required (`leaseId` leak check, malformed stdio frames, non-JSON stdout, bad manifest digest) | Optional | None | Required (spawned subprocess exit/cancel/timeout tests) |
| **D — Post-cutover extension** | Deferred until extension design enters build | Deferred until extension build | Deferred until extension build | Assess authority before activation | Deferred until extension build |

Apply [ADR-0016](../../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md)
to the whole transition, including its callers and recipients. A local
worker test alone cannot establish single-use admission. A deferred
extension must meet the applicable authority and ordering requirements
when built. Its hooks in cutover messages remain subject to the enclosing
operation's checks. Retired routes must already fail closed at cutover.

### Evidence across boundaries

| Combined path | Safety rule and deliberate fault | Evidence needed |
| --- | --- | --- |
| Source or continuous integration intake → eligibility → claim → consume | No stale admission. Drop a pending invalidation after acknowledging the source, then attempt a claim. | Check interleavings in [Quint](../../GLOSSARY.md#quint), prove preservation in [Lean](../../GLOSSARY.md#lean) and replay with a crash between partitions. |
| Viewer or chat action → durable request → host offer | Charge one retry per accepted logical request. Deliver a duplicate after restore, change the payload under the same key and repeat with a revoked grant. | Check identity mapping at each hop and reject unauthorized replay. Prove the request and budget transition preserves uniqueness. Test the transport's actual retry window. |
| Reserve → consume → worker launch or publication → reconcile | No second admission or handoff. Restore the right to answer a consumed request after losing its reply. | The [single-reservation proof experiment](../hub-storage/proof/README.md) covers launch with one bound invocation. Check competing attempts, revocation, publication and settlement separately, then replay on both adapters. |
| Grant change → snapshot pages and split feed replies | Never emit a page under a superseded grant. Narrow between construction and send, then regrant under a new revision. | Model the race, prove the emission guard and test all transports, including cached replies. |
| Browser or publisher → external destination | A local receipt cannot establish exactly-once delivery. Lose the reply after a remote commit. | Test destination evidence and exclusion. Without sufficient evidence keep the outcome uncertain and prohibit blind retries. |

Bounded search covers only the declared actors, values and step bound.
An inductive safety proof concerns every reachable state of its model.
Neither establishes progress or adapter correctness. State the assumed
atomic operations and test them at the actual storage, signing, journal
and destination boundaries. Replay both successful paths and deliberate
faults using the [same inputs](../hub-verification.md#how-to-replay-a-failure).

---

## 2. Explicit cross-operation Lean 4 & Quint obligations

Beyond single-operation safety checks, the formal verification suite must prove
and model-check the following cross-operation invariants before cutover:

### Lean 4 cross-operation preservation theorems

1. **Exclusivity preservation across `lease.renew` (`OP-HOST-05`), `lease.release` (`OP-HOST-06`) and `work.result` (`OP-HOST-07`):**
   - `lease.renew` never extends a lease whose `incarnation` is fenced, whose work item carries an active stop, or while restore quarantine is active.
   - `lease.release` never releases branch or tracker-item exclusivity while any admitted effect for that attempt remains in `possibly-started`, `running`, `possibly-sent`, or `escalated`.
   - `work.result` (`resultKind: "terminal"`) fails closed or preserves exclusivity if an unresolved admitted effect exists; `work.result` (`resultKind: "proposal"`) binds `(attempt, patchDigest)` before `effect.consume` (`OP-EFF-02`) can admit `git.push`.
2. **Source intake preservation (`OP-SRC-01` through `OP-SRC-08`):**
   - Every source change, including read-side refreshes and CI observations (`OP-SRC-07`), commits its watermark and invalidation obligation atomically before acknowledgement; `work.claim` (`OP-HOST-04`) and `effect.consume` (`OP-EFF-02`) check for pending invalidation obligations so stale eligibility cannot pass after a crash between partitions.
   - Unverified hints cannot establish eligibility. Hub-assigned `evidenceRevision` is strictly monotonic across restore and never regresses when connector `sourceRevision` resets.
3. **Single-use admission, settlement & incarnation fencing (`OP-EFF-01`..`09`, `OP-ID-06`):**
   - `effect.consume` (`OP-EFF-02`) admits at most one `invocationId` per reservation and never reissues usable admission on replay.
   - `effect.reconcile` (`OP-EFF-04`) accepts `launch-exited` (moving `launch: running -> settled` to release launch exclusivity while keeping the attempt open), `confirmed-applied` (with `observedCommitSha === expectedNewHeadSha` for `git.push` and `mergedHeadSha` for `pr.merge`), `definite-refusal`, or `confirmed-absent` only with a Hub-anchored canonical hash-chain `local-burn-attestation` (`chainProof[]` of up to 256 canonical `RFC 8785` entries linking from a Hub-retained `baseAnchorSeq` through the invocation-bound `burned-unused` entry at `journalSeq` and across the live `(lastAnchoredJournalSeq, lastAnchoredTipDigest)` to `(checkpointSeq, checkpointTipDigest)`, supporting overtaken parallel-lane burns cleanly alongside the host's independent local monotonic rollback guard), a `launch` handle-bound `runtime-fence`, or a Hub-verified `destination-fenced-guarantee` paired with authoritative invocation outcome—never a bare point-in-time read or self-asserted restart after external handoff.
   - `operator-resolved` is unreachable from any `/v1/*` host route and only transitions state through the Server Admin CLI ledger (`admin.effect.resolve`), or for a write through the Hub's own look at GitHub and `write.settle` on `browser`, enforcing a mutually exclusive `decision` contract: `decision: "applied"` requires authoritative `appliedEvidence` (never absence proof), while `decision: "absent"` requires verified `senderExclusionProof` + authoritative absence and `destinationExclusionProof` (never deleting a ref before verifying outcome). A person verifies them and answers for them; the Hub records them and accepts no `absent` without a person. `OP-EFF-04` path 4 says what each rests on in the dashboard.
   - `host.hello` (`OP-ID-06`) advancing `incarnation` atomically fences the prior incarnation across the directory and deciding work partitions so all later requests bearing the fenced incarnation fail with `409 incarnation-fenced` (including commit-time rechecks in `OP-EFF-02` and `OP-HOST-05`).
4. **Restore fence, coordinator fence token & monotonic client epoch (`OP-ID-01`, `OP-ID-06`, `OP-EFF-02`):**
   - The external recovery-log anchor checks a monotonic `coordinatorFenceToken` atomically on every append and on every hub signing operation, preventing any delayed append from a prior coordinator from landing after recovery opens.
   - No new grant or effect admission occurs while the durable exclusive restore fence is active or before all six restore-open conditions hold (including durable reconciled-or-locked disposition for every outstanding effect and affected target, and generation advance per [hosted-hub.md](../hosted-hub.md#changing-mode-and-recovering-authority)).
   - Clients persist `highestVerifiedRecoveryEpoch` and reject any signed reply claiming a lower `recoveryEpoch`.

### Required Quint fault-injection scenarios

1. **Delayed destination commit after point-in-time absence read:** A host crashes after starting `git push`; a point-in-time read shows the old head SHA, yet the in-flight push lands 20 seconds later. Check within declared bounds that `confirmed-absent` is blocked and exclusivity stays held until `effect.escalate` + Admin CLI `operator-resolved` with verified sender and destination exclusion proofs.
2. **Source update lost or raced between repo and work partitions:** Webhook intake commits to the repo partition and crashes before notifying the work partition, or races against a concurrent `work.claim` / `effect.consume`; model must prove shared source-watermark ordering and idempotent invalidation-obligation replay block stale admission.
3. **Restore opening with incomplete fence or delayed prior-coordinator append:** Restore process crashes mid-replay, attempts to open before all six restore-open conditions hold, or receives a delayed in-flight recovery-log append from a fenced prior coordinator; model must prove `coordinatorFenceToken` rejects the delayed append and all new admissions fail closed with `quarantine-active` or `recovery-paused`.
4. **Concurrent `effect.consume` vs grant revocation (`OP-EFF-02` vs `OP-EFF-07`) and commit-time incarnation advance (`OP-ID-06`):** Check within declared bounds that work-partition serialization produces either a clean `grant-stale` / `incarnation-fenced` refusal or a single admitted effect whose exclusivity remains held until settled under its original binding.
5. **Parallel `work.result` (`proposal`) vs `effect.reserve` / `effect.consume`:** Check within declared bounds that `effect.consume` never admits `git.push` without a matching durable proposal `(attempt, patchDigest)` and `launch-exited` settlement releases launch exclusivity without clearing active publication locks.
6. **Review page launch replayed, skipped or reordered (`OP-WORK-04` vs `OP-EFF-01` / `OP-EFF-02`):** A dispatcher reserves a second launch for a page already consumed, a page after one whose launch exited without a recorded result, or a page whose boundary or `assignmentDigest` differs from the Hub's frozen inventory, each with a well-formed `reviewContinuation`; a `review.respond` launch without `reviewAssignment` when the current inventory holds a summary finding, spans more than one page or has expired; any page of an inventory whose binding expired; and a `launch-exited` carrying a `reviewPageResult` on a non-zero exit. Check within declared bounds that every such launch and settlement is refused, that a refused settlement records nothing, and that a paged review's proposal is admitted only after recorded results cover the whole inventory. The [page admission cases](page-admission-cases.json) pin the admission decision each named regression expects at reserve, consume, reconcile and proposal. They are a decision model, not a store: implementation tests remain responsible for asserting persisted state (a refused settlement writes no result, the first consume for a page persists and its sibling consume is then refused, and a consumed reservation returns `already-consumed`), for exercising both consume orders and a two-consume sequence, and for replaying the cases against each implementation of `effect.reserve`, `effect.consume`, `effect.reconcile` and `work.result`.

### Required raw HTTP & `RFC 9421` hostile-input vectors

1. Duplicate `Signature`, `Signature-Input`, `Content-Digest`, `X-Jig-Instance-Id`, `X-Jig-Credential-Id`, `X-Jig-Incarnation`, `X-Jig-Authority-Generation`, `X-Jig-Recovery-Epoch`, or `X-Jig-Nonce` headers → `400 invalid-request`.
2. Nonce replay at exact `expiresSec + 30s` (the final accepted skew boundary) → `401 nonce-reused`; exact skew boundaries `+30s` / `-30s` accepted vs `+31s` / `-31s` rejected with `401 signature-expired`.
3. Signed reply correlation mismatch (wrong `X-Jig-Nonce`, `X-Jig-Op`, `X-Jig-Version`, `X-Jig-Instance-Id`, or regressed `X-Jig-Recovery-Epoch`) → client rejects reply and ignores `retryMs`.
4. Wrong-route signed request (valid `RFC 9421` signature over `/v1/status` replayed against `/v1/effect/consume` or wrong `X-Jig-Op` for the target path) → `401 signature-invalid` / `400 invalid-request`.
5. Browser `POST` on `feed` or `auth` missing exact `Origin` or `X-Jig-Csrf` (including trusted-front deployments, with no `Sec-Fetch-Site` fallback) → `403 csrf-failed`.
6. `RFC 8941` Structured Fields syntax smuggling (unquoted inner-list tokens, oversized parameters, trailing garbage) → `400 invalid-request`.

---

## 3. Operation-by-operation verification matrix

### Boundary 1: Identity, Epoch, Enrollment and Token Lifecycle (`OP-ID-01`..`OP-ID-15`)

| Operation ID and kind | Risk | Design-time check | Implementation-time verification |
| --- | --- | --- | --- |
| `OP-ID-01` `epoch.fetch` | A | Schema + accepted/rejected fixtures + Trace 5 validated | Quint restore/epoch model; Lean monotonic client epoch; raw HTTP bounded-lane rate-limit, `expectedInstanceId` check & signed challenge correlation |
| `OP-ID-02` `join.start` | B | Schema + accepted fixtures + Trace 8 validated | Hostile key-format/rate-limit tests; `at-most-once-no-retry` lost-reply recovery (discard & fresh start with new ephemeral X25519 key); approval expiry replay (`join.start`) |
| `OP-ID-03` `join.approve` | A | Catalog contract + Admin CLI separation | Dual-fingerprint confirmation (`join.approve`); verify Admin CLI never binds to network listeners |
| `OP-ID-04` `join.status` | B | Schema + accepted/rejected fixtures (`oneOf` grant guard) + Trace 8 validated | Secret `pollToken` verification; poll backoff and denied/expired terminal-state tests (`join.status`) |
| `OP-ID-05` `join.redeem` | A | Schema + accepted/rejected fixtures + Trace 8 validated | Single-use `joinGrantToken` + `redeemChallenge` + `initialIncarnation` + `hostProofSignature` verification; `activeIncarnation` agreement; `sealedCredential` decryption; `at-most-once-no-retry` lost-reply recovery via revoke + fresh `join.start`; `409 host-conflict` (`join.redeem`) |
| `OP-ID-06` `host.hello` | A | Schema + fixtures + Trace 2 validated | Lean/Quint two-phase atomic incarnation fencing (`previousIncarnation` → `409 incarnation-fenced`, banned retired incarnation reuse); `lastJournalCheckpointSeq` exposure; manifest digest `426` test (`host.hello`) |
| `OP-ID-07` `credential.refresh` | A | Schema + accepted fixtures (`encryptionPublicKey` + `sealedCredential`) | Key-rotation grace window; ephemeral X25519 `encryptionPublicKey` sealing into `sealedCredential`; revoked credential rejection; idempotent refresh replay (`credential.refresh`) |
| `OP-ID-08` `host.leave` | A | Schema + fixtures + Trace 5 validated | Signed current-epoch retry within 24h returns `alreadyRevoked: true`; other `/v1/*` routes return `401 credential-revoked` (`host.leave`) |
| `OP-ID-09` `admin.revoke` | A | Catalog contract + Admin CLI separation | Immediate directory closure & work-partition fencing (`admin.revoke`); verify Admin CLI never binds to network listeners |
| `OP-ID-10` `policy.sync` | B | Schema + accepted/rejected fixtures (`contextBundles[]` pin checks + `ownerLeaseId`) | `defaultBranchSha`, `policyDigest` canonical `RFC 8785` parity, owner-lease fencing, structured `policyRules`, immutable `contextBundles[]` pin & logical `requiredConnectors[]` checks (`policy.sync`) |
| `OP-ID-11` `mode.verify` | A | Catalog contract + authority registry rules | Unmanaged proof strictly limited to explicit `mode: "unmanaged"` record, confirmed `200` registry + `404` repo record with no default binding, or verified `repository_selection: "all"` org probe + `404` (never repo-list absence); otherwise fails closed `403 authority-unverified` (`mode.verify`). Confirmed managed status permits a local run only to file an issue (`OP-WORK-09`). A named registry is never passed over for the hub's store; a store binding pauses at every restore until its owner is confirmed |
| `OP-ID-12` `health.check` | C | Schema + accepted/rejected fixtures | Authenticated grant filtering before truncation and status, no lease disclosures, [probe expiry and hold replacement](../hub-resilience.md) in Health and viewer snapshots and deltas (`health.check`) |
| `OP-ID-13` `viewer.token.manage` | A | Schema + accepted fixtures (`issue`, `refresh`, `revoke`, `list`) + tuple-level registry check | Token class and `repositories[]` enforcement (`service-read` barred from `work.operate` and human-only `work.release`); `clientCorrelationId` on both `issue` and `refresh` plus bounded `60_000` ms predecessor-token rotation grace window for `viewer.token.list` + `viewer.token.revoke` recovery on lost replies; immediate revocation (`401 token-revoked`) (`viewer.token.manage`) |
| `OP-ID-14` `admin.stop-release` | A | Schema + accepted fixtures (`admin.stop`, `admin.release`) | Verify `repo` and `hub` wide stops/releases execute exclusively on Server Admin CLI (`admin.stop-release`), emit `work.stopped` on host feeds, and never bind to `/v1/*` or `/feed/*` |
| `OP-ID-15` `hub.version` | C | Schema + accepted/rejected fixtures (a release, a build from a checkout, a version that is no release's) | Every signed-in audience gets the program's own version and commit; an unauthenticated caller, `GET /health` and the served dashboard files name neither |

### Boundary 2: Source Systems and Hub (`OP-SRC-01`..`OP-SRC-08`)

| Operation ID and kind | Risk | Design-time check | Implementation-time verification |
| --- | --- | --- | --- |
| `OP-SRC-01` `webhook.github` | A | Catalog contract + webhook signature rules | Raw-byte `X-Hub-Signature-256` verification; deduplicate authenticated event identity and body without losing same-head review changes; atomic repo+invalidation commit; crash-before-work-notify replay (`webhook.github`) |
| `OP-SRC-02` `webhook.linear` | A | Catalog contract + webhook signature rules | Raw-byte `Linear-Signature` + signed body `webhookTimestamp` skew check (no ambiguous header fallback); atomic repo+invalidation commit; redelivery idempotency (`webhook.linear`) |
| `OP-SRC-03` `source.github.read` | B | Catalog contract | Outbound budget & circuit-breaker tests (`ADR-0021`); recheck comparison and grants across review pages, preserve independent forge decision, trusted GitHub read confirmation for merge readiness and deletion (`source.github.read`) |
| `OP-SRC-04` `source.linear.read` | B | Catalog contract | Outbound budget & circuit-breaker tests (`ADR-0021`); authoritative Linear reconciliation (`source.linear.read`) |
| `OP-SRC-05` `tracker.observed` | B | Schema + accepted/rejected fixtures (`epicId`, `blockedBy[]`, `issueLabels[]`, event identity and distinct required pulls) | `sourceRevision` vs hub `evidenceRevision` monotonicity; canonical `(sourceInstanceId, scope, trackerFactFamilies)` grant recheck at commit; tri-state `epicId`/`blockedBy`/`assignee`/`issueLabels`; `actorAttribution` capture (`tracker.observed`) |
| `OP-SRC-06` `forge.observed` | B | Schema + tri-state accepted/rejected fixtures (`pullLabels[]`, native PR stats, timed landed range only when merged, approval lifecycle and identity conflicts) | `sourceRevision` vs hub `evidenceRevision` monotonicity; canonical `(sourceInstanceId, scope, factFamilies)` grant recheck at commit; native PR stats & `actorAttribution` capture, [approval replay](ordering-and-recovery.md#approval-replay) across duplicates, same-head dismissal, expiry and reapproval (`forge.observed`) |
| `OP-SRC-07` `ci.observed` | B | Schema + accepted fixtures | Batch limit (100); `provider`, `runId`, `runAttempt` binding; `sourceRevision` staleness ignore count; `ciProviders[]` grant enforcement (`ci.observed`) |
| `OP-SRC-08` `intake.inventory` | A | Schema + accepted/rejected fixtures (Mode A `candidateDeletions[]` vs Mode B `providerSnapshotAttestation` `oneOf`, forbidding unsigned connector claims) | Hub-issued `scanBoundaryId` + `baselineEvidenceRevision` expiry (`409 scan-boundary-expired`); deletion requires contiguous pages `1..totalPages` with zero gaps, `complete: true`, and either Mode A Hub-executed direct source read (`OP-SRC-03`/`04`) over `candidateDeletions[]` recording internal `hubVerificationDigest` or Mode B Hub-derived deletion from a Hub-verified `providerSnapshotAttestation` (`providerSignature` over canonical `RFC 8785` snapshot with `completenessScope: "full-scope-complete"`, matching `pageChainDigest`, `1..totalPages`, `scanBoundaryId`, scope and live grant); unverified rows remain `stale-unverified` (`intake.inventory`) |

### Boundary 3: Dashboard, CLI and MCP (`OP-VIEW-01`..`OP-VIEW-22`)

| Operation ID and kind | Risk | Design-time check | Implementation-time verification |
| --- | --- | --- | --- |
| `OP-VIEW-01` `viewer.hello` | B | Schema + fixtures + Trace 4 validated | Closed `capabilities[]` enforcement; `packageDigest`, `principalKind`, `fleetScope`, `scopeDigest` determinism; `csrfToken` issuance for browser clients (`viewer.hello`) |
| `OP-VIEW-02` `viewer.snapshot` | B | Schema + fixtures (`pageInfo`, `meta`) | `repoId`/`hostId` on every row; `pageCursor`/`page` keyset paging (page 1 `cursor` seeds `viewer.changes`); `meta.serverTimeMs` offline `Checking` expiry math; `Cache-Control: no-store` (`viewer.snapshot`) |
| `OP-VIEW-03` `viewer.changes` | B | Schema + fixtures + Trace 4 (part 1 & part 2) validated | HMAC cursor bound to `(grantRevision, scopeDigest)`; split-batch continuation (`batchId`, `partIndex`) with `cursor: null` until final part; `inboxUpdates`/`inboxRemovals`/`healthDelta`; top-level `reset: true` on narrowing/expiry (`viewer.changes`) |
| `OP-VIEW-04` `work.list` | B | Schema + accepted/rejected fixtures (`PagedCollection<T>`, typed `filter`/`sort`, forbidden `offset`, `hostIds[]` cap, many-to-many links, `driveState`) | Scope-first filter evaluation inside `(grantRevision, scopeDigest)`; HMAC keyset cursor authenticating operation + `queryDigest` + `seekTuple` + `watermarkRevision`; grant-change check between page construction and reply emission; deterministic `workId` tie-breaker; `400 cursor-invalid` & `403 grant-changed` (`work.list`) |
| `OP-VIEW-05` `work.show` | B | Schema + fixtures (`threads[]`, [approval](fixtures/accepted/viewer-approval.json), [revision mismatch](fixtures/rejected/viewer-approval-mismatch.json)) | Verify redacted history, independent forge and Jig decisions, expiry and atomic Work/Merge dismissal with zero dispatchers. Single-work view omits hidden repos (`404 not-found`); surfaces `threads[]` for `OP-VIEW-08` discovery; `serverTimeMs` agreement (`work.show`) |
| `OP-VIEW-06` `feed.watch` | C | Schema (`watchRecord` with `complete` + `grantExpiresAtMs`) + CLI exit-code table | JSONL `--cursor-file` atomic update only on non-null cursor; `watch.reset` reload; `POST /mcp` tool schema parity (`feed.watch`) |
| `OP-VIEW-07` `feed.receipt.get` | B | Schema + fixtures | Unauthorized receipt returns `404 not-found` (no existence oracle); redacted summary (`feed.receipt.get`) |
| `OP-VIEW-08` `feed.thread.get` | B | Schema + fixtures | Thread visibility matches repository access control; carries `threadRevision` (`feed.thread.get`) |
| `OP-VIEW-09` `work.retry` | A | Schema + accepted/rejected fixtures | Enforces `work.read` and `work.operate` + `Origin`/`X-Jig-Csrf` + `expectedEvidenceRevision` + `idempotencyKey` (`work.retry`) |
| `OP-VIEW-10` `work.hold` | A | Schema + fixtures | Enforces `work.read` and `work.operate` + `Origin`/`X-Jig-Csrf` + `expectedEvidenceRevision` + durable hold persistence (`work.hold`) |
| `OP-VIEW-11` `work.release` | A | Schema + fixtures | Enforces `work.read` and `work.operate` + human principal (service tokens rejected `403 outside-scope`) + `Origin`/`X-Jig-Csrf` (`work.release`) |
| `OP-VIEW-12` `work.stop` | A | Schema + accepted/rejected fixtures (`scope: "hub"` rejected) | Enforces `work.read` and `work.operate` + `Origin`/`X-Jig-Csrf` + `scope` in `attempt | drive | stage` (with `stage` when `scope: "stage"`); emits `work.stopped` on host feeds and `work-stopped` on `lease.renew` (`work.stop`) |
| `OP-VIEW-13` `request.show` | B | Schema + fixtures | Request status lifecycle (`recorded`/`applied`/`superseded`/`rejected`/`expired`) (`request.show`) |
| `OP-VIEW-14` `browser.personal.write` | B | Catalog contract | Direct browser personal writes (`ADR-0019` / `ADR-0023`) remain client-attributed. Lose a response after send, check destination before any fresh decision and refuse automatic resend (`browser.personal.write`) |
| `OP-VIEW-15` `host.capacity` | B | Schema + accepted/rejected fixtures (shared vs personal `oneOf`, `metrics24h` bounds) | Post-grant computation of workload-derived counts (`usedSlots`, `availableSlots`, `activeAttemptCount`, `unresolvedEffectCount`, `metrics24h`) for non-`all` viewers; keyset paging + grant-change check before emission (`host.capacity`) |
| `OP-VIEW-16` `merge.wish` | D | Schema + accepted/rejected fixtures + catalog contract | Record a wish only from a person's own session with `work.merge`, at the head, base and revision shown. Refuse a protected change without its second look. End every wish of an earlier recovery epoch |
| `OP-VIEW-17` `merge.withdraw` | D | Schema + fixture + catalog contract | Order withdrawal against consumption in `merge.send` in one partition: exactly one of them wins, and a withdrawn wish never merges |
| `OP-VIEW-18` `merge.show` | D | Schema + fixtures + catalog contract | Compute button, switch and waiting reasons from the same evaluation that admits the merge. Leave out pull requests the grant does not cover |
| `OP-VIEW-19` `work.publication.decide` | A | Schema + signed host feed and recovered publisher integration | Bind the decision to one attempt and preview digest. Recheck the grant and decision before effect consumption and serialize against withdrawal. |
| `OP-VIEW-20` `work.publication.show` | B | Schema + browser integration | Show the prepared preview only within the human viewer's scope. A revoked or expired decision grants no push. |
| `OP-VIEW-21` `work.dispatch` | A | Schema + fixture + front/Hub integration | Enforce human browser session, `Origin`/`X-Jig-Csrf`, `work.read` and `work.operate`, repo scope, quarantine, holds, open blockers, `expectedEvidenceRevision` and keyed replay; produce one offer under double clicks or two tabs, also with GitHub read budget exhausted. |
| `OP-VIEW-22` `work.answer` | A | Schema + fixture + Hub integration | Enforce human browser session, `Origin`/`X-Jig-Csrf`, `work.read` and `work.operate`, repo scope, occurrence, digest, option and keyed replay; lift only the question's own hold; refuse after the issue changed or while the host is not verified. |

### Boundary 4: Hub and Dispatcher (`OP-HOST-01`..`OP-HOST-21`)

| Operation ID and kind | Risk | Design-time check | Implementation-time verification |
| --- | --- | --- | --- |
| `OP-HOST-01` `host.feed` | B | Schema + fixtures (`host.config.updated`) + Trace 1 validated | All 8 event kinds + `reset: true`; 30s long-poll release on stop/grant change; signed reply correlation |
| `OP-HOST-02` `host.ack` | B | Schema + fixtures + Trace 1 validated | Persistence-before-ack; piggybacked `ackedStreamSeq` parity; redelivery on missed ack deadline |
| `OP-HOST-03` `host.status` | C | Schema + fixtures (with `accountWalls` + config feedback) | Monotonic `hostSampleSeq` ordering; stale sample ignored safely |
| `OP-HOST-04` `work.claim` | A | Schema + fixtures + Traces 1 & 5 validated | Replay-before-freshness returns live `work.granted` (`replayed: true`), or `lease-expired`/`attempt-closed`; blocks during quarantine |
| `OP-HOST-05` `lease.renew` | A | Schema + accepted/rejected fixtures (aggregate 200 cap) | Aggregate `leases.length + ownerLeases.length` in `1..200`; Lean preservation across `work-stopped`, `grant-stale`, `incarnation-fenced`, `quarantine-active`, `lease-lost` |
| `OP-HOST-06` `lease.release` | A | Schema + fixtures (work & owner leases) + Trace 1 validated | Lean preservation: `exclusivityStillHeld: true` whenever any admitted effect remains unsettled |
| `OP-HOST-07` `work.result` | A | Schema + accepted/rejected fixtures (strict `resultKind`/`outcome` coupling, non-LLM, inverted window, parent, charge identity, billing class and check receipts) + Trace 1 validated | Enforces `proposal` ↔ `proposed` and `terminal` ↔ `completed | refused | failed | aborted` plus authenticated `(hostId, activeIncarnation, leaseId, attempt)` ownership under lock (preserving historical-result path for superseded attempts); captures per-model `usage.tokenBreakdown[]`, `appliedContextBundles[]`, `approvedConnectorIds[]`, `actorAttribution` and strictly advisory `learningSignals[]` |
| `OP-HOST-08` `world.read` | B | Schema + fixtures + [review cases](../hub-parity/README.md#review-cases) | Read-only snapshot consistency across review pages with `evidenceRevision` and `snapshotDigest` |
| `OP-HOST-09` `owner.lease.acquire` | A | Schema + fixtures | Enforces `ownerEligible: true` (`403 owner-ineligible`); monotonic `ownerGeneration` fencing |
| `OP-HOST-10` `duty.notice` | B | Catalog contract + `dutyOfferedEvent` | Owner-lease fenced notice duty; publication routed through `effect.*` with `ownerLeaseId`/`ownerGeneration` |
| `OP-HOST-11` `duty.labels` | B | Catalog contract + `dutyOfferedEvent` | Owner-lease fenced label projection; idempotent forge write via `effect.*` |
| `OP-HOST-12` `duty.board` | B | Catalog contract + `dutyOfferedEvent` | Owner-lease fenced board sync; tracker write via `effect.*` |
| `OP-HOST-13` `duty.steward` | B | Catalog contract + `dutyOfferedEvent` | Owner-lease fenced steward checks & steward-record submit path |
| `OP-HOST-14` `duty.reflection` | B | Catalog contract + `dutyOfferedEvent` | Owner-lease fenced reflection routing |
| `OP-HOST-15` `duty.epic-accept` | B | Catalog contract + `dutyOfferedEvent` | Owner-lease fenced epic acceptance checks |
| `OP-HOST-16` `duty.maintenance` | B | Catalog contract + `dutyOfferedEvent` | Check follow-up settlement, red-base and release-tag observations, the counted release re-run (one more `rerun-checks` per covered run, with release-wide scope for a `gates` answer and single-run, first-attempt, once-per-repository-and-run scope for a steward record, refusal of a steward record without passing history for every failed job or complete infrastructure failure evidence, `authorizedReruns` pinned to the run's observed attempt and admitted while `runAttempt <= authorizedReruns`, after a failed check, a cancelled check or the workflow's spent retries; refusal of a run with no authorization of its own release, a second reservation of a run by the same or another release, a re-run past its authorization and a stale owner generation, and the owner host's refusal before reservation of an attempt the run has moved past, with or without a counted authorization, parity case `release-rerun`), evaluation generations and admission for any host effect |
| `OP-HOST-17` `host.gc.candidates` | C | Schema + fixtures | Safe prune timestamps never include branches with active leases or held effects |
| `OP-HOST-18` `legacy.retired` | C | Catalog retirement entry | At cutover, verify retired routes, discovery ticks and offline `OwnerReleaseProof` are absent |
| `OP-HOST-19` `host.resync` | B | Schema + fixtures | Paged `host.resync` returns `completionCursor` only on `complete: true`; replaces expired feed cursor |
| `OP-HOST-20` `host.held-state` | A | Schema + fixtures + Trace 2 validated | Crash-recovery listing of active leases, pending reservations, and uncertain effects across prior incarnations |
| `OP-HOST-21` `work.decline` | B | Schema + accepted fixtures (`connector-unapproved`) | Explicit decline makes the offer unclaimable and re-offers work before expiry. A single host that declines for policy leaves the work waiting with the reason across repeated status samples and Hub restart (see `tools/packages/hub-decline.test.ts`). |

### Boundary 5: Plugin, Harness and Worker (`OP-WORK-01`..`OP-WORK-11`)

| Operation ID and kind | Risk | Design-time check | Implementation-time verification |
| --- | --- | --- | --- |
| `OP-WORK-01` `harness.handshake` | C | Schema + fixtures | Pinned binary direct exec (no shell/`PATH`); manifest/package digest mismatch exits `4`; zero non-protocol stdout |
| `OP-WORK-02` `pickup.execute` | C | Schema + fixtures + Trace 6 validated | Proposal-only `pickup.execute` (incl. batch `subjects[]`) omits `leaseId`; artifact digests & `relativePath` verified before `work.result` |
| `OP-WORK-03` `conflict.resolve` | C | Schema + accepted/rejected fixtures + Trace 1 validated | Proposal-only `conflict.resolve` omits `leaseId`, enforces `contextMounts[].readOnly: true` and `approvedConnectors[].readOnly: true`; returns per-model `usage.tokenBreakdown[]` |
| `OP-WORK-04` `review.respond` | C | Schema + accepted/rejected fixtures (`reviewReplyArtifactContent`, `workerSnapshotFile`) + Trace 7 validated + [review cases](../hub-parity/README.md#review-cases) | Uses `threadRevision` (never bare `revision`), supports `threadsInSnapshot` + `workerSnapshotFile` to stay within 64 KiB stdio cap; omits `leaseId`; validates summary-only and thread dispositions, bounded continuation and closed reply artifact schema |
| `OP-WORK-05` `ci.repair` | C | Schema + fixtures | Proposal-only `ci.repair` omits `leaseId`; verifies local check outcome and patch digest |
| `OP-WORK-06` `followup.execute` | C | Schema + fixtures | Proposal-only `followup.execute` omits `leaseId`; verifies settled arms evidence |
| `OP-WORK-07` `owner.duty` | C | Schema + fixtures | Proposal-only `owner.duty` (including `red-base-check`) omits `leaseId` |
| `OP-WORK-08` `worker.evidence.refresh` | C | Schema + fixtures | Refreshes snapshot or returns `worker.evidence.superseded` cleanly without leaking credentials |
| `OP-WORK-09` `local.unmanaged.run` | B | Catalog contract + authority registry check | Require one of the verified unmanaged proofs of `OP-ID-11`. Reject bare `404`, limited visibility and unverifiable mode before any local publication. On a confirmed managed target admit only the creation of one issue and its named relations; reject a label set by hand or outside the taxonomy, an assignee, another repository and every other request |
| `OP-WORK-10` `worker.cancel` | C | Schema + fixtures | Local `worker.cancel` stdio notice enforces `cleanupDeadlineAtMs` and clean subprocess termination on `work-stopped`/quarantine/outage |
| `OP-WORK-11` `merge.check` | D | Schema + accepted/rejected fixtures + catalog contract | Bind the verdict to head and base, refuse an answer without findings for `block` or `unsure`, and prove the worker holds neither a write credential nor the network |

### Boundary 6: Consequential Actions (`OP-EFF-01`..`OP-EFF-10`)

| Operation ID and kind | Risk | Design-time check | Implementation-time verification |
| --- | --- | --- | --- |
| `OP-EFF-01` `effect.reserve` | A | Schema + accepted/rejected fixtures (`pr-open`, `pr-ready`, `assign`, `git.push` new-branch `expectedHeadSha: null`, `rerun-checks` on a pull request and on a releasing commit without `prNumber`, `rerun-checks` without a run or with no authorized re-run, `expectedNewHeadSha`, `bindingAuthorityGeneration`, review page `reviewAssignment`, unchained page, page on a non-review launch) + Traces 1, 6, 7 validated | Typed `target` per `effectKind` with `bindingAuthorityGeneration`; optional `ownerLeaseId`/`ownerGeneration`; reserve refusal omits `reservationId`; parallel-safe with `work.result` (`proposal`); review page admission from the Hub's retained inventory, recomputed `assignmentDigest` and the attempt's settled predecessor launch, never from a continuation |
| `OP-EFF-02` `effect.consume` | A | Schema + accepted/rejected fixtures + Traces 1, 6, 7 validated | Single-writer partition validates & decides before fenced recovery-log append; checks durable proposal `(attempt, patchDigest)`, `ownerLeaseId`/`ownerGeneration`, `currentIncarnation`, pending invalidation obligation and review page admission (one consumed launch per page); replay returns `409 already-consumed`; a still-`reserved` reservation at or past its `expiresAtMs` returns `409 reservation-expired` |
| `OP-EFF-03` `effect.status` | A | Schema + fixtures + Trace 2 validated | Lookup by `reservationId` or `idempotencyKey`; read-only; returns exact state (including `settled`) and `exclusivityHeld` |
| `OP-EFF-04` `effect.reconcile` | A | Schema + accepted/rejected fixtures (`launch-exited`, review page `reviewPageResult` recorded and malformed, plain-read rejection) + Traces 1–3, 6, 7 validated | 3 host resolutions (`confirmed-applied` with typed `appliedProof` including `launch-exited` (recording `reviewPageResult` only against a matching page assignment and exit code zero) & `observedCommitSha === expectedNewHeadSha`, `definite-refusal` with typed `refusalProof`, `confirmed-absent` with strict evidence); rejects `operator-resolved` on `/v1/*`; Lean/Quint single-use & exclusivity theorems |
| `OP-EFF-05` `merge.delegate` | A | Schema (`prMergeTarget`, `pr-merge-applied`) + `ADR-0030` | Delegated merge verifies certified head/base SHA, policy, no exclusions, and `effect.escalate` (`post-merge-mismatch`) on post-merge discrepancy |
| `OP-EFF-06` `authority.transfer` | A | Catalog contract + authority generation checks | Fenced authority transfer increments `authorityGeneration` and rejects prior-generation requests with `409 stale-generation` |
| `OP-EFF-07` `grant.propagate` | A | Catalog contract | Quint concurrency model required. Directory closure gates new requests; work-partition commit orders consume vs disable; already-admitted effect preserves exclusivity until settled |
| `OP-EFF-08` `effect.abandon` | A | Schema + fixtures | Conditional abandon fails with `409 already-consumed` if `effect.consume` committed first; cleanly frees reservation otherwise |
| `OP-EFF-09` `effect.escalate` | A | Schema + fixtures + Trace 3 validated | Keeps `exclusivityHeld: true`, raises Inbox item, awaits a later `confirmed-applied` proof of the exact write, a `runtime-fence` of the launch, or Admin CLI `admin.effect.resolve` (`operator-resolved`) |
| `OP-EFF-10` `merge.send` | D | Schema + integration tests | One repository flight, durable one-use consumption against the pinned comparison; read-back only after unknown handoff |

### Boundary 7: Extensions (`OP-EXT-01`..`OP-EXT-19`)

| Operation ID and kind | Risk | Design-time check | Implementation-time verification |
| --- | --- | --- | --- |
| `OP-EXT-01` `chat.slack.notify` | D | Catalog deferred-scope entry | Slack notification formatting and outbound redaction/budget tests (`ADR-0021`) |
| `OP-EXT-02` `chat.slack.action` | D | Catalog deferred-scope entry | `ADR-0022` Socket Mode bridge routes decisions through signed hub requests with `idempotencyKey` |
| `OP-EXT-03` `outbound.webhook.deliver` | D | Catalog deferred-scope entry | Commit pending delivery with the source change. Require receiver deduplication by delivery ID across response loss and restore |
| `OP-EXT-04` `outbound.webhook.callback` | D | Catalog deferred-scope entry | Reject stale callback progress and duplicate settlement, recheck source evidence before dependent work |
| `OP-EXT-05` `slot.pool.acquire` | D | Catalog deferred-scope entry | Reserve capacity once per key, reject overcommit and forbid launch on reservation alone |
| `OP-EXT-06` `slot.pool.start` | D | Catalog deferred-scope entry | Keep uncertain starts charged across lease expiry. A lost reply requires synchronization, never a second start |
| `OP-EXT-07` `slot.pool.renew-end-sync` | D | Catalog deferred-scope entry | Preserve uncertain starts on inventory replacement and require proven exit before release |
| `OP-EXT-08` `auth.login.start` | D | Catalog deferred-scope entry | Bind expiring login state to a fresh challenge. No session on login start |
| `OP-EXT-09` `auth.login.callback` | D | Catalog deferred-scope entry | Consume the challenge before exchange. Reject callback replay, including after a lost reply |
| `OP-EXT-10` `auth.session.manage` | D | Catalog deferred-scope entry | Verify read-only identity lookup, repeated logout and host revocation through `OP-EFF-07` |
| `OP-EXT-11` `auth.self-enroll` | D | Catalog deferred-scope entry | Recheck live permissions and caps on single-use redemption through `OP-ID-05`. Exclude owner privileges |
| `OP-EXT-12` `inbox.post` | D | Catalog deferred-scope entry | Deduplicate context messages by sender and key. Never treat context as authority or a decision |
| `OP-EXT-13` `inbox.list` | D | Catalog deferred-scope entry | Enforce recipient visibility and sanitize untrusted context on every read |
| `OP-EXT-14` `analytics.export` | D | Catalog deferred-scope entry | Pin revisions across export pages. Cancel on grant narrowing, withdrawal or correction |
| `OP-EXT-15` `teams.hierarchy` | D | Catalog deferred-scope entry (teams hierarchy) | Deferred past cutover (acyclic teams graph/cycle rejection, read-only manager `teamSubtree ∩ readRepositories`, point-in-time attribution, `IdP`/`SCIM`/GitHub Teams sync) |
| `OP-EXT-16` `scaffolding.bundles` | D | Schema cutover hooks + accepted/rejected fixtures + catalog contract | Deferred past cutover (pinned scaffolding bundle fetch/digest verification outside target git worktree, local host-approval connector table, OpenCode 2.x/Claude Code/Codex adapter translation without shadowing Jig skills or `policies`, [prompt-cache prefix](../../GLOSSARY.md#prompt-cache-prefix) validation) |
| `OP-EXT-17` `learnings.loop` | D | Schema cutover hook (`learningSignals[]`) + accepted/rejected fixtures + catalog contract | Deferred past cutover (cross-repo aggregation of `learningSignals[]`, review dispositions and per-model token/cache metrics into human-reviewed tracker issues or draft pull requests; verify zero automatic policy/pin mutation) |
| `OP-EXT-18` `host.config.manage` | D | Schema cutover hooks (`fleet.admin` capability + `host.status` config feedback fields + `host.config.updated` feed event) + accepted/rejected fixtures + catalog contract | Deferred past cutover (strict YAML parsing rejecting duplicate keys/anchors/unsafe tags/sovereign keys, signed per-host readback `POST /v1/config/get`, atomic monotonic `configRevision > appliedConfigRevision` check, dual-side host validation & last-known-good retention, immutable audit log, two-file separation) |
| `OP-EXT-19` `host.ownership.reassign` | D | Schema cutover hook (`fleet.admin` capability) + catalog contract | Deferred past cutover (atomic host kind/owner/team reassignment, audit entry, full visible-host/team set in `scopeDigest`, `OP-EFF-07` propagation + in-flight reply fence & `scopeInvalidation` for both prior and new owners/teams with zero re-enrollment) |

---

## 4. Unverified design-time assumptions (tracked for Stage 3 / implementation)

1. **Clock-skew bound (±30 seconds):** Assumes network-time-synchronized hosts and hub nodes; implementation soak tests must measure observed skew before tightening.
2. **Minimum 6-minute restore quarantine:** Assumes all in-flight host leases (5 minutes) plus the 60-second drain margin expire before quarantine closes; if lease duration becomes configurable, quarantine minimum must remain strictly `>= maxLeaseDurationMs + drainMarginMs`.
3. **Single-writer local journal durability:** `local-burn-attestation` relies on `fsync` + directory sync on the host's local filesystem and single-process lock enforcement; implementation tests must verify rollback/crash behavior on both Linux and macOS filesystems.
4. **Bounded split-batch buffering in browser/CLI viewers:** Assumes a single atomic viewer state change fits within reasonable split-batch part counts (default cap 20 parts / 4,000 rows before falling back to coarse `reset: true`).
5. **External source revision semantics:** Some third-party trackers expose opaque timestamps or update counters rather than dense integers; connector adapters must map them deterministically to monotonic `sourceRevision` integers while letting the hub own authoritative `evidenceRevision`.
