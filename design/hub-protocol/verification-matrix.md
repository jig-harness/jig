# Hosted Hub Protocol — Verification Matrix

This matrix maps every cataloged operation (`OP-ID-01` through `OP-EXT-17`,
92 operations total) to its risk class and verification obligations under
[hub-verification.md](../hub-verification.md). It distinguishes **design-time**
checks (executed in this repository now via
`tools/design/verify-hub-protocol.ts`) from **implementation-time** checks
(executed as `packages/protocol`, hub services and client adapters are built).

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
3. **Single-use admission, settlement & incarnation fencing (`OP-EFF-01`..`09`, `OP-ID-05`):**
   - `effect.consume` (`OP-EFF-02`) admits at most one `invocationId` per reservation and never reissues usable admission on replay.
   - `effect.reconcile` (`OP-EFF-04`) accepts `confirmed-absent` only with a pre-handoff `local-burn-attestation`, a `launch` `runtime-fence`, or a `destination-fenced-guarantee`—never a bare point-in-time read or self-asserted restart after external handoff.
   - `operator-resolved` is unreachable from any `/v1/*` host route and only transitions state through the Server Admin CLI ledger (`admin.effect.resolve`).
   - `host.hello` (`OP-ID-05`) advancing `incarnation` atomically fences the prior incarnation so all later requests bearing the fenced incarnation fail with `409 incarnation-fenced`.
4. **Restore fence & monotonic client epoch (`OP-ID-01`, `OP-ID-05`, `OP-EFF-02`):**
   - No new grant or effect admission occurs while the durable exclusive restore fence is active or before all six restore-open conditions hold.
   - Clients persist `highestVerifiedRecoveryEpoch` and reject any signed reply claiming a lower `recoveryEpoch`.

### Required Quint fault-injection scenarios

1. **Delayed destination commit after point-in-time absence read:** A host crashes after starting `git push`; a point-in-time read shows the old head SHA, yet the in-flight push lands 20 seconds later. Model must prove `confirmed-absent` is blocked and exclusivity stays held until `effect.escalate` + Admin CLI `operator-resolved`.
2. **Source update lost between repo and work partitions:** Webhook intake commits to the repo partition and crashes before notifying the work partition; model must prove pending invalidation obligation blocks stale `work.claim` and `effect.consume` until replayed.
3. **Restore opening with incomplete fence:** Restore process crashes mid-replay or attempts to open before external epoch advance, 6-minute quarantine, or source-binding verification; model must prove all new admissions fail closed with `quarantine-active` or `recovery-paused`.
4. **Concurrent `effect.consume` vs grant revocation (`OP-EFF-02` vs `OP-EFF-07`):** Model must prove work-partition serialization produces either a clean `grant-stale` refusal or a single admitted effect whose exclusivity remains held until settled.
5. **Parallel `work.result` (`proposal`) vs `effect.reserve` / `effect.consume`:** Model must prove `effect.consume` never admits `git.push` without a matching durable proposal `(attempt, patchDigest)`.

### Required raw HTTP & `RFC 9421` hostile-input vectors

1. Duplicate `Signature`, `Signature-Input`, `Content-Digest`, `X-Jig-Instance-Id`, `X-Jig-Credential-Id`, `X-Jig-Incarnation`, `X-Jig-Authority-Generation`, or `X-Jig-Recovery-Epoch` headers → `400 invalid-request`.
2. Nonce replay at `expiresSec + 29s` (within skew window) → `401 nonce-reused`; clock skew at `+31s` / `-31s` → `401 signature-expired`.
3. Signed reply correlation mismatch (wrong `X-Jig-Request-Nonce`, `X-Jig-Challenge`, `X-Jig-Op`, `X-Jig-Version`, `X-Jig-Instance-Id`, or regressed `X-Jig-Recovery-Epoch`) → client rejects reply and ignores `retryMs`.
4. Browser `POST` on `feed` or `auth` missing `Origin` or `X-Jig-Csrf` (including trusted-front deployments) → `403 csrf-failed`.
5. `RFC 8941` Structured Fields syntax smuggling (unquoted inner-list tokens, oversized parameters, trailing garbage) → `400 invalid-request`.

---

## 3. Operation-by-operation verification matrix (92 operations)

### Boundary 1: Identity, Epoch, Enrollment and Token Lifecycle (`OP-ID-01`..`OP-ID-13`)

