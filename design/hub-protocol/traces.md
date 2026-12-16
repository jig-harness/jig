# Annotated protocol transition traces

Each trace below walks step by step through an end-to-end scenario under the
Stage 2 protocol rules (`D1`–`D6`), recording the exact Layer 1/2/3 fields,
sender and receiver knowledge, durable commit points, allowed effects and
lost-reply recovery paths.

## Trace 1: Full end-to-end conflict repair (`m1`–`m11` plus all intermediate exchanges and post-refusal cleanup)

Pull request `p7` in `sample/widgets` (`forgeId: "f1"`, `repoId: "repo3"`,
linked to tracker issue `i9` in namespace `linear:eng`) suffers a base-branch
conflict (`B` → `C`), is retried by an operator, claimed by dispatcher `h3`
(`incarnation: "boot6"`, `grantRevision: 9`), repaired by an isolated worker,
and refused at push admission when a person pushes first.

### Phase A: Source intake, base-move invalidation and viewer update

1. **Step 1 (`m1`, `OP-SRC-05` — `tracker.observed`):** Private integration
   runtime submits issue `i9` update on `POST /v1/intake/tracker` with Layer 1
   `RFC 9421` headers (`X-Jig-Instance-Id: "hub-prod-1"`,
   `X-Jig-Credential-Id: "cred-int-1"`, `X-Jig-Incarnation: "int-boot2"`,
   `X-Jig-Authority-Generation: 4`, `X-Jig-Recovery-Epoch: 2`).
   - *Payload:* `trackerInstanceId: "lin-1"`, `trackerNamespace: "linear:eng"`,
     `issueId: "i9"`, `evidenceRevision: 12`, `state: "open"`, `priority: 1`,
     `assignee: null` (confirmed unassigned), `sourceUpdatedAtMs: 1797415190000`,
     `observedAtMs: 1797415200000`.
   - *Durable commit:* Hub verifies `RFC 9421` signature + unused nonce, checks
     `integration` namespace grant, commits `i9` at `evidenceRevision: 12` in
     tracker partition, returns hub-signed `200`.
   - *Allowed effect:* Display/priority update; triggers hub evaluation only.
2. **Step 2 (`OP-SRC-01` + `OP-SRC-03` — Base moves `B` → `C`):** GitHub
   delivers base-branch push webhook on `POST /webhooks/github` (`HMAC` verified
   before parse). Hub commits delivery durably, immediately invalidates `p7`'s
   merge readiness comparison against `B`, removes `p7`'s Merge command/rank
   (emitting a `Checking` state), advances `p7` to `evidenceRevision: 81`,
   bumps `workId: "w7"` to `evaluationGeneration: 75`, and issues one governed
   `source.github.read` (`OP-SRC-03`) confirming conflict (`headSha: aaaa...`,
   `baseSha: cccc...`, `mergeability: "conflicting"`).
3. **Step 3 (`m2`, `OP-HOST-01` + `OP-HOST-02` — `pr.changed` and `host.ack`):**
   Dispatcher `h3` is holding `POST /v1/feed` (`fromCursor: "hCur1"`). Hub
   responds immediately with hub-signed `host.batch` (`streamSeq: 901`,
   `cursor: "hCur2"`) containing `m2` (`kind: "pr.changed"`, `v: 1`,
   `payload: { forgeId: "f1", repoId: "repo3", pullId: "p7", evidenceRevision: 81, fields: ["base", "mergeability"] }`).
   - *Durable commit on host:* `h3` fsyncs pending target `(p7, 81)` to local
     journal **before** sending `OP-HOST-02` (`POST /v1/ack` with
     `ackCursor: "hCur2"`, `ackStreamSeq: 901`, or piggybacking `ackCursor` on
     its immediately reopened `/v1/feed` poll within 10s).
   - *Lost-reply recovery:* If `host.batch` reply is lost in transit, `h3`
     reconnects with `fromCursor: "hCur1"` and receives `m2` unchanged; `h3`
     deduplicates by `(instanceId, "hub", "pr.changed", "m2")`.
