# Operation catalog: Identity, sources and viewer surfaces

Detailed specifications for Boundaries 1, 2 and 3. See
[catalog.md](catalog.md) for the master index and field definitions, and
[README.md](README.md) for the three-layer framing and coded failure catalog.

## Boundary 1: Identity and management

### `OP-ID-01` — `epoch.fetch` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Dispatcher or private [integration runtime](../../GLOSSARY.md#integration-runtime) → Hub · `host`
- **Hub instance / Subject:** Listener-bound `instanceId` · hub recovery epoch state
- **Permission:** Unauthenticated on the private `host` listener (rate-limited per client address and hub-wide)
- **Preconditions:** Caller supplies a fresh 128-bit random `challenge` (base64url, 22–64 chars) and its expected `instanceId` in `payload`
- **State transition / Durable decision point:** Read-only lookup of the external recovery-epoch anchor; no state mutation
- **Allowed effects:** Caller verifies hub Ed25519 signature over `(instanceId, recoveryEpoch, challenge, 200, sha256(body))` against its [pinned hub identity](../../GLOSSARY.md#pinned-hub-identity) and caches `recoveryEpoch` for Layer 1 `X-Jig-Recovery-Epoch` headers. Grants no work or access authority.
- **Transport / Route & Proof:** `POST /v1/epoch` on `host` · Request unauthenticated (bound to `challenge`); reply signed with hub Ed25519 key (`X-Jig-Signature`)
- **Limits, Timeouts & Retries:** Body max 4 KiB; 2s deadline; safe to retry with a new `challenge` under full-jitter backoff; 60 requests/minute per address
- **Coded failure modes:** `invalid-request`, `instance-mismatch`, `rate-limited`, `recovery-paused`, `hub-busy`, `internal-defect`

### `OP-ID-02` — `join.start` (`v: 1`)

- **Disposition / Scope:** `replaced` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Unenrolled dispatcher or private integration runtime → Hub · `host`
- **Hub instance / Subject:** Listener-bound `instanceId` · pending join `joinId`
- **Permission:** Unauthenticated on `host` (strictly rate-limited: 10 joins/hour per client address + hub-wide cap)
- **Preconditions:** Caller generated a persistent Ed25519 [host signing key](../../GLOSSARY.md#host-signing-key) (`signingPublicKey`) and an ephemeral X25519 `encryptionPublicKey`, pinned hub fingerprint out-of-band, and supplies `role` (`dispatcher | integration`), `name`, `user`, `machineId`, `incarnation`, `packageManifestDigest`, `requestedScope` (`repositories`, `queues`, `integrationNamespaces`) and `challenge`
- **State transition / Durable decision point:** Hub inserts pending `hub_joins` row in directory partition with 8-character `joinCode` (10-minute expiry, 5-failure lockout) and separate `pollToken` hash
- **Allowed effects:** Caller verifies hub signature against pinned fingerprint, prints `joinCode` and both key fingerprints (`signingPublicKey` and `encryptionPublicKey`) for the approving operator
- **Transport / Route & Proof:** `POST /v1/join` on `host` · Reply signed by pinned hub key over `challenge`
- **Limits, Timeouts & Retries:** Body max 32 KiB; 2s deadline; no automatic retry on non-transport failure
- **Coded failure modes:** `invalid-request`, `instance-mismatch`, `version-incompatible`, `rate-limited`, `recovery-paused`, `hub-busy`, `internal-defect`

### `OP-ID-03` — `join.approve` (`v: 1`)

- **Disposition / Scope:** `replaced` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Hub administrator → Server administrative CLI (`jig hub approve <code>`) · `local` (server OS user)
- **Hub instance / Subject:** Local server's bound `instanceId` · pending join `joinId` and target host/integration enrollment
- **Permission:** Operating-system hub administrator account (credentials kept strictly off dispatchers)
- **Preconditions:** Operator enters 8-character `joinCode`, confirms **both** `signingPublicKey` and `encryptionPublicKey` fingerprints against the joining host's display, confirms `machineId`, `user`, `incarnation`, `role`, approved subset of `HostScope`, `ownerEligible` (`false` for `integration` or contributor hosts), and optional `integrationNamespaces`
- **State transition / Durable decision point:** Write-ahead append to independent authorization ledger, then directory-partition commit signing `JoinGrant` (binding `instanceId`, `joinId`, immutable `hostId`, `role`, `ownerEligible`, `enrollmentGeneration`, `approvedScope`, `signingPublicKey`, `encryptionPublicKey`, `grantExpiresAtMs`, and a single-use `redeemChallenge`)
- **Allowed effects:** Marks `joinId` approved for one redemption before expiry; grants no merge authority or write credentials
- **Transport / Route & Proof:** Local server admin CLI; hub Ed25519 signs `JoinGrant`
- **Limits, Timeouts & Retries:** 5 failed code attempts lock out `joinId`; 10-minute expiry from `join.start`
- **Coded failure modes:** `invalid-request`, `not-found`, `outside-scope`, `host-conflict`, `recovery-paused`, `internal-defect`

### `OP-ID-04` — `join.status` (`v: 1`)

- **Disposition / Scope:** `retained` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Joining host or integration runtime → Hub · `host`
- **Hub instance / Subject:** Listener-bound `instanceId` · pending join `joinId`
- **Permission:** Secret `pollToken` issued by `OP-ID-02`
- **Preconditions:** `joinId` unexpired and not locked out; caller supplies fresh `challenge`
- **State transition / Durable decision point:** Read-only poll of `hub_joins`; returns `pending`, `denied`, `expired` or signed `JoinGrant` + `redeemChallenge`
- **Allowed effects:** Host verifies `JoinGrant` signature against pinned hub key before calling `OP-ID-05`
- **Transport / Route & Proof:** `POST /v1/join-status` on `host` · Reply signed by hub Ed25519 key over `challenge`
- **Limits, Timeouts & Retries:** Body max 4 KiB; 2s deadline; poll at most every 3s until 10-minute expiry
- **Coded failure modes:** `invalid-request`, `unauthorized`, `not-found`, `rate-limited`, `recovery-paused`, `internal-defect`

### `OP-ID-05` — `join.redeem` (`v: 1`)

- **Disposition / Scope:** `replaced` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Joining host or integration runtime → Hub · `host`
- **Hub instance / Subject:** Listener-bound `instanceId` · approved `JoinGrant`
- **Permission:** Host Ed25519 signature over `(instanceId, recoveryEpoch, joinId, grantDigest, redeemChallenge)` verified against `JoinGrant.signingPublicKey`
- **Preconditions:** Active `recoveryEpoch` matches anchor (post-restore cancels in-flight grants), `JoinGrant` unexpired and unconsumed, access/uniqueness/host-cap checks re-verified atomically
- **State transition / Durable decision point:** Write-ahead authorization ledger append, then atomic directory commit consuming `JoinGrant`, writing `hub_enrollments` with `grantRevision: 1`, recording `hostSigningPublicKey`, sealing new `credentialId` + secret to `encryptionPublicKey`, and propagating `grantRevision: 1` to affected partitions
- **Allowed effects:** Host decrypts sealed credential with ephemeral X25519 private key, wipes ephemeral private key, persists credential (mode `0600`) outside workspaces/backups, and proceeds to `OP-ID-06`
- **Transport / Route & Proof:** `POST /v1/join-redeem` on `host` · `X-Jig-Recovery-Epoch` + host Ed25519 proof over `redeemChallenge`; hub-signed reply
- **Limits, Timeouts & Retries:** Body max 16 KiB; 5s deadline; single-use redemption (lost reply requires fresh `join.start` after revoking stale enrollment)
- **Coded failure modes:** `invalid-request`, `signature-invalid`, `stale-recovery-epoch`, `host-conflict`, `outside-scope`, `not-found`, `recovery-paused`, `internal-defect`

### `OP-ID-06` — `host.hello` (`v: 1`)

- **Disposition / Scope:** `replaced` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Enrolled dispatcher or private integration runtime → Hub · `host`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · enrolled `(hostId, incarnation)`
- **Permission:** Enrolled credential (`dispatcher` or `integration` role) + Layer 1 `RFC 9421` signature + current `recoveryEpoch`
- **Preconditions:** Caller supplies `packageManifestDigest`, `harnessDigest`, `pluginDigest` (for dispatchers), `protocolVersions` map, `capabilities[]`, and `requestedScope`
- **State transition / Durable decision point:** Updates host `lastHelloAtMs` and checks tested-set compatibility, active `grantRevision`, `authorityGeneration`, `ownerEligible` and quarantine state; returns authoritative `hostId`, `role`, `approvedScope`, `grantRevision`, `grantExpiresAtMs`, `authorityGeneration`, `quarantineUntilAtMs` (`null` if open), `credentialExpiresAtMs`, `rotateAfterAtMs` and `budgets`
- **Allowed effects:** Authorizes caller to open `OP-HOST-01` (`host.feed`) or submit intake (`OP-SRC-05`–`OP-SRC-08`) within returned `approvedScope` and `grantRevision`. Incompatible version fails closed and leaves work pending.
- **Transport / Route & Proof:** `POST /v1/hello` on `host` · Layer 1 `RFC 9421`; hub-signed reply
- **Limits, Timeouts & Retries:** Body max 32 KiB; 2s deadline; safe idempotent retry with fresh `RFC 9421` nonce; honors signed `503 hub-busy` `retryMs`
- **Coded failure modes:** `invalid-request`, `digest-mismatch`, `signature-invalid`, `signature-expired`, `nonce-reused`, `credential-revoked`, `credential-suspended`, `instance-mismatch`, `stale-recovery-epoch`, `version-incompatible`, `quarantine-active`, `recovery-paused`, `hub-busy`, `internal-defect`

### `OP-ID-07` — `credential.refresh` (`v: 1`)

- **Disposition / Scope:** `replaced` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Enrolled dispatcher or integration runtime → Hub · `host`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · enrolled `credentialId`
- **Permission:** Active unexpired credential in its final 14-day rotation window (of 90-day lifetime) + Layer 1 `RFC 9421` signature + fresh ephemeral X25519 `encryptionPublicKey`
- **Preconditions:** Enrollment not revoked/suspended; `incarnation` matches enrolled incarnation; owner scope still valid (no un-reconciled narrowing)
- **State transition / Durable decision point:** Write-ahead authorization ledger append, then directory commit staging **one** replacement `credentialId` (with new 90-day expiry, never extending the old expiry) sealed to `encryptionPublicKey`; predecessor is atomically invalidated on first authenticated use of the replacement
- **Allowed effects:** Host decrypts staged credential, persists atomically, and switches on next request; lost reply re-calls `credential.refresh` within window to overwrite staged replacement
- **Transport / Route & Proof:** `POST /v1/refresh` on `host` · Layer 1 `RFC 9421`; hub-signed reply
- **Limits, Timeouts & Retries:** Body max 16 KiB; 2s deadline; max 6 refreshes/hour per host
- **Coded failure modes:** `invalid-request`, `signature-invalid`, `signature-expired`, `nonce-reused`, `credential-revoked`, `credential-suspended`, `stale-recovery-epoch`, `outside-scope`, `rate-limited`, `recovery-paused`, `internal-defect`

### `OP-ID-08` — `host.leave` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Enrolled (or just-revoked) dispatcher or integration runtime → Hub · `host`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · specific `enrollmentGeneration` of `hostId`
- **Permission:** Layer 1 `RFC 9421` Ed25519 signature verified against `hub_enrollments.hostSigningPublicKey` or—sole exception after revocation—against `host_revocations.hostSigningPublicKey` for that exact `enrollmentGeneration`
- **Preconditions:** Host persisted local leave intent before sending and retains signing key until hub confirms revocation
- **State transition / Durable decision point:** Write-ahead authorization ledger append (`host-revoked`), partition `grantRevision` disable (`OP-EFF-07`), directory commit writing `host_revocations` tombstone and audit row (`host-left`); if already revoked for that exact `enrollmentGeneration`, returns `200` `{ status: "already-revoked" }` without touching any newer enrollment
- **Allowed effects:** Only after signed `200` (`revoked` or `already-revoked`) may host delete local credentials and clear pending leave intent
- **Transport / Route & Proof:** `POST /v1/leave` on `host` · Layer 1 `RFC 9421` (with current `recoveryEpoch`); hub-signed reply
- **Limits, Timeouts & Retries:** Body max 8 KiB; 5s deadline; retried persistently with fresh `RFC 9421` nonce until signed confirmation
- **Coded failure modes:** `invalid-request`, `signature-invalid`, `signature-expired`, `nonce-reused`, `instance-mismatch`, `stale-recovery-epoch`, `recovery-paused`, `hub-busy`, `internal-defect`

### `OP-ID-09` — `admin.revoke` (`v: 1`)

- **Disposition / Scope:** `replaced` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Hub administrator → Server admin CLI (`jig hub revoke <host|viewer>`) · `local` (server OS user)
- **Hub instance / Subject:** Server's bound `instanceId` · target `hostId`, `credentialId` or `viewerId`
- **Permission:** Hub server OS administrator
- **Preconditions:** Target enrollment or viewer exists (or idempotently already revoked)
- **State transition / Durable decision point:** Write-ahead append to independent authorization ledger, directory marks revoking, rejects staged/active credentials and closes held polls, disables old `grantRevision` and leases in every affected partition (`OP-EFF-07`), then commits revocation confirmation and `host_revocations` / `hub_viewer_revocations` fence
- **Allowed effects:** Immediately blocks future admissions and viewer reads; any already-consumed effect remains exclusive until reconciled (`OP-EFF-04`)
- **Transport / Route & Proof:** Local server admin CLI; audited in `hub_enrollment_audit`
- **Limits, Timeouts & Retries:** Idempotent; fails closed (`recovery-paused`) if external ledger append is unconfirmed
- **Coded failure modes:** `invalid-request`, `not-found`, `recovery-paused`, `internal-defect`

### `OP-ID-10` — `policy.sync` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Owner-eligible dispatcher holding live owner lease → Hub · `host`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · repository `repoId` default-branch policy
- **Permission:** Active `ownerLeaseId`, `ownerEligible: true`, `repoId` in `HostScope`, current `grantRevision`
- **Preconditions:** Dispatcher read `.config/jig.yaml` (and approved policy files) from the repository's verified default branch at `defaultBranchCommitSha` and computed canonical `policyDigest`
- **State transition / Durable decision point:** Hub validates closed policy schema, compares `defaultBranchCommitSha` and `policyRevision`, stores policy snapshot in repository partition and triggers work-partition re-evaluation (`evaluationGeneration++`)
- **Allowed effects:** Hub evaluator may schedule tasks using this verified policy; missing, stale or conflicting policy leaves affected tasks waiting
- **Transport / Route & Proof:** `POST /v1/policy/sync` on `host` · Layer 1 `RFC 9421`; hub-signed reply
- **Limits, Timeouts & Retries:** Body max 256 KiB; 5s deadline; idempotent by `(repoId, defaultBranchCommitSha, policyDigest)`
- **Coded failure modes:** `invalid-request`, `signature-invalid`, `outside-scope`, `owner-ineligible`, `lease-lost`, `grant-stale`, `stale-recovery-epoch`, `payload-too-large`, `recovery-paused`, `internal-defect`

### `OP-ID-11` — `mode.verify` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `dispatcher` / `harness` / `hub`
- **Sender → Recipient / Audience:** Every publication entry point (hub, dispatcher, local harness) → Owner-controlled forge/tracker mode registry · `outbound`
- **Hub instance / Subject:** Stable `(forgeId, repoId)` or `(trackerInstanceId, trackerNamespace, itemId)`
- **Permission:** Read access to the protected, append-only mode registry discovered from trusted forge/tracker configuration (never from a checkout)
- **Preconditions:** Continuity and current coverage of the registry verified even across repository rename or transfer
- **State transition / Durable decision point:** Read-only verification; caches verified `(mode, pinnedInstanceId, authorityGeneration, verifiedAtMs)` for bounded freshness (rechecked before every grant, launch and publication)
- **Allowed effects:** Complete read proving absence permits local unmanaged mode (`OP-WORK-09`); enrolled record matching `(instanceId, authorityGeneration)` permits managed admission; missing file, denied lookup, mismatch or uncertain history blocks action fail-closed
- **Transport / Route & Proof:** Governed forge/tracker read (`ADR-0021`); protected repository/branch or tracker namespace registry
- **Limits, Timeouts & Retries:** 5s deadline; one governed read retry on transient transport failure; never fails open
- **Coded failure modes:** `authority-unverified`, `dependency-unavailable`, `rate-limited`, `deadline-passed`

### `OP-ID-12` — `health.check` (`v: 1`)

- **Disposition / Scope:** `retained` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Viewer / CLI / Host → Hub · `feed`, `auth`, `host`
- **Hub instance / Subject:** Listener-bound `instanceId` · scoped hub health
- **Permission:** Viewer grant (`feed`/`auth`, scrubbed by `fleetScope` via `filterHealthForGrant`) or enrolled host (`host`)
- **Preconditions:** Authenticated caller with valid `grantRevision`
- **State transition / Durable decision point:** Read-only inspection of partition freshness, job heartbeats, circuit-breaker holds, quarantine status and host staleness
- **Allowed effects:** Display and monitoring only; confers no authority
- **Transport / Route & Proof:** `GET /health` (`feed`/`auth`), `POST /v1/health` (`host`, Layer 1 `RFC 9421` + hub-signed reply)
- **Limits, Timeouts & Retries:** 2s deadline; safe idempotent retry
- **Coded failure modes:** `unauthorized`, `signature-invalid`, `stale-recovery-epoch`, `grant-stale`, `rate-limited`, `internal-defect`

## Boundary 2: Source systems and hub

### `OP-SRC-01` — `webhook.github` (`v: 1`)

- **Disposition / Scope:** `retained` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** GitHub App webhook sender → Hub · `webhooks`
- **Hub instance / Subject:** Listener-bound `instanceId` + route-specific webhook secret · GitHub delivery `X-GitHub-Delivery`
- **Permission:** `X-Hub-Signature-256` (`HMAC-SHA256`) verified over exact raw request bytes before JSON parsing
- **Preconditions:** Raw body `<= 25 MiB`; repository in hub's configured scope; delivery timestamp within replay window
- **State transition / Durable decision point:** Atomic intake insert of `(instanceId, "github", deliveryId)` and raw/normalized event into repository partition; acknowledges `202` only after durable commit, then schedules targeted refresh and increments work-partition `evaluationGeneration`
- **Allowed effects:** Updates source facts, invalidates affected merge comparisons on base/head change, emits `pr.changed` on host feed and `viewer.batch` on viewer feed. Never grants execution directly.
- **Transport / Route & Proof:** `POST /webhooks/github` on `webhooks` listener · `X-Hub-Signature-256`
- **Limits, Timeouts & Retries:** 25 MiB cap; 1s p99 ack target; duplicate `deliveryId` returns `200` no-op; failed deliveries redriven from GitHub delivery log
- **Coded failure modes:** `unauthorized`, `invalid-request`, `payload-too-large`, `rate-limited`, `recovery-paused`, `hub-busy`, `internal-defect`

### `OP-SRC-02` — `webhook.linear` (`v: 1`)

- **Disposition / Scope:** `retained` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Linear OAuth application webhook → Hub · `webhooks`
- **Hub instance / Subject:** Listener-bound `instanceId` + route-specific Linear webhook secret · delivery ID and issue occurrence
- **Permission:** `Linear-Signature` (`HMAC-SHA256`) verified over exact raw bytes before parse; timestamp freshness check
- **Preconditions:** Team/queue in configured served namespaces
- **State transition / Durable decision point:** Durable intake deduplicated by delivery ID; writes normalized tracker facts into tracker partition and increments affected targets' `evaluationGeneration`
- **Allowed effects:** Refreshes Work view priority/state/assignee and prompts hub eligibility evaluation
- **Transport / Route & Proof:** `POST /webhooks/linear` on `webhooks` listener · `Linear-Signature`
- **Limits, Timeouts & Retries:** 25 MiB cap; 1s p99 ack target; duplicate delivery returns `200` no-op
- **Coded failure modes:** `unauthorized`, `invalid-request`, `payload-too-large`, `rate-limited`, `recovery-paused`, `hub-busy`, `internal-defect`

### `OP-SRC-03` — `source.github.read` (`v: 1`)

- **Disposition / Scope:** `retained` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Hub core → GitHub REST and GraphQL APIs · `outbound`
- **Hub instance / Subject:** Hub's read-only GitHub App installation (`Metadata: read`, `Pull requests: read`, `Checks: read`, `Issues: read`, no `Contents`) · repository or pull request
- **Permission:** Hub GitHub App installation token under `ADR-0021` governed transport
- **Preconditions:** Collapsed per-target hints (10s window), 10-minute active readiness check for every open PR candidate (including facts-route PRs without a drive), or hourly reconciliation sweep; budget available and circuit breaker closed
- **State transition / Durable decision point:** Commits refreshed fact families (`headSha`, `baseSha`, `mergeability`, `checks`, `reviews`, `threads`, `labels`) with separate `sourceUpdatedAtMs` and `observedAtMs`, advances `evidenceRevision`, clears stale merge commands on base/head change
- **Allowed effects:** Refreshes Work and Merge views, triggers evaluation; read-only (never mutates GitHub)
- **Transport / Route & Proof:** Governed HTTPS (`ADR-0021`) with conditional `ETag`/`If-Modified-Since` where supported
- **Limits, Timeouts & Retries:** Per-target cap/minute; one in-flight read per target; 10s deadline; max 1 retry on transient `unreachable`/`server-fault`
- **Coded failure modes:** `rate-limited`, `too-costly` (internal outbound class mapped to `dependency-unavailable`), `dependency-unavailable`, `deadline-passed`

### `OP-SRC-04` — `source.linear.read` (`v: 1`)

- **Disposition / Scope:** `retained` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Hub core → Linear GraphQL API · `outbound`
- **Hub instance / Subject:** Hub's Linear OAuth application · served tracker namespace or issue
- **Permission:** Hub Linear application token under `ADR-0021` governed transport
- **Preconditions:** Refresh hint or hourly reconciliation sweep; budget available and circuit breaker closed
- **State transition / Durable decision point:** Commits normalized issue state, priority, assignee (tri-state), dependencies, estimate forecast and explicit PR links; advances `evidenceRevision`
- **Allowed effects:** Refreshes Work view and triggers hub pickup/priority evaluation; read-only
- **Transport / Route & Proof:** Governed HTTPS (`ADR-0021`)
- **Limits, Timeouts & Retries:** Bounded page size (halve on `too-costly`); 10s deadline; max 1 read retry on transient failure
- **Coded failure modes:** `rate-limited`, `dependency-unavailable`, `deadline-passed`

### `OP-SRC-05` — `tracker.observed` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Private [integration runtime](../../GLOSSARY.md#integration-runtime) → Hub · `host`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · `(trackerInstanceId, trackerNamespace, issueId)`
- **Permission:** Enrolled credential with `role: "integration"` + `trackerNamespace` in approved `integrationNamespaces` + Layer 1 `RFC 9421` + current `recoveryEpoch`. Cannot claim work, launch sessions or approve writes.
- **Preconditions:** `evidenceRevision` strictly newer than stored source revision for that fact family (or explicit conflict reconciliation flag); `observedAtMs <= hubClock + 30s`; tri-state fields respected (`assignee` omitted = unknown, `assignee: null` = confirmed unassigned)
- **State transition / Durable decision point:** Durable write in tracker partition + replay log; rejects older revisions; bumps `evidenceRevision` and schedules work-partition re-evaluation
- **Allowed effects:** Updates Work view and triggers evaluation (unverified tracker sources stay display/notification-only until a trusted tracker adapter confirms at claim/publish)
- **Transport / Route & Proof:** `POST /v1/intake/tracker` on `host` · Layer 1 `RFC 9421`; hub-signed reply
- **Limits, Timeouts & Retries:** Body max 1 MiB (max 100 observations/batch); 5s deadline; idempotent by Layer 2 `id`
- **Coded failure modes:** `invalid-request`, `digest-mismatch`, `signature-invalid`, `signature-expired`, `nonce-reused`, `credential-revoked`, `outside-scope`, `stale-revision`, `stale-recovery-epoch`, `key-reused`, `rate-limited`, `payload-too-large`, `recovery-paused`, `internal-defect`

### `OP-SRC-06` — `forge.observed` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Private integration runtime → Hub · `host`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · `(forgeId, repoId, pullId)`
- **Permission:** Enrolled `role: "integration"` credential covering `(forgeId, repoId)` + Layer 1 `RFC 9421` + current `recoveryEpoch`
- **Preconditions:** `evidenceRevision` monotonic for fact family; `headSha`/`baseSha` 40-char lowercase hex; `observedAtMs` bounded
- **State transition / Durable decision point:** Commits normalized PR state, commits, labels, mergeability, reviews and threads in repository partition; invalidates dependent readiness comparisons on head/base move; emits `pr.changed` and `viewer.batch`
- **Allowed effects:** Refreshes Work/Merge views and queues hub evaluation; grants no execution authority
- **Transport / Route & Proof:** `POST /v1/intake/forge` on `host` · Layer 1 `RFC 9421`; hub-signed reply
- **Limits, Timeouts & Retries:** Body max 1 MiB (max 50 PR observations/batch); 5s deadline; idempotent by Layer 2 `id`
- **Coded failure modes:** `invalid-request`, `digest-mismatch`, `signature-invalid`, `signature-expired`, `nonce-reused`, `credential-revoked`, `outside-scope`, `stale-revision`, `stale-recovery-epoch`, `key-reused`, `rate-limited`, `payload-too-large`, `recovery-paused`, `internal-defect`

### `OP-SRC-07` — `ci.observed` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Private integration runtime or external CI adapter → Hub · `host`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · `(forgeId, repoId, headSha, provider, runId, runAttempt)`
- **Permission:** Enrolled `role: "integration"` credential covering `(forgeId, repoId)` and `provider` + Layer 1 `RFC 9421` + current `recoveryEpoch`
- **Preconditions:** Logs stay at source (only bounded `evidenceUrl` + status summary sent); `runAttempt >= 1`
- **State transition / Durable decision point:** Commits CI run observation in repository partition and triggers evaluation (for example, `ci.repair` eligibility)
- **Allowed effects:** Displays CI status and may prompt repair evaluation; **cannot** certify a required check for merge readiness alone (`ADR-0029` / `ADR-0030`)
- **Transport / Route & Proof:** `POST /v1/intake/ci` on `host` · Layer 1 `RFC 9421`; hub-signed reply
- **Limits, Timeouts & Retries:** Body max 256 KiB; 5s deadline; idempotent by Layer 2 `id`
- **Coded failure modes:** `invalid-request`, `signature-invalid`, `credential-revoked`, `outside-scope`, `stale-recovery-epoch`, `key-reused`, `rate-limited`, `payload-too-large`, `recovery-paused`, `internal-defect`

### `OP-SRC-08` — `intake.inventory` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Private integration runtime → Hub · `host`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · complete snapshot of one authorized scope (`repoId` or `trackerNamespace`)
- **Permission:** Enrolled `role: "integration"` credential covering the entire declared scope + Layer 1 `RFC 9421` + current `recoveryEpoch`
- **Preconditions:** `complete: true`, `scanStartedAtMs`, `scanCompletedAtMs`, `baselineEvidenceRevision` captured before enumeration; partial scans (`complete: false`) never delete rows
- **State transition / Durable decision point:** Removes absent rows only where `row.evidenceRevision <= baselineEvidenceRevision` and no newer observation arrived during the scan; marks sync age and any gaps explicitly
- **Allowed effects:** Reconciles deleted/closed items safely without false deletion on shifting pages or failed reads
- **Transport / Route & Proof:** `POST /v1/intake/inventory` on `host` · Layer 1 `RFC 9421`; hub-signed reply
- **Limits, Timeouts & Retries:** Body max 1 MiB (max 5000 item IDs per scope snapshot); 10s deadline; idempotent by Layer 2 `id`
- **Coded failure modes:** `invalid-request`, `signature-invalid`, `outside-scope`, `stale-recovery-epoch`, `key-reused`, `payload-too-large`, `rate-limited`, `recovery-paused`, `internal-defect`

## Boundary 3: Dashboard, CLI and MCP

All `OP-VIEW-*` operations (except direct browser writes `OP-VIEW-14`) serve the
web/mobile app, the installed `jig hub` CLI and private MCP tools through one
shared set of hub operations. On `feed`, the CLI and private MCP authenticate
with short-lived scoped bearer tokens (never host credentials or browser
cookies). Every response sets `Cache-Control: no-store` and carries
`grantRevision` and `grantExpiresAtMs`.

CLI exit codes (`jig hub * --json` / `--jsonl`):

| Exit code | Meaning |
| --- | --- |
| `0` | Valid answer returned or request durably recorded (distinguishes acceptance from completion) |
| `2` | Invalid CLI input or malformed JSON argument (`invalid-request`) |
| `3` | Authentication or authorization denied (`unauthorized`, `outside-scope`, `grant-stale`) |
| `4` | Incompatible package/protocol version (`version-incompatible`) |
| `5` | Precondition or state conflict (`stale-revision`, `key-reused`, `work-stopped`, `budget-exhausted`) |
| `6` | Transport, timeout or service-unavailable failure (`hub-busy`, `quarantine-active`, `recovery-paused`, `deadline-passed`) |

### `OP-VIEW-01` — `viewer.hello` (`v: 1`)

- **Disposition / Scope:** `replaced` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Dashboard app, `jig hub` CLI or private MCP client → Hub · `feed` or `auth`
- **Hub instance / Subject:** Listener-bound `instanceId` · authenticated viewer session or scoped token
- **Permission:** Valid front header (`feed`), short-lived scoped token (`feed`), or `__Host-jig_session` cookie (`auth`)
- **Preconditions:** Caller supplies `clientKind` (`app | cli | mcp`), `packageManifestDigest` (for CLI/MCP) or `appBuildDigest`, and `protocolVersions`
- **State transition / Durable decision point:** Read-only grant lookup; returns `instanceId`, `viewer`, `fleetScope` (`none | owned | all`), `grantedRepositories[]`, `grantRevision`, `grantExpiresAtMs` and `capabilities[]`
- **Allowed effects:** Initializes client state and rejects incompatible versions before any feed read
- **Transport / Route & Proof:** `POST /feed/hello` on `feed`/`auth` · Front secret/header, scoped bearer token, or session cookie
- **Limits, Timeouts & Retries:** Body max 16 KiB; 2s deadline; safe idempotent retry
- **Coded failure modes:** `invalid-request`, `unauthorized`, `outside-scope`, `version-incompatible`, `recovery-paused`, `internal-defect`

### `OP-VIEW-02` — `viewer.snapshot` (`v: 1`)

- **Disposition / Scope:** `replaced` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Dashboard app, CLI or MCP → Hub · `feed` or `auth`
- **Hub instance / Subject:** Listener-bound `instanceId` · viewer's authorized slice of Work, Merge, Inbox and Health
- **Permission:** Active viewer grant; `public` / `fleet` / `machine` field scrubbing applied before aggregation and serialization
- **Preconditions:** Valid filter parameters (`repositories[]`, `views[]`); no upstream forge/tracker call spent on read
- **State transition / Durable decision point:** Consistent snapshot read across partitions; returns `cursor` (HMAC-signed over `instanceId`, `viewer`, `grantRevision`, `filters`, `grantedRepositories`, `ownedHosts`), `streamSeq`, `grantRevision`, `grantExpiresAtMs`, view rows (including raw analytics evidence fields preserved from cutover: pickup forecast, units, stage waits, pass usage totals, review finding counts, merge readiness `Checking` state and earliest `readinessExpiresAtMs`)
- **Allowed effects:** Populates Work, Merge, Inbox and Health atomically; client enforces `now < readinessExpiresAtMs` and `now < grantExpiresAtMs` even offline
- **Transport / Route & Proof:** `POST /feed/snapshot` on `feed`/`auth` · Front/token/cookie auth
- **Limits, Timeouts & Retries:** Response max 4 MiB; p95 latency target 300 ms; 5s deadline; safe idempotent retry
- **Coded failure modes:** `invalid-request`, `unauthorized`, `outside-scope`, `grant-stale`, `rate-limited`, `recovery-paused`, `hub-busy`, `internal-defect`

### `OP-VIEW-03` — `viewer.changes` (`v: 1`)

- **Disposition / Scope:** `replaced` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Dashboard app, CLI or MCP ↔ Hub · `feed` or `auth`
- **Hub instance / Subject:** Listener-bound `instanceId` · viewer's subscribed feed from `fromCursor`
- **Permission:** Active viewer grant; rechecked at admission and again before releasing a held poll reply
- **Preconditions:** Valid HMAC-authenticated `fromCursor` matching `(instanceId, viewer, filters)`; `holdMs` in `0..30000`
- **State transition / Durable decision point:** Long-poll wait up to 30s; answers immediately when changes arrive with `viewer.batch` (`fromCursor`, `cursor`, `streamSeq`, `grantRevision`, `grantExpiresAtMs`, `updates[]`, `removals[]`, optional `reset: true`, optional `scopeInvalidation: { repositories[], hosts[] }`). If grant narrowed or revoked, emits `reset: true` + `scopeInvalidation` (without marking occurrences settled).
- **Allowed effects:** Client applies `updates` and `removals` across Work, Merge, Inbox and Health in one atomic render step before saving `cursor`; rejects any late response whose `grantRevision` is older than its latest seen `grantRevision`
- **Transport / Route & Proof:** `POST /feed/changes` on `feed`/`auth` · 30s HTTPS long poll (40s HTTP deadline)
- **Limits, Timeouts & Retries:** Max 200 row deltas per batch; normal empty reply is `200` success; immediate reconnect on success; jittered backoff on error; reload `OP-VIEW-02` on `reset: true` or `410 cursor-expired`
- **Coded failure modes:** `invalid-request`, `invalid-cursor`, `unauthorized`, `instance-mismatch`, `outside-scope`, `grant-stale`, `cursor-expired`, `rate-limited`, `recovery-paused`, `hub-busy`, `deadline-passed`, `internal-defect`

### `OP-VIEW-04` — `work.list` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Dashboard app, `jig hub work list --json`, MCP `hub_work_list` → Hub · `feed` or `auth`
- **Hub instance / Subject:** Listener-bound `instanceId` · authorized work items filtered by repository, status, assignee or blocker
- **Permission:** Active viewer grant (`public` + scoped `fleet`/`machine` fields)
- **Preconditions:** Bounded `limit` (`1..200`) and optional opaque `pageCursor`
- **State transition / Durable decision point:** Read-only paginated query; returns rows with `workId`, `evidenceRevision`, source state, execution state, blockers, `grantRevision`, `grantExpiresAtMs`
- **Allowed effects:** Display/script inspection only; spends zero upstream reads
- **Transport / Route & Proof:** `POST /feed/work/list` on `feed`/`auth`
- **Limits, Timeouts & Retries:** Response max 1 MiB; 5s deadline; safe idempotent retry
- **Coded failure modes:** `invalid-request`, `unauthorized`, `outside-scope`, `grant-stale`, `rate-limited`, `recovery-paused`, `internal-defect`

### `OP-VIEW-05` — `work.show` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Dashboard app, `jig hub work show <workId> --json`, MCP `hub_work_show` → Hub · `feed` or `auth`
- **Hub instance / Subject:** Listener-bound `instanceId` · single `workId`
- **Permission:** Viewer grant covers the target's repository/namespace; host execution detail scrubbed per `fleetScope`
- **Preconditions:** Valid `workId`
- **State transition / Durable decision point:** Read-only lookup returning `workId`, `evidenceRevision`, `evaluationGeneration`, linked issues/PRs, failed checks, unresolved threads, pending human decisions, attempt history, raw analytics evidence (original forecast, actual attempts, pass usage, finding counts), active holds/stops and `grantRevision`
- **Allowed effects:** Read-only inspection; CLI outputs single versioned JSON object on stdout
- **Transport / Route & Proof:** `POST /feed/work/show` on `feed`/`auth`
- **Limits, Timeouts & Retries:** Response max 1 MiB; 5s deadline; returns `404 not-found` if work is outside scope to avoid disclosure
- **Coded failure modes:** `invalid-request`, `unauthorized`, `not-found`, `grant-stale`, `rate-limited`, `recovery-paused`, `internal-defect`

### `OP-VIEW-06` — `feed.watch` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `harness` / `hub`
- **Sender → Recipient / Audience:** `jig hub watch --cursor-file <path> --jsonl` ↔ Hub · `feed`
- **Hub instance / Subject:** Listener-bound `instanceId` · filtered viewer stream
- **Permission:** Short-lived scoped CLI token (never borrows dispatcher credential)
- **Preconditions:** Optional `--start-cursor` or readable `--cursor-file` (cursor max 4096 chars, bound to caller, hub, filters and grant)
- **State transition / Durable decision point:** Calls `OP-VIEW-02` on cold start or reset, then loops `OP-VIEW-03`; writes exactly one JSON Lines record per complete `viewer.batch` to stdout, flushes stdout, then atomically renames `--cursor-file` (crash may repeat last batch; callers needing exactly-once persist cursor with their own result)
- **Allowed effects:** Emits `reset` + fresh snapshot on expiry; stops and discards withdrawn state on revocation; never widens scope on reconnect
- **Transport / Route & Proof:** HTTPS `POST /feed/snapshot` + `POST /feed/changes` on `feed` · Scoped bearer token
- **Limits, Timeouts & Retries:** 30s poll hold / 40s HTTP deadline; full-jitter reconnect backoff on transport error; stops immediately with exit `3` on `401`/`403`
- **Coded failure modes:** Same as `OP-VIEW-02` and `OP-VIEW-03`, mapped to CLI exit codes `0`, `2`, `3`, `4`, `5`, `6`

### `OP-VIEW-07` — `feed.receipt.get` (`v: 1`)

- **Disposition / Scope:** `retained` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Dashboard app, CLI or MCP → Hub · `feed` or `auth`
- **Hub instance / Subject:** Listener-bound `instanceId` · `(hostId, receiptId)`
- **Permission:** Viewer must hold `fleet` visibility on `hostId` (`fleetScope: "owned"` for own host, or `fleetScope: "all"` covering host's full enrolled scope)
- **Preconditions:** Valid `hostId` and `receiptId`
- **State transition / Durable decision point:** Read-only lookup; returns `404 not-found` (not `403`) when viewer lacks `fleet` visibility on `hostId` so existence is never disclosed
- **Allowed effects:** Read-only inspection; machine-local paths scrubbed if viewer lacks `machine` visibility
- **Transport / Route & Proof:** `POST /feed/receipt/get` on `feed`/`auth`
- **Limits, Timeouts & Retries:** Response max 512 KiB; 2s deadline; safe idempotent retry
- **Coded failure modes:** `invalid-request`, `unauthorized`, `not-found`, `grant-stale`, `rate-limited`, `recovery-paused`, `internal-defect`

### `OP-VIEW-08` — `feed.thread.get` (`v: 1`)

- **Disposition / Scope:** `retained` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Dashboard app, CLI or MCP → Hub · `feed` or `auth`
- **Hub instance / Subject:** Listener-bound `instanceId` · derived work thread `targetKey`
- **Permission:** Viewer grant covers target's repository; account metadata cleared from launch/outcome entries when viewer lacks `fleet` visibility on reporting host
- **Preconditions:** Valid `targetKey`
- **State transition / Durable decision point:** Read-only fold of source facts, drive checkpoints, attempts and decisions
- **Allowed effects:** Display only; never exposes local `operator-conversation` records (`ADR-0014`)
- **Transport / Route & Proof:** `POST /feed/thread/get` on `feed`/`auth`
- **Limits, Timeouts & Retries:** Response max 1 MiB; 5s deadline; safe idempotent retry
- **Coded failure modes:** `invalid-request`, `unauthorized`, `not-found`, `grant-stale`, `rate-limited`, `recovery-paused`, `internal-defect`

### `OP-VIEW-09` — `work.retry` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Dashboard app, `jig hub work retry`, MCP `hub_work_retry` → Hub · `feed` or `auth`
- **Hub instance / Subject:** Listener-bound `instanceId` · `workId` at `expectedEvidenceRevision`
- **Permission:** Caller holds explicit retry permission on target repository/work; verified human or delegated service token (`auth` requires CSRF check)
- **Preconditions:** `idempotencyKey` (`1..128` chars), `workId`, `expectedEvidenceRevision`. Lookup order: (1) check current access, (2) check `(instanceId, caller, "work.retry", idempotencyKey)` and verify canonical payload digest—exact duplicate returns original `requestId` (`request.recorded`) even if `workId` has since advanced, (3) for a new key enforce `currentEvidenceRevision === expectedEvidenceRevision`, no active human stop and remaining retry budget
- **State transition / Durable decision point:** Write-ahead append to independent recovery log (preserving arguments, caller, key, revision, receipt and remaining budget), then atomic work-partition commit inserting durable `requestId` (`requestRevision: 1`) and incrementing `evaluationGeneration`; returns `request.recorded`
- **Allowed effects:** Schedules deterministic hub re-evaluation; **promises no launch** (actual execution still waits for policy, host availability, `work.claim` and `effect.consume`)
- **Transport / Route & Proof:** `POST /feed/requests/retry` on `feed`/`auth` · Front/scoped token or session cookie + CSRF
- **Limits, Timeouts & Retries:** Body max 16 KiB; 5s deadline; safe to retry with identical `idempotencyKey` and payload on lost reply (even across CLI/app/MCP clients as same caller)
- **Coded failure modes:** `invalid-request`, `unauthorized`, `csrf-failed`, `outside-scope`, `grant-stale`, `not-found`, `stale-revision`, `key-reused`, `work-stopped`, `budget-exhausted`, `rate-limited`, `recovery-paused`, `hub-busy`, `internal-defect`

### `OP-VIEW-10` — `work.hold` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Dashboard app, `jig hub work hold`, MCP `hub_work_hold` → Hub · `feed` or `auth`
- **Hub instance / Subject:** Listener-bound `instanceId` · `workId`
- **Permission:** Caller holds operator control grant on target repository (`auth` requires CSRF)
- **Preconditions:** `workId`, `expectedEvidenceRevision`, `idempotencyKey`, bounded `reason` (max 512 chars)
- **State transition / Durable decision point:** Write-ahead recovery log append, then atomic work-partition commit placing a durable hold on `workId`, cancelling unconsumed pending offers, recording `requestId` (`requestRevision: 1`), and incrementing `evaluationGeneration`
- **Allowed effects:** Prevents new `work.claim` and `effect.consume` admissions until `OP-VIEW-11` (`work.release`); does not recall an already-consumed effect
- **Transport / Route & Proof:** `POST /feed/requests/hold` on `feed`/`auth`
- **Limits, Timeouts & Retries:** Body max 16 KiB; 5s deadline; idempotent by `idempotencyKey`
- **Coded failure modes:** `invalid-request`, `unauthorized`, `csrf-failed`, `outside-scope`, `grant-stale`, `not-found`, `stale-revision`, `key-reused`, `rate-limited`, `recovery-paused`, `hub-busy`, `internal-defect`

### `OP-VIEW-11` — `work.release` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Dashboard app, `jig hub work release`, MCP `hub_work_release` → Hub · `feed` or `auth`
- **Hub instance / Subject:** Listener-bound `instanceId` · `workId`
- **Permission:** Operator control grant; **releasing a human stop (`OP-VIEW-12`) requires an authenticated human identity** (service tokens are refused with `403 outside-scope`)
- **Preconditions:** `workId`, `expectedEvidenceRevision`, `idempotencyKey`, optional `reason`
- **State transition / Durable decision point:** Write-ahead recovery log append, then atomic work-partition commit clearing the hold/stop, recording `requestId`, and incrementing `evaluationGeneration`
- **Allowed effects:** Allows hub evaluator to re-evaluate `workId` for eligibility; promises no immediate launch
- **Transport / Route & Proof:** `POST /feed/requests/release` on `feed`/`auth`
- **Limits, Timeouts & Retries:** Body max 16 KiB; 5s deadline; idempotent by `idempotencyKey`
- **Coded failure modes:** `invalid-request`, `unauthorized`, `csrf-failed`, `outside-scope`, `grant-stale`, `not-found`, `stale-revision`, `key-reused`, `rate-limited`, `recovery-paused`, `hub-busy`, `internal-defect`

### `OP-VIEW-12` — `work.stop` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Dashboard app, `jig hub work stop`, MCP `hub_work_stop` → Hub · `feed` or `auth`
- **Hub instance / Subject:** Listener-bound `instanceId` · `workId` (carried across attempts, hosts and replacement tasks at the drive or stage scope)
- **Permission:** Authenticated human caller (or authorized operator role; `auth` requires CSRF)
- **Preconditions:** `workId`, `expectedEvidenceRevision`, `idempotencyKey`, `scope` (`attempt | drive | stage`), bounded `reason`
- **State transition / Durable decision point:** Write-ahead recovery log append, then atomic work-partition commit recording durable human stop, invalidating active offers and blocking all future `work.claim` and `effect.consume` calls; returns `request.recorded`
- **Allowed effects:** Permanently blocks automated resumption until an authorized human executes `OP-VIEW-11` (`work.release`); changing `workId` cannot clear the stop; already-consumed effects remain subject to reconciliation
- **Transport / Route & Proof:** `POST /feed/requests/stop` on `feed`/`auth`
- **Limits, Timeouts & Retries:** Body max 16 KiB; 5s deadline; idempotent by `idempotencyKey`
- **Coded failure modes:** `invalid-request`, `unauthorized`, `csrf-failed`, `outside-scope`, `grant-stale`, `not-found`, `stale-revision`, `key-reused`, `rate-limited`, `recovery-paused`, `hub-busy`, `internal-defect`

### `OP-VIEW-13` — `request.show` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Dashboard app, `jig hub request show <requestId> --json`, MCP `hub_request_show` → Hub · `feed` or `auth`
- **Hub instance / Subject:** Listener-bound `instanceId` · durable `requestId`
- **Permission:** Caller must still hold current access to the request's target repository; revoking access blocks even receipt lookup (`401`/`403`/`404`)
- **Preconditions:** Valid `requestId`
- **State transition / Durable decision point:** Read-only lookup returning `requestId`, `requestRevision`, `kind`, `workId`, `status` (`recorded | evaluated | applied | superseded | refused`), `expectedEvidenceRevision`, `recordedAtMs`, `updatedAtMs`, `outcomeCode` (`null` while pending) and `grantRevision`
- **Allowed effects:** Read-only progress tracking
- **Transport / Route & Proof:** `POST /feed/requests/show` on `feed`/`auth`
- **Limits, Timeouts & Retries:** Response max 32 KiB; 2s deadline; safe idempotent retry
- **Coded failure modes:** `invalid-request`, `unauthorized`, `outside-scope`, `not-found`, `grant-stale`, `rate-limited`, `recovery-paused`, `internal-defect`

### `OP-VIEW-14` — `browser.personal.write` (`v: 1`)

- **Disposition / Scope:** `retained` · `cutover`
- **Owner:** `hub` (UI framing) / external forge and tracker
- **Sender → Recipient / Audience:** Person in browser or on their own machine → Forge or Tracker directly · `outbound` (client-direct)
- **Hub instance / Subject:** Target pull request, parked decision [occurrence identity](../../GLOSSARY.md#occurrence-identity) or tracker item
- **Permission:** Person's own unlocked forge/tracker credential (`ADR-0019`, `ADR-0023`); hub holds no personal write token
- **Preconditions:** Fresh readiness evidence (`now < readinessExpiresAtMs` for merges) or current occurrence digest (for parked-decision answers); explicit human confirmation
- **State transition / Durable decision point:** Direct write committed at the forge or tracker; hub subsequently observes it via `OP-SRC-01`–`OP-SRC-06`, deduplicates receipts in Inbox and dispatches follow-up or resumes parked work after dispatcher verifies actor, question occurrence and answer
- **Allowed effects:** Authoritative human merge, parked-decision answer, label change or `jig send` command
- **Transport / Route & Proof:** Direct HTTPS from browser/machine to forge/tracker under local unlock
- **Limits, Timeouts & Retries:** Governed by forge/tracker rate limits; Inbox deduplicates repeated answers for one occurrence
- **Coded failure modes:** Forge/tracker HTTP errors surfaced directly to the person; stale merge readiness disables the browser action locally before send