| Operation ID | Risk | Design-time check | Implementation-time verification |
| --- | --- | --- | --- |
| `OP-ID-01` | A | Schema + accepted/rejected fixtures + Trace 5 validated | Quint restore/epoch model; Lean monotonic client epoch; raw HTTP bounded-lane rate-limit & signed challenge correlation |
| `OP-ID-02` | B | Schema + accepted fixtures | Hostile key-format/rate-limit tests; approval expiry replay |
| `OP-ID-03` | B | Schema + accepted fixtures | Poll backoff and denied/expired terminal-state tests |
| `OP-ID-04` | A | Schema + accepted fixtures | Dual-fingerprint mismatch refusal; single-use `JoinGrant` replay rejection; `409 host-conflict` |
| `OP-ID-05` | A | Schema + fixtures + Trace 2 validated | Lean/Quint atomic incarnation fencing (`previousIncarnation` → `409 incarnation-fenced`); manifest digest `426` test |
| `OP-ID-06` | A | Schema + fixtures | Key-rotation grace window; revoked credential rejection; idempotent refresh replay |
| `OP-ID-07` | A | Schema + fixtures + Trace 5 validated | Signed current-epoch retry within 24h returns `alreadyRevoked: true`; other `/v1/*` routes return `401 credential-revoked` |
| `OP-ID-08` | B | Schema + fixtures | `defaultBranchSha` + `policyDigest` canonical `RFC 8785` parity; `repo.default-branch-moved` trigger test |
| `OP-ID-09` | C | Schema + fixtures | Unauthenticated health reflects `ok`/`quarantine`/`degraded`/`paused` without leaking secrets |
| `OP-ID-10` | B | Schema + accepted/rejected fixtures (`contextBundles[]` pin checks) | `defaultBranchSha`, `policyDigest` canonical `RFC 8785` parity, immutable `contextBundles[]` pin & logical `requiredConnectors[]` checks |
| `OP-ID-11` | A | Catalog contract + authority registry rules | Unmanaged `<org>/.jig-hub-authority` `404` proof-of-absence vs managed `403 authority-unverified` fail-closed tests |
| `OP-ID-12` | A | Catalog contract + Admin CLI separation | Verify Admin CLI commands never bind to `/v1/*`, `/feed/*`, or `/webhooks/*` listeners |
| `OP-ID-13` | A | Schema + fixtures | Token class enforcement (`service-read` barred from `work.operate` and human-only `work.release`); immediate revocation (`401 token-revoked`) |

### Boundary 2: Source Systems and Hub (`OP-SRC-01`..`OP-SRC-08`)

| Operation ID | Risk | Design-time check | Implementation-time verification |
| --- | --- | --- | --- |
| `OP-SRC-01` | A | Catalog contract + webhook signature rules | Raw-byte `X-Hub-Signature-256` verification; atomic repo+invalidation commit; crash-before-work-notify replay; redelivery resumes obligation |
| `OP-SRC-02` | A | Catalog contract + webhook signature rules | Raw-byte `Linear-Signature` + `Linear-Timestamp` skew check; atomic repo+invalidation commit; redelivery idempotency |
| `OP-SRC-03` | B | Schema + tri-state accepted/rejected fixtures | `sourceRevision` vs hub `evidenceRevision` monotonicity; canonical `(sourceInstanceId, scope, factFamilies)` grant recheck at commit; `actorAttribution` capture |
| `OP-SRC-04` | B | Schema + accepted/rejected fixtures | Batch limit (50); unverified connector facts treated as hints until trusted reads confirm readiness/merge; `actorAttribution` capture |
| `OP-SRC-05` | B | Schema + accepted fixtures | Batch limit (100); `sourceRevision` staleness ignore count; check-state projection |
| `OP-SRC-06` | B | Catalog contract | Outbound budget & circuit-breaker tests (`ADR-0021`); trusted read confirmation for merge readiness and deletion |
| `OP-SRC-07` | B | Catalog contract | Outbound budget & circuit-breaker tests (`ADR-0021`); authoritative tracker reconciliation |
| `OP-SRC-08` | A | Schema + fixtures | Hub-issued `scanBoundaryId` expiry (`409 scan-boundary-expired`); deletion requires consistent snapshot + individual source confirmation |

### Boundary 3: Dashboard, CLI and MCP (`OP-VIEW-01`..`OP-VIEW-14`)