4. **Step 4 (`m3`, `OP-VIEW-03` — `viewer.batch` to phone):** Phone resumes
   `POST /feed/changes` (`fromCursor: "vBk"`, viewer `grantRevision: 5`). Hub
   responds with `m3` (`kind: "viewer.batch"`, `v: 1`, `payload: { fromCursor: "vBk", cursor: "vQm", streamSeq: 205, grantRevision: 5, grantExpiresAtMs: 1797418800000, updates: [{ view: "work", rowId: "row7", pullId: "p7", issueId: "i9", status: "conflict", evidenceRevision: 42 }], removals: [{ view: "merge", rowId: "row7" }] }`).
   - *Phone knowledge & atomic render:* Phone verifies `grantRevision >= lastSeen`
     and `now < grantExpiresAtMs`, clears stale merge button, updates Work and
     removes the Merge row together, then saves `cursor: "vQm"`.

### Phase B: Operator retry, evaluation, host status, offer and claim

5. **Step 5 (`m4`, `OP-VIEW-09` — `work.retry` → `request.recorded`):**
   Previous conflict attempt 1 failed without pushing. Operator runs
   `jig hub work retry w7 --expected-revision 42 --key retry-w7-r42 --json` on
   `POST /feed/requests/retry` (`feed` listener, short-lived scoped CLI token).
   - *Durable commit:* Hub checks current caller access, verifies
     `idempotencyKey: "retry-w7-r42"` is new, checks `w7.evidenceRevision === 42`
     and retry budget remaining, appends write-ahead recovery log entry, commits
     durable `requestId: "r9"` (`requestRevision: 1`) and increments
     `w7.evaluationGeneration` to `76` in one work-partition transaction.
   - *Reply (`m4`):* `kind: "request.recorded"`, `replyTo: <reqId>`,
     `payload: { requestId: "r9", requestRevision: 1, workId: "w7", expectedEvidenceRevision: 42, recordedAtMs: 1797415210000, grantRevision: 5, grantExpiresAtMs: 1797418800000 }`.
   - *Lost-reply recovery:* Repeating the identical request from CLI, browser or
     MCP as the same caller returns `r9` even if `w7` later moves to revision 43.
     Changing `expectedEvidenceRevision` under `retry-w7-r42` fails with
     `409 key-reused`. Revoking caller access fails even `OP-VIEW-13` lookup.
6. **Step 6 (`m5`, `OP-HOST-03` — `host.status`):** Dispatcher `h3` sends
   `POST /v1/status` (Layer 1 carries `X-Jig-Incarnation: "boot6"`, omitted from
   body per `D1`) with `payload: { hostSampleSeq: 18, freeSlots: 1, running: [], observedAtMs: 1797415215000 }`.
   - *Durable commit:* Hub stores sample 18 (replacing earlier samples for
     `(h3, boot6)`) and sees `freeSlots: 1`.
7. **Step 7 (`OP-HOST-01` — Hub evaluates `evaluationGeneration: 76` and pushes `work.offered`):**
   Hub deterministic evaluator reads inputs at `evaluationGeneration: 76` (with
   no active stop, policy verified, conflict repair prioritized ahead of checks
   and reviews), commits atomically guarded by `evaluationGeneration === 76 && pending === true`,
   generates `offerId: "o4"` bound to `(w7, 76, h3, boot6, grantRevision: 9, offerExpiresAtMs: 1797415276000)`
   and pushes `work.offered` on `h3`'s held `POST /v1/feed` (`streamSeq: 902`).
   - *Host pre-claim checks:* `h3` verifies `OP-WORK-01` harness+plugin digest
     against signed release manifest, checks local policy/routing/provider
     availability and reserves 1 local capacity slot.
8. **Step 8 (`m6` → `m7`, `OP-HOST-04` — `work.claim` → `work.granted`):**
   `h3` sends `m6` (`kind: "work.claim"`, `POST /v1/work/claim`, Layer 1
   `RFC 9421` + `X-Jig-Authority-Generation: 4` + `X-Jig-Recovery-Epoch: 2`,
   `payload: { idempotencyKey: "claim-w7-o4", workId: "w7", offerId: "o4", evaluationGeneration: 76, expectedEvidenceRevision: 42, grantRevision: 9 }`).
   - *Durable commit:* Hub appends write-ahead recovery log, verifies `o4` live
     for `(h3, boot6)`, `grantRevision: 9` enabled in work partition,
     `evaluationGeneration === 76`, `evidenceRevision === 42`, and branch
     exclusivity free; creates `attempt: 2`, `leaseId: "a1b2c3d4e5f60718293a4b5c6d7e8f90"`,
     `snapshotId: "s8"`, `expiresAtMs: 1797415560000`.
   - *Reply (`m7`):* `kind: "work.granted"`, `replyTo: "m6"`, binding grant terms
     (`workId`, `attempt: 2`, `evidenceRevision: 42`, `snapshotId: "s8"`,
     `hostId: "h3"`, `incarnation: "boot6"`, `grantRevision: 9`,
     `authorityGeneration: 4`, `leaseId`, `expiresAtMs`).
   - *Idempotent replay (`D3`):* If `m7` is lost, `h3` retries `m6` with the
     same `idempotencyKey: "claim-w7-o4"` and a fresh `RFC 9421` nonce; while
     `leaseId` is still live, hub returns the **exact same `work.granted`**
     (`attempt: 2`, same `leaseId`).

### Phase C: Launch admission, isolated worker execution and parallel result/push reserve

9. **Step 9 (`OP-EFF-01` + `OP-EFF-02` — `effect.reserve` & `effect.consume` for `launch`):**
   Before spawning any worker, `h3` rechecks `OP-ID-11` mode binding and source
   claims, prepares disposable workspace (`workspaceDigest: "sha256:..."`),
   calls `POST /v1/effect/reserve` (`effectKind: "launch"`, `idempotencyKey: "res-w7-a2-launch"`)
   → receives `reservationId: "1111...1111"`. Then `h3` generates
   `invocationId: "2222...2222"` and calls `POST /v1/effect/consume` (retries
   disabled).
   - *Durable commit:* Hub appends write-ahead log (`possibly-started`),
     atomically consumes reservation `1111...1111` in work partition, and
     returns signed `effect.admitted` receipt.
   - *Host local handoff:* `h3` verifies hub signature, checks
     `now < receiptExpiresAtMs` and monotonic clock, durably marks
     `invocationId: "2222...2222"` used in local journal, and spawns the
     isolated worker. (Meanwhile `h3`'s independent timer renews `leaseId` via
     `OP-HOST-05` `POST /v1/lease/renew` every 60s.)
10. **Step 10 (`m8` → `m9`, `OP-WORK-03` — `conflict.resolve` → `conflict.proposed`):**
    `h3` sends `m8` (`kind: "conflict.resolve"`) over `stdin` to the pinned
    local harness worker. **`leaseId` is strictly absent from `m8` (`D3`).**
    - *Payload:* `workId: "w7"`, `attempt: 2`, `authorityGeneration: 4`,
      `evidenceRevision: 42`, `snapshotId: "s8"`, `forgeId: "f1"`,
      `repoId: "repo3"`, `pullId: "p7"`, `headSha: "aaaa..."`,
      `baseSha: "cccc..."`, `allowedOutputs: ["patch", "evidence"]`,
      `deadlineAtMs: 1797415500000`.
    - *Worker reply (`m9`):* `kind: "conflict.proposed"`, `replyTo: "m8"`,
      `payload: { workId: "w7", attempt: 2, authorityGeneration: 4, evidenceRevision: 42, snapshotId: "s8", patchId: "patch3", patchDigest: "sha256:9b74...", evidenceId: "test5", usage: { ... } }`.
    - *Host check:* `h3` verifies `(workId, attempt, authorityGeneration, snapshotId)`
      match, verifies local `patch3` bytes hash to `patchDigest`, persists `m9`
      locally, and reconciles launch `1111...1111` as `confirmed-applied` on
      worker exit (`OP-EFF-04`).