| Operation ID | Risk | Design-time check | Implementation-time verification |
| --- | --- | --- | --- |
| `OP-VIEW-01` | B | Schema + fixtures + Trace 4 validated | Closed `capabilities[]` enforcement; `scopeDigest` determinism; `csrfToken` issuance for browser clients |
| `OP-VIEW-02` | B | Schema + fixtures | `repoId`/`hostId` on every row; `serverTimeMs` offline `Checking` expiry math; `Cache-Control: no-store` |
| `OP-VIEW-03` | B | Schema + fixtures + Trace 4 validated | HMAC cursor bound to `(grantRevision, scopeDigest)`; split-batch `cursor: null` until final part; coarse `reset: true` on narrowing/expiry |
| `OP-VIEW-04` | B | Schema + fixtures | Cursor pagination; scope filtering by effective viewer grant |
| `OP-VIEW-05` | B | Schema + fixtures | Single-work view omits hidden repos (`404 not-found`); `serverTimeMs` agreement |
| `OP-VIEW-06` | B | Schema + fixtures | Unauthorized receipt returns `404 not-found` (no existence oracle); redacted summary |
| `OP-VIEW-07` | B | Schema + fixtures | Thread visibility matches repository access control; carries `threadRevision` |
| `OP-VIEW-08` | B | Catalog contract | Direct browser personal writes (`ADR-0019` / `ADR-0023`) remain client-signed/client-attributed outside hub write authority |
| `OP-VIEW-09` | A | Schema + accepted/rejected fixtures | Enforces `work.operate` + `Origin`/`X-Jig-Csrf` + `expectedEvidenceRevision` + `idempotencyKey` |
| `OP-VIEW-10` | A | Schema + fixtures | Enforces `work.operate` + `Origin`/`X-Jig-Csrf` + `expectedEvidenceRevision` + durable hold persistence |
| `OP-VIEW-11` | A | Schema + fixtures | Enforces `work.operate` + human principal (service tokens rejected `403 outside-scope`) + `Origin`/`X-Jig-Csrf` |
| `OP-VIEW-12` | A | Schema + accepted/rejected fixtures | Enforces `work.operate` + `Origin`/`X-Jig-Csrf`; emits `work.stopped` on host feeds and `work-stopped` on `lease.renew` |
| `OP-VIEW-13` | B | Schema + fixtures | Request status lifecycle (`recorded`/`applied`/`superseded`/`rejected`/`expired`) |
| `OP-VIEW-14` | C | Schema (`watchRecord`) + CLI exit-code table | JSONL `--cursor-file` atomic update only on non-null cursor; `watch.reset` reload; `POST /mcp` tool schema parity |

### Boundary 4: Hub and Dispatcher (`OP-HOST-01`..`OP-HOST-21`)

| Operation ID | Risk | Design-time check | Implementation-time verification |
| --- | --- | --- | --- |
| `OP-HOST-01` | B | Schema + fixtures + Trace 1 validated | All 7 event kinds + `reset: true`; 30s long-poll release on stop/grant change; signed reply correlation |
| `OP-HOST-02` | B | Schema + fixtures + Trace 1 validated | Persistence-before-ack; piggybacked `ackedStreamSeq` parity; redelivery on missed ack deadline |
| `OP-HOST-03` | C | Schema + fixtures (with `accountWalls`) | Monotonic `hostSampleSeq` ordering; stale sample ignored safely |
| `OP-HOST-04` | A | Schema + fixtures + Traces 1 & 5 validated | Replay-before-freshness returns live `work.granted` (`replayed: true`), or `lease-expired`/`attempt-closed`; blocks during quarantine |
| `OP-HOST-05` | A | Schema + fixtures | Batch limit 200; Lean preservation across `work-stopped`, `incarnation-fenced`, `quarantine-active`, `lease-lost` |
| `OP-HOST-06` | A | Schema + fixtures + Trace 1 validated | Lean preservation: `exclusivityStillHeld: true` whenever any admitted effect remains unsettled |
| `OP-HOST-07` | A | Schema + accepted/rejected fixtures + Trace 1 validated | `proposal` binds `(attempt, patchDigest)` without closing attempt; `terminal` closes attempt only if no unsettled effect; captures per-model `usage.tokenBreakdown[]` (tri-state & `endedAtMs >= startedAtMs`), `appliedContextBundles[]`, `approvedConnectorIds[]`, `actorAttribution` and strictly advisory `learningSignals[]` |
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
| `OP-WORK-02` | C | Schema + fixtures | Proposal-only `pickup.execute` omits `leaseId`; artifact digests verified before `work.result` |
| `OP-WORK-03` | C | Schema + accepted/rejected fixtures + Trace 1 validated | Proposal-only `conflict.resolve` omits `leaseId`, enforces `contextMounts[].readOnly: true` and host-brokered `approvedConnectors[]`; returns per-model `usage.tokenBreakdown[]` |
| `OP-WORK-04` | C | Schema + accepted/rejected fixtures | Uses `threadRevision` (never bare `revision`); omits `leaseId`; validates thread dispositions |
| `OP-WORK-05` | C | Schema + fixtures | Proposal-only `ci.repair` omits `leaseId`; verifies local check outcome and patch digest |
| `OP-WORK-06` | C | Schema + fixtures | Proposal-only `followup.execute` omits `leaseId`; verifies settled arms evidence |
| `OP-WORK-07` | C | Schema + fixtures | Proposal-only `owner.duty` (including `red-base-check`) omits `leaseId` |
| `OP-WORK-08` | C | Schema + fixtures | Refreshes snapshot or returns `worker.evidence.superseded` cleanly without leaking credentials |
| `OP-WORK-09` | B | Catalog contract + authority registry check | Unmanaged local mode verifies `<org>/.jig-hub-authority` `404` absence before permitting local writes |
| `OP-WORK-10` | C | Schema + fixtures | Local `worker.cancel` stdio notice enforces `cleanupDeadlineAtMs` and clean subprocess termination on `work-stopped`/quarantine/outage |