11. **Step 11 (`OP-HOST-07` in parallel with `OP-EFF-01` — `work.result` & `effect.reserve` for `git.push`):**
    Per `D4`, `h3` sends two calls in parallel on non-blocking lanes:
    - `POST /v1/work/result` (`outcome: "proposed"`, `attempt: 2`,
      `patchDigest: "sha256:9b74..."`, `executionMeta`, `usage`).
    - `POST /v1/effect/reserve` (`effectKind: "git.push"`, `attempt: 2`,
      `leaseId`, `grantRevision: 9`, `expectedEvidenceRevision: 42`,
      `idempotencyKey: "push-w7-a2-patch3"`, `target: { forgeId: "f1", repoId: "repo3", branch: "fix/widgets", expectedHeadSha: "aaaa...", patchDigest: "sha256:9b74..." }`)
      → hub returns `effect.reserved` (`reservationId: "3333...3333"`).

### Phase D: Concurrent human push, refusal (`m10` → `m11`) and post-refusal cleanup

12. **Step 12 (Concurrent human push):** Before `effect.consume` arrives, a
    person pushes `dddd...` to `fix/widgets`. GitHub webhook (`OP-SRC-01`)
    updates `p7` to `headSha: "dddd..."`, `evidenceRevision: 43`, and bumps
    `w7.evaluationGeneration` to `77` (marking attempt 2 superseded).
13. **Step 13 (`m10` → `m11`, `OP-EFF-02` — `effect.consume` → `effect.refused`):**
    `h3`'s trusted publisher calls `POST /v1/effect/consume` (`m10`) with
    `workId: "w7"`, `attempt: 2`, `leaseId`, `grantRevision: 9`,
    `expectedEvidenceRevision: 42`, `reservationId: "3333...3333"`,
    `invocationId: "4444...4444"`.
    - *Hub decision:* Work-partition transaction detects
      `w7.evidenceRevision === 43 !== 42`, marks reservation `3333...3333`
      `refused` (consumes nothing, sets no `possibly-sent`), and returns `m11`
      (`kind: "effect.refused"`, `replyTo: "m10"`, `payload: { workId: "w7", attempt: 2, reservationId: "3333...3333", expectedEvidenceRevision: 42, currentEvidenceRevision: 43, code: "stale-revision", currentHeadSha: "dddd..." }`).
    - *Allowed effect:* Trusted publisher sends **nothing** to GitHub.
14. **Step 14 (Post-refusal cleanup — `OP-HOST-07` + `OP-HOST-06`):**
    - `h3` discards local `patch3` staging state, frees its local capacity slot,
      sends terminal `work.result` (`outcome: "refused"`, `refusalCode: "stale-revision"`)
      and calls `OP-HOST-06` (`POST /v1/lease/release` for `leaseId`).
    - Hub confirms `lease.release` with `exclusivityHeld: false` (since `3333...3333`
      was refused and `1111...1111` was reconciled), and hub evaluator evaluates
      `evaluationGeneration: 77` on the new head `dddd...`.

---

## Trace 2: Lost reply after launch admission (`effect.consume` for `launch`)

Dispatcher `h3` (`incarnation: "boot6"`) holds live lease `l2` for `(w7, attempt: 2)`
and reservation `res-launch-1` (`effectKind: "launch"`).

1. **Step 1 (`OP-EFF-02` — `effect.consume` reply lost):** `h3` generates
   `invocationId: "inv-L1"` and sends `POST /v1/effect/consume` (retries off).
   - *Hub commits:* Appends write-ahead recovery log (`possibly-started`,
     `res-launch-1`, `inv-L1`, `incarnation: "boot6"`), commits work-partition
     exclusivity lock, signs `effect.admitted`—**transport connection drops before
     `h3` receives the reply**.
   - *Host knowledge:* `h3` receives timeout (`deadline-passed`). `h3` must not
     retry `effect.consume` and must not spawn the worker.
2. **Step 2 (`OP-EFF-03` — `effect.status`):** `h3` queries
   `POST /v1/effect/status` (`reservationId: "res-launch-1"`).
   - *Hub reply:* `state: "possibly-started"`, `invocationId: "inv-L1"`,
     `admittedIncarnation: "boot6"`, `admittedAtMs: 1797415300000`,
     `exclusivityHeld: true`. (No receipt returned.)