### Boundary 6: Consequential Actions (`OP-EFF-01`..`OP-EFF-09`)

| Operation ID | Risk | Design-time check | Implementation-time verification |
| --- | --- | --- | --- |
| `OP-EFF-01` | A | Schema + accepted/rejected fixtures + Trace 1 validated | Typed `target` per `effectKind`; optional `ownerLeaseId`/`ownerGeneration`; reserve refusal omits `reservationId`; parallel-safe with `work.result` (`proposal`) |
| `OP-EFF-02` | A | Schema + accepted/rejected fixtures + Trace 1 validated | Single-writer partition validates & decides before recovery-log append; checks durable proposal `(attempt, patchDigest)`, `ownerLeaseId`/`ownerGeneration`, and pending invalidation obligation; replay returns `409 already-consumed` |
| `OP-EFF-03` | A | Schema + fixtures + Trace 2 validated | Lookup by `reservationId` or `idempotencyKey`; read-only; returns exact state and `exclusivityHeld` |
| `OP-EFF-04` | A | Schema + accepted/rejected fixtures + Traces 1–3 validated | 3 host resolutions (`confirmed-applied` with typed `appliedProof`, `definite-refusal` with typed `refusalProof`, `confirmed-absent` with strict evidence); rejects `operator-resolved` on `/v1/*`; Lean/Quint single-use & exclusivity theorems |
| `OP-EFF-05` | A | Schema (`prMergeTarget`, `pr-merge-applied`) + `ADR-0030` | Delegated merge verifies certified head/base SHA, policy, no exclusions, and `effect.escalate` (`post-merge-mismatch`) on post-merge discrepancy |
| `OP-EFF-06` | A | Catalog contract + authority generation checks | Fenced authority transfer increments `authorityGeneration` and rejects prior-generation requests with `409 stale-generation` |
| `OP-EFF-07` | A | Catalog contract + Quint concurrency model | Directory closure gates new requests; work-partition commit orders consume vs disable; already-admitted effect preserves exclusivity until settled |
| `OP-EFF-08` | A | Schema + fixtures | Conditional abandon fails with `409 already-consumed` if `effect.consume` committed first; cleanly frees reservation otherwise |
| `OP-EFF-09` | A | Schema + fixtures + Trace 3 validated | Keeps `exclusivityHeld: true`, raises Inbox item, awaits Admin CLI `admin.effect.resolve` (`operator-resolved`) |

### Boundary 7: Extensions (`OP-EXT-01`..`OP-EXT-17`)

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

---

## 4. Unverified design-time assumptions (tracked for Stage 3 / implementation)

1. **Clock-skew bound (±30 seconds):** Assumes network-time-synchronized hosts and hub nodes; implementation soak tests must measure observed skew before tightening.
2. **Minimum 6-minute restore quarantine:** Assumes all in-flight host leases (120 seconds) plus drain margin expire before quarantine closes; if lease duration becomes configurable, quarantine minimum must remain strictly `>= 3 × maxLeaseDurationMs`.
3. **Single-writer local journal durability:** `local-burn-attestation` relies on `fsync` + directory sync on the host's local filesystem and single-process lock enforcement; implementation tests must verify rollback/crash behavior on both Linux and macOS filesystems.
4. **Bounded split-batch buffering in browser/CLI viewers:** Assumes a single atomic viewer state change fits within reasonable split-batch part counts (default cap 20 parts / 4,000 rows before falling back to coarse `reset: true`).
5. **External source revision semantics:** Some third-party trackers expose opaque timestamps or update counters rather than dense integers; connector adapters must map them deterministically to monotonic `sourceRevision` integers while letting the hub own authoritative `evidenceRevision`.