3. **Branch A — Same incarnation auto-clear via signed local-burn attestation (`D2a`):**
   - `h3` atomically writes tombstone `(inv-L1, status: "burned-unused", burnedAtMs: 1797415305000)`
     in its local admission journal (fsynced), verifies no worker process/workspace
     exists for `(w7, attempt: 2)`, and signs `localBurnAttestation` with its
     enrolled Ed25519 signing key.
   - `h3` sends `OP-EFF-04` (`POST /v1/effect/reconcile`) with
     `resolution: "confirmed-absent"`, `senderProof: { kind: "local-burn-attestation", ... }`,
     and `absenceProof: { kind: "runtime-absent", checkedAtMs: 1797415306000, observedProcesses: 0 }`.
   - *Hub commit:* Verifies Ed25519 signature on `localBurnAttestation`, checks
     `incarnation === "boot6"` and `checkedAtMs >= admittedAtMs`, appends
     recovery log, transitions `res-launch-1` to `confirmed-absent`, releases
     exclusivity (`exclusivityHeld: false`) and increments `evaluationGeneration`.
4. **Branch B — Host reboot auto-clear via new incarnation (`D2b`):**
   - `h3` crashes before writing a burn tombstone and restarts with
     `X-Jig-Incarnation: "boot7"` (after fresh enrollment/re-verification and
     local crash check confirming no surviving worker process).
   - `h3` sends `OP-EFF-04` with `resolution: "confirmed-absent"`,
     `senderProof: { kind: "new-incarnation", previousIncarnation: "boot6", currentIncarnation: "boot7" }`,
     and `absenceProof: { kind: "runtime-absent", checkedAtMs: 1797415400000, observedProcesses: 0 }`.
   - *Hub commit:* Verifies Layer 1 `X-Jig-Incarnation === "boot7" !== "boot6"`
     and `checkedAtMs >= admittedAtMs`, commits `confirmed-absent` and releases
     exclusivity.
5. **Branch C — Unreachable host or invalid proof → Human escalation:**
   - Suppose `h3` disappears or submits `effect.reconcile` without a valid burn
     attestation on the same incarnation.
   - Hub rejects with `409 reconciliation-proof-invalid`. Even after `l2`
     expires (5 minutes + 60s drain), hub **retains exclusivity** on `w7`'s
     branch/item, transitions `res-launch-1` to `escalated` and surfaces an
     Inbox need. Work cannot be reassigned until an operator verifies `h3` and
     submits `resolution: "operator-resolved"`.

---

## Trace 3: Lost reply after push publication admission (`effect.consume` for `git.push`)

Trusted publisher on `h3` (`incarnation: "boot6"`) holds reservation
`res-push-1` (`effectKind: "git.push"`, `branch: "fix/widgets"`,
`expectedHeadSha: "aaaa..."`, `patchDigest: "sha256:9b74..."`, expected resulting
commit `expectedNewHeadSha: "bbbb..."`).

1. **Step 1 (`OP-EFF-02` — `effect.consume` reply lost):** `h3` calls
   `POST /v1/effect/consume` (`invocationId: "inv-P1"`, retries disabled). Hub
   commits `possibly-sent` in recovery log and work partition; reply is lost.
2. **Step 2 (`OP-EFF-03` — `effect.status`):** `h3` queries `effect.status`
   and sees `state: "possibly-sent"`, `exclusivityHeld: true`.
3. **Step 3 (Fresh forge check):** `h3` reads branch `fix/widgets` on GitHub
   at `checkedAtMs >= admittedAtMs`.
   - **Branch A — Push landed (`observedHeadSha === "bbbb..."`):** (For
     example, if the reply to the git push itself had been lost after local
     handoff.) `h3` sends `OP-EFF-04` (`resolution: "confirmed-applied"`,
     `appliedProof: { kind: "git-head-matched", observedHeadSha: "bbbb...", checkedAtMs }`).
     Hub verifies commit matches intended push, settles `res-push-1` as
     `confirmed-applied`, releases branch exclusivity and advances `p7`.
   - **Branch B — Push absent (`observedHeadSha === "aaaa..."`) + sender proof:**
     `h3` durably burns `inv-P1` unused on `boot6` (or rebooted to `boot7`),
     signs `localBurnAttestation`, and sends `OP-EFF-04` with
     `resolution: "confirmed-absent"`, `senderProof` (`local-burn-attestation`
     or `new-incarnation`), and `absenceProof: { kind: "forge-head-unchanged", observedHeadSha: "aaaa...", checkedAtMs }`.
     Hub verifies both proofs, settles `confirmed-absent` and releases branch
     exclusivity so a fresh reservation can proceed.
   - **Branch C — Ambiguous forge state or offline publisher → Human escalation:**
     If the forge is unreachable, an unrelated third commit `eeee...` appeared
     while `h3` cannot prove `inv-P1` never ran, or `h3` is offline past lease
     expiry, hub rejects auto-clear, keeps `fix/widgets` branch exclusivity held
     past lease expiry, marks `res-push-1` `escalated`, and awaits human
     operator reconciliation.

---

## Trace 4: Viewer feed cursor expiry, grant narrowing/revocation and base-move `Checking` invalidation

Viewer `front:alice` (`grantRevision: 5`, granted `["sample/widgets", "sample/core"]`,
`grantExpiresAtMs: 1797418800000`) has the dashboard open on her phone.

1. **Step 1 (Offline base-move & readiness expiry):** Phone sleeps for 12
   minutes while base branch `main` on `sample/widgets` advances `B` → `C`.
   - *Local phone rule before reconnect:* When phone wakes at `1797416000000`,
     `now >= p7.readinessExpiresAtMs` (`1797415800000`). Even before any
     network call completes, the phone clears `p7`'s Merge rank and disables the
     direct Merge button, displaying **Checking**.
2. **Step 2 (Admin narrows Alice's grant — `OP-EFF-07`):** While phone was
   asleep, an administrator removes `sample/core` from Alice's grant:
   - Directory appends `grant-narrowed` (`grantRevision: 6`) to the write-ahead
     authorization ledger, blocks admissions under revision 5, disables
     revision 5 in affected partitions, and confirms revision 6.
3. **Step 3 (`OP-VIEW-03` — Phone resumes with stale cursor):** Phone calls
   `POST /feed/changes` with `fromCursor: "vOld"` (HMAC-signed with
   `grantRevision: 5`, `grantedRepositories: ["sample/widgets", "sample/core"]`).
   - *Hub check:* Verifies cursor HMAC, detects `cursor.grantRevision (5) < activeGrantRevision (6)`
     and computes removed scope `["sample/core"]`.
   - *Hub reply:* `viewer.batch` with `reset: true`, `grantRevision: 6`,
     `grantExpiresAtMs: 1797419400000`,
     `scopeInvalidation: { repositories: ["sample/core"], hosts: [] }`,
     `updates: []`, `removals: []`.
   - *Phone action:* Immediately drops all `sample/core` rows from Work, Merge,
     Inbox and Health **without** marking any underlying occurrence settled,
     updates `latestGrantRevision = 6`, and discards any in-flight late HTTP
     response carrying `grantRevision: 5`.
4. **Step 4 (`OP-VIEW-02` — Fresh snapshot reload):** Phone calls
   `POST /feed/snapshot` under `grantRevision: 6`. Hub returns only
   `sample/widgets` rows, with `p7` showing **Checking** (or `conflict` once
   forge recomputation finishes) and a fresh `cursor: "vNew6"`.
5. **Step 5 (Full viewer revocation):** If an admin subsequently runs
   `jig hub revoke-viewer front:alice` (`OP-ID-09`), any active `POST /feed/changes`
   closes immediately, subsequent `OP-VIEW-03`, `OP-VIEW-02` and even
   `OP-VIEW-13` (`request.show` for Alice's earlier `r9`) fail closed with
   `401 unauthorized` / `403 outside-scope`, and the client wipes cached rows.

---

## Trace 5: Host recovery after hub restore and signed `POST /v1/leave` after revocation

### Part A: Host recovery after hub restore

Hub `hub-prod-1` (previously at `recoveryEpoch: 2`) suffers disk failure and is
restored from a point-in-time SQLite backup taken at `t0`.

1. **Before restore (attacker / network delay scenario):** Two unused signed
   requests from `h3` (`POST /v1/read` and `POST /v1/refresh`, both signed with
   `X-Jig-Recovery-Epoch: 2` and still within their 60s expiry window) were
   withheld in transit.
2. **Hub startup recovery:**
   - Old hub instance is fenced.
   - Restored hub reads the external recovery-log anchor, replays all entries
     after the backup's applied sequence (re-applying a revocation and an
     unresolved `possibly-sent` effect that occurred after `t0`). If any entry
     or payload were missing, startup would fail closed with `503 recovery-paused`.
   - Hub increments the external recovery-epoch anchor from `2` to `3`, cancels
     all in-flight joins/challenges, invalidates all cursors, and sets
     `quarantineUntilAtMs = now + 360000` (6 minutes).
3. **Withheld pre-restore proofs rejected:** The two withheld requests
   (`X-Jig-Recovery-Epoch: 2`, unseen nonces, unexpired) arrive at `/v1/read`
   and `/v1/refresh`. Hub rejects **both** at Layer 1 step 3 with signed
   `409 stale-recovery-epoch` before parsing JSON or touching credentials.
4. **Legitimate host reconnect (`OP-ID-01` → `OP-ID-06`):**
   - `h3` receives `409 stale-recovery-epoch`, calls `POST /v1/epoch` with a
     fresh 128-bit `challenge`, verifies the hub Ed25519 signature against its
     pinned hub fingerprint, and adopts `recoveryEpoch: 3`.
   - `h3` re-signs `POST /v1/hello` under `X-Jig-Recovery-Epoch: 3`. Hub answers
     `200` with `quarantineUntilAtMs` set.
   - During the 6-minute quarantine, `h3` attempts `work.claim` → refused with
     signed `503 quarantine-active` + `retryMs`. Meanwhile `h3` successfully
     queries `effect.status` and settles any unresolved effect via
     `effect.reconcile`. Once quarantine expires and reconciliation finishes,
     normal offers and claims resume.

### Part B: Signed `POST /v1/leave` retry after revocation (`OP-ID-08`)

1. **Step 1 (Local leave intent & first send):** Operator runs `jig hub leave`
   on `h3` (`enrollmentGeneration: 7`). `h3` persists local leave intent
   (retaining its Ed25519 signing key and credential), signs `POST /v1/leave`
   with `RFC 9421` (`X-Jig-Recovery-Epoch: 3`, `payload: { enrollmentGeneration: 7 }`),
   and sends it.
2. **Step 2 (Hub commits revocation; reply lost):** Hub appends `host-revoked`
   to the authorization ledger, disables `h3`'s `grantRevision` in all
   partitions (`OP-EFF-07`), writes durable `host_revocations` tombstone
   preserving `(hostId: "h3", enrollmentGeneration: 7, hostSigningPublicKey)`,
   and revokes `h3`'s credential. **The `200 revoked` reply is lost in transit.**
   (Meanwhile, suppose the host is not yet cleaned up, or even suppose a fresh
   enrollment at `enrollmentGeneration: 8` with a new key is later approved.)
3. **Step 3 (Signed retry hits tombstone):** `h3` still holds its persisted
   leave intent and retries `POST /v1/leave` with a **fresh `RFC 9421` nonce**
   and `enrollmentGeneration: 7`.
   - *Hub verification:* `h3`'s old credential is revoked, so every other
     `/v1/*` route returns `401 credential-revoked`. Solely on `POST /v1/leave`,
     the hub verifies the `RFC 9421` Ed25519 signature against
     `host_revocations.hostSigningPublicKey` for `(hostId: "h3", enrollmentGeneration: 7)`.
   - *Hub reply:* Signed `200` with `payload: { hostId: "h3", enrollmentGeneration: 7, status: "already-revoked", revokedAtMs: ... }`.
     Any newer enrollment (`enrollmentGeneration: 8`) is untouched.
4. **Step 4 (Local cleanup):** Upon verifying the hub-signed `200 already-revoked`,
   `h3` wipes its local credential and signing key for generation 7 and clears
   its pending leave intent.
