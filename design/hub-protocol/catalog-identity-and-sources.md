# Operation catalog: Identity, sources and viewer surfaces

Detailed specifications for Boundaries 1, 2 and 3. See
[catalog.md](catalog.md) for the master index and field definitions, and
[README.md](README.md) for the three-layer framing and coded failure catalog.

## Boundary 1: Identity and management

### `OP-ID-01` — `epoch.fetch` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Dispatcher or private [integration runtime](../../GLOSSARY.md#integration-runtime) → Hub · `host` (dedicated bounded unauthenticated lane)
- **Hub instance / Subject:** Listener-bound `instanceId` · hub recovery epoch state
- **Permission:** Unauthenticated on the private `host` listener, isolated to a bounded concurrency/rate-limited lane so unauthenticated traffic can never starve authenticated recovery calls
- **Preconditions:** Caller supplies a fresh 128-bit random `challenge` (base64url, 22–64 chars) and its `expectedInstanceId` in `payload`
- **State transition / Durable decision point:** Read-only lookup of the external recovery-epoch anchor; no state mutation
- **Allowed effects:** Caller verifies hub Ed25519 signature over `(instanceId, recoveryEpoch, challenge, "epoch.current", 1, 200, sha256(body))` against its [pinned hub identity](../../GLOSSARY.md#pinned-hub-identity), confirms body/header agreement, rejects any `recoveryEpoch < clientHighestVerifiedEpoch`, and persists the higher `recoveryEpoch` locally. Grants no work or access authority.
- **Transport / Route & Proof:** `POST /v1/epoch` on `host` · Request unauthenticated (bound to `challenge`); reply signed with hub Ed25519 key (`X-Jig-Signature`)
- **Limits, Timeouts & Retries:** Body max 4 KiB; 2s deadline; safe to retry with a fresh `challenge` under full-jitter backoff; 60 requests/minute per address + dedicated lane cap
- **Coded failure modes:** `invalid-request`, `instance-mismatch`, `rate-limited`, `recovery-paused`, `hub-busy`, `internal-defect`

### `OP-ID-02` — `join.start` (`v: 1`)

- **Disposition / Scope:** `replaced` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Unenrolled dispatcher or private integration runtime → Hub · `host`
- **Hub instance / Subject:** Listener-bound `instanceId` · pending join `joinId`
- **Permission:** Unauthenticated on `host` (strictly rate-limited: 10 joins/hour per client address + hub-wide cap)
- **Preconditions:** Caller generated a persistent Ed25519 [host signing key](../../GLOSSARY.md#host-signing-key) (`publicKey` + `keyFingerprint`) and an ephemeral X25519 key (`encryptionPublicKey` + `encryptionKeyFingerprint`), pinned hub fingerprint out-of-band, and supplies `role` (`dispatcher | integration`), `hostMode` (`dispatcher | integration`), `hostKind` (`personal | shared`), `totalSlots` (`0..200`), `label`, `requestedScope` (`repositories`, `queues`, `integrationNamespaces`) and `challenge`
- **State transition / Durable decision point:** Hub inserts pending `hub_joins` row in directory partition with 8-character `userCode` (10-minute expiry, 5-failure lockout) and a separate secret `pollToken` (stored hashed); returns `join.started` (`joinId`, `pollToken`, `userCode`, `verificationUri`, `pollIntervalMs`, `expiresAtMs`, `challenge`)
- **Allowed effects:** Caller verifies hub signature against pinned fingerprint over echoed `challenge`, prints `userCode`, `verificationUri` and both key fingerprints (`keyFingerprint` and `encryptionKeyFingerprint`) for the approving operator
- **Transport / Route & Proof:** `POST /v1/join` on `host` · Reply signed by pinned hub key over `challenge`
- **Limits, Timeouts & Retries:** Body max 32 KiB; 2s deadline; `at-most-once-no-retry` (on lost reply, discard the unreceived join attempt—which expires automatically after 10 minutes—and start a fresh `join.start` with new keys and a fresh `challenge`; the host does so at most three times, each after a random wait between 500 ms and a ceiling that doubles from 2 s to 8 s, and never after `rate-limited`)
- **Coded failure modes:** `invalid-request`, `instance-mismatch`, `version-incompatible`, `rate-limited`, `recovery-paused`, `hub-busy`, `internal-defect`

### `OP-ID-03` — `join.approve` (`v: 1`)

- **Disposition / Scope:** `replaced` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Hub administrator → Server administrative CLI (`jig hub approve <code>`) · `local` (server OS user)
- **Hub instance / Subject:** Local server's bound `instanceId` · pending join `joinId` and target host/integration enrollment
- **Permission:** Operating-system hub administrator account (credentials kept strictly off dispatchers)
- **Preconditions:** Operator enters 8-character `userCode`, confirms **both** `keyFingerprint` and `encryptionKeyFingerprint` against the joining host's display, confirms `label`, `role`, `hostKind`, `totalSlots`, approved subset of `HostScope`, `ownerEligible` (`false` for `integration` or contributor hosts), and canonical `integrationGrants` (`sourceInstanceId`, `scope`, `factFamilies[]`) when `role === "integration"`
- **State transition / Durable decision point:** Under directory writer lock: validate, append to independent authorization ledger, then commit directory transaction signing `joinGrantToken` (binding `instanceId`, `joinId`, immutable `hostId`, `role`, `hostKind`, `ownerEligible`, `enrollmentGeneration`, `approvedScope`, `publicKey`, `encryptionPublicKey`, `grantExpiresAtMs`, and a single-use `redeemChallenge`)
- **Allowed effects:** Marks `joinId` approved for one redemption before expiry; grants no merge authority or write credentials
- **Transport / Route & Proof:** Local server admin CLI; hub Ed25519 signs `joinGrantToken`
- **Limits, Timeouts & Retries:** 5 failed code attempts lock out `joinId`; 10-minute expiry from `join.start`
- **Coded failure modes:** `invalid-request`, `not-found`, `outside-scope`, `host-conflict`, `recovery-paused`, `internal-defect`

### `OP-ID-04` — `join.status` (`v: 1`)

- **Disposition / Scope:** `retained` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Joining host or integration runtime → Hub · `host`
- **Hub instance / Subject:** Listener-bound `instanceId` · pending join `joinId`
- **Permission:** Secret `pollToken` issued by `OP-ID-02`
- **Preconditions:** `joinId` unexpired and not locked out; caller supplies `joinId`, `pollToken` and a fresh `challenge`
- **State transition / Durable decision point:** Read-only poll of `hub_joins` verifying `SHA-256(pollToken)`; returns `join.status` carrying `joinId`, `status` (`pending | approved | denied | expired`), echoed `challenge`, optional `retryMs`, and when `status === "approved"` both `joinGrantToken` and single-use `redeemChallenge`
- **Allowed effects:** Host verifies hub reply signature and `joinGrantToken` signature against pinned hub key before calling `OP-ID-05`
- **Transport / Route & Proof:** `POST /v1/join-status` on `host` · Reply signed by hub Ed25519 key over `challenge`
- **Limits, Timeouts & Retries:** Body max 4 KiB; 2s deadline; poll at most every 3s until 10-minute expiry
- **Coded failure modes:** `invalid-request`, `unauthorized`, `not-found`, `rate-limited`, `recovery-paused`, `internal-defect`

### `OP-ID-05` — `join.redeem` (`v: 1`)

- **Disposition / Scope:** `replaced` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Joining host or integration runtime → Hub · `host`
- **Hub instance / Subject:** Listener-bound `instanceId` · approved `joinGrantToken`
- **Permission:** Host Ed25519 signature (`hostProofSignature` in payload) over canonical UTF-8 bytes `jig-join-redeem-v1\n<instanceId>\n<recoveryEpoch>\n<sha256Hex(joinGrantToken)>\n<redeemChallenge>\n<hostKeyFingerprint>\n<encryptionKeyFingerprint>\n<initialIncarnation>` verified against `publicKey` bound in `joinGrantToken`
- **Preconditions:** Active `recoveryEpoch` in `X-Jig-Recovery-Epoch` header matches anchor (post-restore cancels in-flight grants), `joinGrantToken` unexpired and unconsumed, `initialIncarnation` is a fresh host boot incarnation token, `hostKeyFingerprint`, `encryptionKeyFingerprint` and `hubKeyFingerprint` match the approved join, and access/uniqueness/host-cap checks re-verify atomically
- **State transition / Durable decision point:** Under directory writer lock: validate, append to authorization ledger, then atomically consume `joinGrantToken`, write `hub_enrollments` with `grantRevision: 1`, `hostKind`, `totalSlots` and `activeIncarnation = initialIncarnation`, record `publicKey`, seal the new `credentialId` secret to `encryptionPublicKey` into `sealedCredential`, propagate `grantRevision: 1` to affected partitions, and return `join.redeemed` (`instanceId`, `hostId`, `activeIncarnation`, `credentialId`, `sealedCredential`, `grantRevision`, `grantExpiresAtMs`, `scope`)
- **Allowed effects:** Host decrypts `sealedCredential` with ephemeral X25519 private key, wipes ephemeral private key, persists credential (mode `0600`) and agreed `activeIncarnation` outside workspaces/backups, and proceeds to `OP-ID-06` using Layer 1 `X-Jig-Incarnation: <activeIncarnation>`
- **Transport / Route & Proof:** `POST /v1/join-redeem` on `host` · `X-Jig-Recovery-Epoch` header + payload `hostProofSignature` over `redeemChallenge` and `initialIncarnation`; hub-signed reply (`join.redeemed`, echoing `redeemChallenge` in `X-Jig-Nonce`)
- **Limits, Timeouts & Retries:** Body max 16 KiB; 5s deadline; `at-most-once-no-retry` single-use redemption: the Hub checks the deadline before each of the two commits, the host's partition and then the redemption, and starts neither once it has passed; a commit under way finishes, so a late request may leave the partition alone, which enrolls nobody. On a lost or late reply the host asks `OP-ID-04`: after `approved` it may redeem again (four requests in all; that answer can be older than a commit under way, and the hub then refuses the second redemption), but `rate-limited` ends the redemption at once, while a status poll waits it out until the join runs out; otherwise it reports `join-uncertain`; the operator revokes the named host via `OP-ID-09`, also if it is not listed, which ends an enrollment and withdraws an approval that is still unspent, so a request under way enrolls nobody, and the host runs a fresh `OP-ID-02` `join.start`
- **Coded failure modes:** `invalid-request`, `signature-invalid`, `stale-recovery-epoch`, `host-conflict`, `outside-scope`, `not-found`, `recovery-paused`, `internal-defect`

### `OP-ID-06` — `host.hello` (`v: 1`)

- **Disposition / Scope:** `replaced` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Enrolled dispatcher or private integration runtime → Hub · `host`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · enrolled `(hostId, incarnation)`
- **Permission:** Enrolled credential (`dispatcher` or `integration` role) + Layer 1 `RFC 9421` signature + current `recoveryEpoch`
- **Preconditions:** Caller supplies `hostMode` (`dispatcher | integration`), `packageDigest`, `protocolVersions[]`, `capabilities[]`, `ownerEligible`, optional `hostKind` (`personal | shared`), optional `totalSlots` (`0..200`), optional `localHeldSummary`, and optional `previousIncarnation` when cleanly restarting under a new boot incarnation with an intact persistent Ed25519 signing key
- **State transition / Durable decision point:** Checks tested-set compatibility, active `grantRevision`, `authorityGeneration`, `ownerEligible` and quarantine state. If `previousIncarnation` is supplied and matches the host's currently active incarnation (with a valid Ed25519 proof), runs the two-phase directory-to-work fencing protocol ([ordering-and-recovery.md § Host incarnation restart and fencing](ordering-and-recovery.md#host-incarnation-restart-and-fencing)) promoting Layer 1 `X-Jig-Incarnation` as the active incarnation and fencing `previousIncarnation` (`409 incarnation-fenced` on any subsequent call using the old incarnation; retired incarnations can never be reused). Retrying a committed advance after a lost reply is `state-idempotent` and returns `200 host.hello`. Returns reply `kind: "host.hello"` carrying `instanceId`, `hostId`, `incarnation`, optional `fencedIncarnation`, `grantRevision`, `grantExpiresAtMs`, `authorityGeneration`, optional `bindingAuthorityGenerations`, `recoveryEpoch`, `quarantineActive`, `quarantineEndsAtMs` (`null` if open), `scope`, `manifestDigest`, optional `lastJournalCheckpointSeq`, optional `lastAnchoredJournalSeq` and `lastAnchoredTipDigest` (exposing the hub's durable per-host journal chain anchor), and `serverTimeMs`.
- **Allowed effects:** Authorizes caller to run `OP-HOST-20` (`host.held-state`), `OP-HOST-19` (`host.resync`), `OP-HOST-01` (`host.feed`) or intake (`OP-SRC-05`–`OP-SRC-08`) within `approvedScope` and `grantRevision`. Incompatible version fails closed (`426`) and leaves work pending.
- **Transport / Route & Proof:** `POST /v1/hello` on `host` · Layer 1 `RFC 9421`; hub-signed reply
- **Limits, Timeouts & Retries:** Body max 32 KiB; 2s deadline; safe idempotent retry with fresh `RFC 9421` nonce; honors signed `503 hub-busy` `retryMs`
- **Coded failure modes:** `invalid-request`, `digest-mismatch`, `signature-invalid`, `signature-expired`, `nonce-reused`, `credential-revoked`, `credential-suspended`, `instance-mismatch`, `stale-recovery-epoch`, `incarnation-fenced`, `version-incompatible`, `quarantine-active`, `recovery-paused`, `hub-busy`, `internal-defect`

### `OP-ID-07` — `credential.refresh` (`v: 1`)

- **Disposition / Scope:** `replaced` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Enrolled dispatcher or integration runtime → Hub · `host`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · enrolled `credentialId`
- **Permission:** Active unexpired credential in its final 14-day rotation window (of 90-day lifetime) + Layer 1 `RFC 9421` signature + `idempotencyKey` (optional `newPublicKey` + `newKeyFingerprint` when rotating the host signing key, and optional fresh ephemeral X25519 `encryptionPublicKey` + `encryptionKeyFingerprint` when requesting sealed credential material)
- **Preconditions:** Enrollment not revoked/suspended; Layer 1 `X-Jig-Incarnation` matches active incarnation; owner scope still valid; `newPublicKey`/`newKeyFingerprint` and `encryptionPublicKey`/`encryptionKeyFingerprint` are paired (`dependentRequired`). Allowed during `quarantine-active` and a long recovery hold: staging keeps this enrollment, `grantRevision` and scope. First use of the replacement advances the grant revision without changing scope. Neither step extends the old credential or admits work or an effect.
- **State transition / Durable decision point:** Under directory writer lock: validate, append to authorization ledger, then stage **one** replacement `credentialId` (with new 90-day expiry, never extending old expiry), seal any rotated credential secret to the supplied `encryptionPublicKey` into `sealedCredential` (omitting `sealedCredential` when no `encryptionPublicKey` was provided), and return `credential.refreshed` (`credentialId`, `grantRevision`, `grantExpiresAtMs`, `rotatedKey`, optional `sealedCredential`, optional `priorCredentialGraceEndsAtMs`); predecessor is atomically invalidated on first authenticated use of the replacement
- **Allowed effects:** Host decrypts optional `sealedCredential` with its fresh ephemeral X25519 private key, wipes the ephemeral private key immediately, persists the staged credential atomically, and switches on next request; lost reply re-calls `credential.refresh` within window with a new `idempotencyKey` and fresh ephemeral X25519 key pair to overwrite the unactivated staged replacement
- **Transport / Route & Proof:** `POST /v1/refresh` on `host` · Layer 1 `RFC 9421`; hub-signed reply
- **Limits, Timeouts & Retries:** Body max 16 KiB; 2s deadline; max 6 refreshes/hour per host
- **Coded failure modes:** `invalid-request`, `signature-invalid`, `signature-expired`, `nonce-reused`, `credential-revoked`, `credential-suspended`, `stale-recovery-epoch`, `incarnation-fenced`, `outside-scope`, `rate-limited`, `recovery-paused`, `internal-defect`

### `OP-ID-08` — `host.leave` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Enrolled (or just-revoked) dispatcher or integration runtime → Hub · `host`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · specific `enrollmentGeneration` of `hostId`
- **Permission:** Layer 1 `RFC 9421` Ed25519 signature verified against `hub_enrollments.hostSigningPublicKey` or—sole exception after revocation—against `host_revocations.hostSigningPublicKey` for that exact `enrollmentGeneration`
- **Preconditions:** Host persisted local leave intent before sending and retains signing key until hub confirms revocation. Allowed during `quarantine-active` and a long recovery hold: leaving revokes this enrollment and releases its leases, admitting no work or effect.
- **State transition / Durable decision point:** Under directory writer lock: append `host-revoked` to authorization ledger, close affected partitions (`OP-EFF-07`), write `host_revocations` tombstone and audit row (`host-left`); if already revoked for that exact `enrollmentGeneration`, return `200` `{ status: "already-revoked" }` without touching any newer enrollment
- **Allowed effects:** Only after signed `200` (`revoked` or `already-revoked`) may host delete local credentials and clear pending leave intent
- **Transport / Route & Proof:** `POST /v1/leave` on `host` · Layer 1 `RFC 9421` (with current `recoveryEpoch`); hub-signed reply
- **Limits, Timeouts & Retries:** Body max 8 KiB; 5s deadline; retried persistently with fresh `RFC 9421` nonce until signed confirmation
- **Coded failure modes:** `invalid-request`, `signature-invalid`, `signature-expired`, `nonce-reused`, `instance-mismatch`, `stale-recovery-epoch`, `recovery-paused`, `hub-busy`, `internal-defect`

### `OP-ID-09` — `admin.revoke` (`v: 1`)

- **Disposition / Scope:** `replaced` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Hub administrator → Server admin CLI (`jig hub revoke <host|viewer|token>`) · `local` (server OS user)
- **Hub instance / Subject:** Server's bound `instanceId` · target `hostId`, `credentialId`, `viewerId` or `tokenId`
- **Permission:** Hub server OS administrator
- **Preconditions:** Target enrollment, viewer or viewer token exists (or idempotently already revoked)
- **State transition / Durable decision point:** Under directory writer lock: append to authorization ledger, block new admissions and reject active/staged credentials or viewer tokens, close held polls, disable old `grantRevision` and leases in every affected partition (`OP-EFF-07`), then commit revocation confirmation and durable fence
  - A host revocation, also a repeated one, moves that host's `reserved`, `possibly-started`, `running` and `possibly-sent` effects to `escalated` in the same transaction and recovery log entry, with the reason `host-revoked`. Each keeps its target. A host's own `host.leave` (`OP-ID-08`) does not
- **Allowed effects:** Immediately blocks future admissions and viewer reads. Never settles, releases or retries an effect; an administrator resolves each one (`OP-EFF-04`)
- **Transport / Route & Proof:** Local server admin CLI; audited in `hub_enrollment_audit`
- **Limits, Timeouts & Retries:** Idempotent; fails closed (`recovery-paused`) if external ledger append is unconfirmed
- **Coded failure modes:** `invalid-request`, `not-found`, `recovery-paused`, `internal-defect`

### `OP-ID-10` — `policy.sync` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Owner-eligible dispatcher holding live owner lease → Hub · `host`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · repository `repoId` default-branch policy
- **Permission:** Active `ownerLeaseId` + `ownerGeneration`, `ownerEligible: true`, `repoId` in `HostScope`, current `grantRevision`
- **Preconditions:** Triggered on initial owner-lease acquisition or whenever `host.feed` delivers `repo.default-branch-moved` (`OP-HOST-01`). Dispatcher supplies `idempotencyKey`, `repo`, `ownerLeaseId`, `ownerGeneration`, `defaultBranch`, `defaultBranchSha`, canonical `policyDigest` ([ordering-and-recovery.md § Canonical encodings](ordering-and-recovery.md#canonical-encodings-and-digest-definitions)), `policyVersion`, optional `mergeDelegated`, `allowedProcedures[]`, structured `policyRules` (`priorityOrder[]`, `overlapPolicy`, `serialGroups[]`, `batchPickupEnabled`, `maxBatchItems`), optional pinned `contextBundles[]` (`{ bundleId, repoId, commitSha, digest, role }` — immutable commit and content digest only, never mutable branch refs), and optional logical `requiredConnectors[]` (logical profile identifiers such as `mcp:org-knowledge-ro`, never raw web addresses, shell commands or credentials).
- **State transition / Durable decision point:** Hub validates closed `policy.sync` schema, verifies `ownerLeaseId` + `ownerGeneration` and `currentIncarnation`, stores policy snapshot and rules in repository partition, advances `evidenceRevision`, bumps work-partition `evaluationGeneration`, and returns `policy.synced` (`repo`, `policyDigest`, `acceptedAtMs`, `changed`)
- **Allowed effects:** Hub evaluator schedules tasks under this verified policy; missing, stale or conflicting policy leaves affected tasks waiting
- **Transport / Route & Proof:** `POST /v1/policy/sync` on `host` · Layer 1 `RFC 9421`; hub-signed reply (`policy.synced`)
- **Limits, Timeouts & Retries:** Body max 256 KiB; 5s deadline; idempotent by `(repoId, defaultBranchCommitSha, policyDigest)`
- **Coded failure modes:** `invalid-request`, `signature-invalid`, `outside-scope`, `owner-ineligible`, `lease-lost`, `stale-generation`, `grant-stale`, `stale-recovery-epoch`, `incarnation-fenced`, `payload-too-large`, `recovery-paused`, `internal-defect`

### `OP-ID-11` — `mode.verify` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `dispatcher` / `harness` / `hub`
- **Sender → Recipient / Audience:** Every publication entry point (hub, dispatcher, standalone local harness) → Owner-controlled forge/tracker mode registry · `outbound`; or the hub → its own store, with no request
- **Hub instance / Subject:** Stable `(forgeId, repoId)` or `(trackerInstanceId, trackerNamespace, itemId)`
- **Permission:** For a source that a registry binds, read access to that registry. For one that the hub's own store binds, none outside the hub: only the hub reads its store
- **Where the answer is:** One place per source. A registry that the operator's
  configuration names for the owner always decides alone, and a missing or
  unreadable one fails closed. Without such an entry the hub's own store decides
  for each owner it holds a binding of. For any other owner the hub looks for the
  conventional registry below. A confirmed `404` there means that this hub does not serve the source; it is never
  proof that the source is unmanaged. A store binding is a
  `ModeRecord` as below, and holds only while its owner is confirmed for the
  current `recoveryEpoch`: a restore ends the confirmation, and only an operator
  gives it again. An owner whose bindings moved into a registry is marked so
  in the store, which then answers for none of its sources. A source in which the
  hub read another hub's mark on a pull request (`jig:hub <instanceId>`) is
  stopped until the operator confirms its owner again. An owner whose named
  registry answered with a version that the store does not hold is marked as in a
  registry too. While an operator gives a repository back to another dispatcher,
  the binding still holds, so that a running attempt can publish, but the hub
  offers, claims and merges nothing new there; the binding ends once nothing is
  open. Other callers cannot read a hub's store
  ([ADR-0035](../../docs/adr/ADR-0035-a-hub-keeps-its-bindings-until-an-owner-adds-a-registry.md)).
- **Registry location, format and unambiguous proof of unmanaged status:**
  - **Discovery (never from repository checkout):** Each forge organization or
    personal namespace may host one protected, append-only registry repository
    named `<org>/.jig-hub-authority` (or an explicit administrator-configured
    org/enterprise forge custom property `jig_authority_registry` pointing to a
    protected repository + protected default branch) containing one immutable
    JSON file per stable numeric/opaque repository ID
    (`repos/<repoId>.json`) and per tracker namespace
    (`trackers/<namespaceHash>.json`), each recording `{ schemaVersion: 1,
    mode: "managed" | "unmanaged", pinnedInstanceId, authorityGeneration,
    updatedAtMs, priorDigest }`.
  - **Unambiguous proof of absence for never-enrolled standalone users (no narrow-token `404` bypass):**
    Because GitHub returns HTTP `404` for a private repository a narrow token
    cannot see and silently omits inaccessible repositories from list responses,
    neither a bare `404` on `<org>/.jig-hub-authority` nor absence from a
    repository list proves unmanaged status. Unmanaged status is accepted
    **only** when one of three verifiable proofs holds, or for a local run on
    the operator's statement below:
    1. an explicit owner-readable `mode: "unmanaged"` record in
       `<org>/.jig-hub-authority/repos/<repoId>.json`, **or**
    2. a confirmed `200` on `<org>/.jig-hub-authority` with a confirmed `404` on
       `repos/<repoId>.json` and confirmed absence of `org-default.json`, **or**
    3. a verified organization-owner or GitHub App installation metadata probe
       proving `repository_selection: "all"` (unrestricted all-repository
       visibility over `<org>`) together with a confirmed `404` on
       `<org>/.jig-hub-authority`.
    Otherwise, the caller fails closed with `authority-unverified`.
    For a repository of a personal account there is no organization to ask: the
    third proof is then the account's own token with the `repo` scope, which sees
    each of its private repositories, together with the confirmed `404`.
  - **The operator's statement (local runs only):** A person's own credential
    often cannot give the third proof: an organization may restrict what it
    sees, and a collaborator or a fine-grained token never sees everything. So
    where every place above answered and no registry was found, a caller that
    runs with a person's own credential accepts the operator's statement, for
    that owner's stable ID, that nobody runs a hub for the owner. It is kept in
    the operator's own file and never read from a checkout. Silence about the
    owner fails closed, and the refusal says what the statement means and to ask
    the owner first. The statement never overrules a registry that is
    shown under the conventional name, a property that names one, or a hub's
    mark. A GitHub App
    installation has no operator and needs one of the three proofs. What this
    gives up: a registry hidden from the credential is passed over, and so is
    one under another name, which is not searched for, whatever their records say
    ([ADR-0035](../../docs/adr/ADR-0035-a-hub-keeps-its-bindings-until-an-owner-adds-a-registry.md#amendments)).
  - **A hub without a registry (local runs):** Neither the third proof nor the
    operator's statement can show a hub that keeps the binding in its own store.
    So a caller that found no registry also reads the newest 100 open pull
    requests of the repository, and fails closed when one carries a hub's mark.
    The mark counts only on a pull request whose branch is in the repository
    itself and has the name a hub's publisher gives, with a publication marker
    directly above the mark. One from a fork or from another branch is passed
    over, since anybody can copy the text. Who wrote it is not checked, so
    anybody who may push such a branch can cause a refusal, never an admission.
    No mark is no proof of absence.
  - **What one local publication must prove:** the sources it writes to. A push
    and a write to a pull request touch a repository only, so they need the proof
    for that repository, and not one for a configured tracker that has none yet
    (Linear, Jira or a GitHub project board). A write to such a tracker and a
    whole local run still fail closed. So does a change of an issue, a label's
    definition or a milestone beside it, the start of a workflow, and any command
    that the rule does not name. A workflow's rerun is sent, because it repeats
    what a push started, although a workflow can write to a tracker. The other
    exception: a REST call to an existing number (its text, state, labels
    or comments) does not say whether that is an issue or a pull request, so it is
    held to the proof of its repository alone. It reaches no board. What this
    gives up: a person can push for a ticket that a hub works, where that hub
    binds the tracker but not the repository. A tracker that follows GitHub, as
    Linear does by the ticket's key in a branch or a pull request's title, may
    then move that ticket by itself.
  - **The address of a local publication:** a write over the forge's API is
    refused before the proof unless its address is in plain form and on the
    forge that is proven, so that the repository that is
    proven is the one written to.
  - **Fail-closed on uncertainty:** An HTTP `401`/`403`/`5xx`/timeout, a narrow
    token that cannot prove organization visibility (without the operator's
    statement), an unreadable or corrupt
    registry file, or a mismatch with a local hub profile never proves absence
    and fails closed with `authority-unverified`.
- **State transition / Durable decision point:** Read-only verification; caches verified `(mode, pinnedInstanceId, authorityGeneration, verifiedAtMs)` for bounded freshness (rechecked before every grant, launch and publication)
- **Allowed effects:** Confirmed unmanaged status permits `OP-WORK-09`; confirmed managed status permits only its filing of a new issue; confirmed managed match `(instanceId, authorityGeneration)` permits managed admission
- **Transport / Route & Proof:** Governed forge/tracker read (`ADR-0021`)
- **Limits, Timeouts & Retries:** 5s per-read deadline, 15s pass deadline; one governed read retry on transient transport failure; never fails open
- **Coded failure modes:** `authority-unverified`, `dependency-unavailable`, `rate-limited`, `deadline-passed`
- **Beside the frozen contract — `jira-claim.facts` and `jira-claim.stop` (`v: 1`):** `POST /v1/jira-claim/facts` and `POST /v1/jira-claim/stop` on `host`, Layer 1 `RFC 9421`, hub-signed reply, allowed during `quarantine-active`. A dispatcher that claims a Jira issue uses them:
  - **Who may ask and tell:** Only the host of the issue's latest attempt, by its `workId`, `attempt` and `leaseId`, also after that attempt ended. The hub takes the site, the project and the issue from that work ID, so a report about anything else cannot be written. The project has to be configured and bound in the hub's own store
  - **`jira-claim.facts`:** Up to 100 `leaseIds` that were found in markers. The reply has `stopped` (whether the project is stopped now), `confirmedAtMs` (evidence from before it is old: five minutes before the operator's last word that covers the project, because the hub's clock may run ahead of Jira's), `settled` (later evidence that this word covers all the same, with no time after the word) and `knownLeaseIds` (those of the asked leases that this hub gave out)
  - **`jira-claim.stop`:** One piece of `evidence`: its `reason` (`foreign-marker` or `unexplained-change`), Jira's numeric `id` of the comment or history entry, and `atMs`, for a comment the later of its creation and its last edit. If it is news, the hub offers and claims nothing new in that project until the operator confirms the owner, and refuses `effect.consume` for a launch there with `stale-revision`, so that an attempt which has not launched ends. While the owner waits for a confirmation after a restore, the hub keeps the evidence and the owner stays unconfirmed. The reply says whether the project is `stopped`. No report starts a project
  - **Limits, Timeouts & Retries:** Body max 16 KiB; repeating the same evidence changes nothing; the hub keeps 50 comments and entries for a project, each at its latest time, and of any others only that more came
  - **Coded failure modes:** `not-found` (no such lease of this host, an older attempt, other work than a Jira issue, a project that is not configured or not bound here, or a hub without these routes), `grant-stale`, and those of any signed host request. After each of them the claim ends without an agent

### `OP-ID-12` — `health.check` (`v: 1`)

- **Disposition / Scope:** `retained` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Viewer / CLI / Host → Hub · `feed`, `auth`, `host`
- **Hub instance / Subject:** Listener-bound `instanceId` · scoped hub health
- **Permission:** Viewer grant holding `health.read` capability (`feed`/`auth`, scrubbed by `fleetScope` via `filterHealthForGrant`) or enrolled host (`host`)
- **Preconditions:** Authenticated caller with valid `grantRevision`
- **State transition / Durable decision point:** Read-only inspection of partition freshness, job heartbeats, circuit-breaker holds, quarantine status and host staleness; returns `health.status` with `serverTimeMs`
- **Allowed effects:** Display and monitoring only; confers no authority
- **Transport / Route & Proof:** `GET /health` (`feed`/`auth`), `POST /v1/health` (`host`, Layer 1 `RFC 9421` + hub-signed reply)
- **Limits, Timeouts & Retries:** 2s deadline; safe idempotent retry
- **Coded failure modes:** `unauthorized`, `token-revoked`, `signature-invalid`, `stale-recovery-epoch`, `grant-stale`, `outside-scope`, `rate-limited`, `internal-defect`

The proposed cutover version of `health.status` requires
[`hubCircuitBreakers`](schemas/common.schema.json). Reuse it in
`viewer.snapshot` under `health` and in `viewer.batch` under `healthDelta`
when Health is requested and `health.read` is granted. Do not mix earlier
drafts or the [existing plugin](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/hub/README.md) with cutover
readers. Verify [package and message versions](../hub-interfaces.md#one-definition-for-each-message)
before activation. After release change the message version for any
incompatible shape, including added fields rejected by closed readers.

- Filter to the current grant and affected bindings **before** computing
  status, order or overflow. A host sees only its own authorized slice.
  Assign a distinct opaque `scopeId` to each visible registered breaker
  key, stable for the grant revision. Exclude quota identities,
  endpoint paths, raw errors, hidden bindings and lease credentials.
- Return up to 64 active `holds` in order of oldest `heldSinceAtMs`, then
  `scopeId`. Set `complete: false` on overflow or incomplete evidence.
  Either condition or a visible hold prevents `ok`. Preserve stronger
  quarantine and pause states. Only a fresh complete empty list establishes
  no visible holds. Absence of the field in a viewer summary means unknown.
- A new Health summary replaces the previous one. No `healthDelta` leaves
  the current summary unchanged. Drop it on grant loss or reset. Derive
  age and delay against `serverTimeMs`. On disconnect or reaching
  `nextProbeAtMs` or `probeExpiresAtMs`, mark the information stale and
  refresh. Never infer recovery from elapsed time. The
  [breaker transitions](../hub-resilience.md) alone decide admission.

### `OP-ID-13` — `viewer.token.manage` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Authenticated browser viewer or hub admin → Hub (`feed` / `auth` / server admin CLI) · `feed`, `auth`, `local`
- **Hub instance / Subject:** Listener-bound `instanceId` · short-lived scoped CLI/MCP viewer token (`tokenId`)
- **Permission:**
  - **Human tokens (`principalKind: "human"`):** Issued via `POST /feed/tokens/issue` by an authenticated human browser session (`feed` front-auth + CSRF, or `auth` session + CSRF) or server admin CLI. Max lifetime 24 hours; renewable within remaining grant via `POST /feed/tokens/refresh` (max 7-day rolling ceiling without fresh human sign-in). Carries `principalKind: "human"` so `work.release` can distinguish human callers from service automation.
  - **Service tokens (`principalKind: "service"`):** Issued exclusively by the server admin CLI (`jig hub token create --service <name> --repos ... --capabilities ...`), never by a browser session or dispatcher. Explicitly scoped to a subset of `capabilities[]` (never permitted to lift a human stop via `OP-VIEW-11`).
  - **Remote CLI / MCP access:** Remote CLI and MCP clients connect to `feed.listen` over a dedicated private HTTPS ingress presenting `Authorization: Bearer <token>` (requiring no `x-jig-front-secret`, while browser front headers remain restricted to the front socket/loopback).
  - **Revocation:** `POST /feed/tokens/revoke` (by owning viewer with CSRF, or token self-revoke) or `OP-ID-09` (`jig hub revoke token <tokenId>` / `jig hub revoke viewer <viewer>`), persisted in the write-ahead authorization ledger; revoked tokens fail immediately with `401 token-revoked`.
- **Preconditions:** Requested `capabilities[]` and optional `repositories[]` must be a subset of the issuer's active grant; raw token secret is returned **once** at issue/refresh and stored hashed (`SHA-256`) in the directory partition (never recoverable on replay)
- **State transition / Durable decision point:** Directory partition commits hashed token row (and write-ahead authorization ledger on revoke); supports four sub-operations:
  - `POST /feed/tokens/issue` (`viewer.token.issue` → `viewer.token.issued`, `at-most-once-no-retry`): accepts optional nonsecret `clientCorrelationId` (echoed in `viewer.token.issued` and `viewer.token.list` so concurrent issues with identical scope can be disambiguated after a lost reply), mints one token, and returns raw `token` once alongside `tokenId`, optional `clientCorrelationId`, `tokenClass`, `capabilities[]`, optional `repositories[]`, `grantRevision`, `expiresAtMs`, `serverTimeMs`. Optional `forAgent` (`{ createTopics, topics? }`, at most 50 topic IDs) makes it a token for an agent that the person talks to. Only the person's own signed-in session may send it (otherwise `outside-scope`), and a topic that is closed to the person or does not exist gives `not-found`, the same reply for both. Without it the token is a program's.
  - `POST /feed/tokens/refresh` (`viewer.token.refresh` → `viewer.token.issued`, `at-most-once-no-retry`): accepts `idempotencyKey`, `tokenId`, and optional nonsecret `clientCorrelationId` (echoed in `viewer.token.issued` and `viewer.token.list` so concurrent or lost refreshes are disambiguated unambiguously), rotates an unexpired token, and returns the new raw `token` once. On a lost reply, the **previous token remains valid** during a bounded rotation grace window of at most **`60_000` ms** (`min(refreshedAtMs + 60_000, priorTokenExpiresAtMs)`), strictly constrained to the same-or-narrower scope and immediately invalidated by `viewer.token.revoke` or any `grantRevision` narrowing; during that grace window the caller may call `viewer.token.list` and `viewer.token.revoke` to identify the orphaned replacement by `clientCorrelationId`, revoke it, and issue a fresh token cleanly.
  - `POST /feed/tokens/revoke` (`viewer.token.revoke` → `viewer.token.revoked`, `state-idempotent`): revokes `tokenId` in the authorization ledger and returns `tokenId`, `revokedAtMs`, `alreadyRevoked`. In the same transaction it ends the tokens that this one replaced and those that a refresh made from it.
  - `POST /feed/tokens/list` (`viewer.token.list` → `viewer.token.list`, `read-idempotent`): returns the caller's paged token metadata (`items[]` of `{ tokenId, clientCorrelationId?, tokenClass, capabilities, repositories?, createdAtMs, expiresAtMs, revokedAtMs }`, `page`, `serverTimeMs`) with zero raw secrets so a caller recovering from a lost issue/refresh reply can identify any orphaned `tokenId` by `clientCorrelationId`, revoke it, and issue a fresh token.
  - To a client that sends `x-jig-token-agent: 1`, the issue, refresh and list replies also say who each token is for: `forAgent` is `{ createTopics, namedTopics }`, with the number of named topics and never their names, or `null` for a program's token. Every other client gets replies without the field, because its closed schema would refuse them. A refresh request takes no such field: the new token keeps the terms of the one it replaces.
- **Allowed effects:** Authenticates `jig hub` CLI and `/mcp` tool calls strictly within the intersection of the token's declared scope (`capabilities[]`, `repositories[]`) and the principal's current live grant
- **Transport / Route & Proof:** `POST /feed/tokens/issue`, `POST /feed/tokens/refresh`, `POST /feed/tokens/revoke`, `POST /feed/tokens/list` (`feed`/`auth` with CSRF for browser writes) and local server admin CLI
- **Limits, Timeouts & Retries:** Max 20 active tokens per viewer; 2s deadline; `issue` and `refresh` are `at-most-once-no-retry` (on lost reply, call `viewer.token.list`, revoke any orphaned token via `viewer.token.revoke`, and issue a fresh token); `revoke` is `state-idempotent`; `list` is `read-idempotent`
- **Coded failure modes:** `invalid-request`, `unauthorized`, `token-revoked`, `csrf-failed`, `outside-scope`, `not-found`, `rate-limited`, `recovery-paused`, `internal-defect`

### `OP-ID-14` — `admin.stop-release` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Hub administrator → Server admin CLI (`jig hub stop --scope <repo|hub>` / `jig hub release --scope <repo|hub>`) · `local` (server OS user)
- **Hub instance / Subject:** Server's bound `instanceId` · repository (`scope: "repo"`) or hub-wide (`scope: "hub"`) stop and matching release
- **Permission:** Hub server OS administrator only (`admin.stop` and `admin.release` are never exposed on `/feed/*` or `/mcp`, preventing a single `work.operate` viewer token from stopping an entire repository or hub)
- **Preconditions:** Supplies `idempotencyKey`, `scope` (`repo | hub`), `targetId`, `operatorId`, bounded `reason`, and `stoppedAtMs` / `releasedAtMs`
- **State transition / Durable decision point:** Under directory and work-partition writer locks: append `admin.stop` / `admin.release` to external recovery log, commit durable repo/hub stop or release, invalidate active offers, and emit `work.stopped` (`scope: "repo" | "hub"`) on affected host feeds
- **Allowed effects:** Halts or resumes all automated work across a repository or hub with a clean symmetric admin release path
- **Transport / Route & Proof:** Local server admin CLI only (`admin.stop`, `admin.release`)
- **Limits, Timeouts & Retries:** Idempotent by `idempotencyKey`
- **Coded failure modes:** `invalid-request`, `not-found`, `key-reused`, `recovery-paused`, `internal-defect`

## Boundary 2: Source systems and hub

### `OP-SRC-01` — `webhook.github` (`v: 1`)

- **Disposition / Scope:** `retained` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** GitHub App webhook sender → Hub · `webhooks`
- **Hub instance / Subject:** Listener-bound `instanceId` + route-specific webhook secret · GitHub delivery
- **Permission:** `X-Hub-Signature-256` (`HMAC-SHA256`) verified over exact raw request bytes before JSON parsing. Because GitHub sends **no** signed delivery timestamp header and `X-GitHub-Delivery` is unsigned, `OP-SRC-01` binds duplicate/freshness decisions to the authenticated payload identity (repository and pull IDs, action, stable review or request and event identity where present, signed payload fields and body digest) and governed conditional re-reads (`OP-SRC-03`), treating `X-GitHub-Delivery` only as a diagnostic correlation hint.
- **Preconditions:** Raw body `<= 25 MiB`; repository in hub's configured scope
- **State transition / Durable decision point:** Under repository partition lock: atomically persist authenticated event fingerprint, advanced `latestSourceWatermark`, and a **resumable work-partition invalidation obligation** (`appliedToWork: false`) before returning `202`. A duplicate returns `200` without creating another obligation. A tracked branch push takes the separate **base-move decision** instead: it persists the base-move event and retires the stored mergeability of every open pull on that ref, each with its own resumable invalidation; the push itself is acknowledged with `202` without advancing a watermark or leaving a work-partition obligation on the pushed ref. The source scheduler carries unapplied obligations over by `sourceWatermark`, including on startup.
- **Allowed effects:** Marks the named item for a governed re-read (`OP-SRC-03`), which updates its source facts; invalidates affected merge comparisons on base/head or confirmed review changes, emits `pr.changed` / `repo.default-branch-moved` on host feed and `viewer.batch` on viewer feed. Never grants execution directly.
- **Transport / Route & Proof:** `POST /webhooks/github` on `webhooks` listener · `X-Hub-Signature-256`
- **Limits, Timeouts & Retries:** 25 MiB cap; 1s p99 ack target; failed deliveries redriven from GitHub delivery log
- **Coded failure modes:** `unauthorized`, `invalid-request`, `payload-too-large`, `rate-limited`, `recovery-paused`, `hub-busy`, `internal-defect`

Two review events can share a head and update time. Include the
authenticated occurrence ID and revision whenever the source supplies
them. Never collapse a dismissal and a submission into one notification.
A body digest can deduplicate identical refresh hints but cannot prove
event identity, completeness or recency. Recover facts missing from
notifications through `OP-SRC-03`. A replay cannot restore an approval.

### `OP-SRC-02` — `webhook.linear` (`v: 1`)

- **Disposition / Scope:** `retained` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Linear OAuth application webhook → Hub · `webhooks`
- **Hub instance / Subject:** Listener-bound `instanceId` + route-specific Linear webhook secret · delivery ID and issue occurrence
- **Permission:** `Linear-Signature` (`HMAC-SHA256`) verified over exact raw bytes before parse, **plus** freshness check strictly against Linear's signed JSON body field `webhookTimestamp` (within bounded replay window, default 5 minutes; no unsigned header fallback)
- **Preconditions:** Team/queue in configured served namespaces
- **State transition / Durable decision point:** Under tracker partition lock: atomically persist authenticated event key, advanced `latestSourceWatermark`, and a resumable work-partition invalidation obligation (`appliedToWork: false`) before returning `200` (the tracker retries and may disable its webhook on any other status). A duplicate returns `200` without creating another obligation. The source scheduler carries unapplied obligations over by `sourceWatermark`, including on startup.
- **Allowed effects:** Marks the named issue for a governed re-read (`OP-SRC-04`), which refreshes Work view priority/state/assignee and prompts hub eligibility evaluation
- **Transport / Route & Proof:** `POST /webhooks/linear` on `webhooks` listener · `Linear-Signature` + native Linear timestamp
- **Limits, Timeouts & Retries:** 25 MiB cap; 1s p99 ack target
- **Coded failure modes:** `unauthorized`, `invalid-request`, `payload-too-large`, `rate-limited`, `recovery-paused`, `hub-busy`, `internal-defect`

### `OP-SRC-03` — `source.github.read` (`v: 1`)

- **Disposition / Scope:** `retained` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Hub core → GitHub REST and GraphQL APIs · `outbound`
- **Hub instance / Subject:** Hub's read-only GitHub App installation (`Metadata: read`, `Pull requests: read`, `Checks: read`, `Issues: read`, no `Contents`) · repository or pull request
- **Permission:** Hub GitHub App installation token under `ADR-0021` governed transport
- **Preconditions:** Collapsed per-target hints (10s window), 10-minute active readiness check for every open PR candidate (including facts-route PRs without a drive), or hourly reconciliation sweep; budget available and circuit breaker closed
- **State transition / Durable decision point:** Under serialized partition lock + write-ahead recovery log for `evidenceRevision`: commits refreshed fact families (`headSha`, `baseSha`, `mergeability`, `checks`, `reviews`, `threads`, `labels`) with separate `sourceUpdatedAtMs` and `observedAtMs`, advances hub-owned `evidenceRevision`, clears stale merge commands on base/head change, and persists resumable work-partition invalidation
- **Allowed effects:** Authoritatively refreshes Work and Merge views and triggers evaluation; read-only (never mutates GitHub)
- **Transport / Route & Proof:** Governed HTTPS (`ADR-0021`) with conditional `ETag`/`If-Modified-Since` where supported
- **Limits, Timeouts & Retries:** Per-target cap/minute; one in-flight read per target; 10s deadline; max 1 retry on transient `unreachable`/`server-fault`
- **Coded failure modes:** `rate-limited`, `dependency-unavailable`, `deadline-passed`

Read the [approval evidence](#pull-request-approval-evidence) under
the existing installation grants, including changes to requests,
submitted reviews, dismissals and the effective decision where exposed.
Bind every page to the same pull, head, base and target branch. A
concurrent edit, moving comparison or lost page leaves affected facts
incomplete. Reconcile under the normal read budget. A validator for
the pull summary alone cannot refresh the lifetime of review evidence.

### `OP-SRC-04` — `source.linear.read` (`v: 1`)

- **Disposition / Scope:** `retained` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Hub core → Linear GraphQL API · `outbound`
- **Hub instance / Subject:** Hub's Linear OAuth application · served tracker namespace or issue
- **Permission:** Hub Linear application token under `ADR-0021` governed transport
- **Preconditions:** Refresh hint or hourly reconciliation sweep; budget available and circuit breaker closed
- **State transition / Durable decision point:** Commits normalized issue state, priority, assignee (tri-state), dependencies, estimate forecast, `actorAttribution` and explicit PR links; advances hub-owned `evidenceRevision` and persists resumable work-partition invalidation
- **Allowed effects:** Refreshes Work view and triggers hub pickup/priority evaluation; read-only
- **Transport / Route & Proof:** Governed HTTPS (`ADR-0021`)
- **Limits, Timeouts & Retries:** Bounded page size (halve on `too-costly`); 10s deadline; max 1 read retry on transient failure
- **Coded failure modes:** `rate-limited`, `dependency-unavailable`, `deadline-passed`

### Intake batch boundary

For `OP-SRC-05` through `OP-SRC-07`, send observations for one
authorized source partition per request. Resolve every tracker
`sourceInstanceId` and `namespace` to the same tracker partition,
or every forge or CI `sourceInstanceId` and `repo` to the same
repository partition. An omitted namespace must resolve unambiguously
from the integration binding. Check scope for every member before
accepting any. Reject an unauthorized or ambiguous binding with
`403 outside-scope` and a batch spanning authorized partitions with
`400 invalid-request` before appending anything. Send separate batches
with distinct identifiers across partitions.

Follow [batch replay ordering](ordering-and-recovery.md#source-batch-replay)
for the entire request, including stale observations.

### Delivery history

Within an accepted tracker observation, optional `deliveryHistory`
contains up to 64 events. Each has a stable `eventId` unique in that
list, a positive correction `revision` and source `occurredAtMs`.
A workflow event names the state entered. A scope event records a
commitment, the digest of the criteria and the entire set of required
pull requests at that change (up to 64 distinct identities). A new
commitment gets a new identity. A correction reuses its identity.
An empty set means confirmed empty. Resolve aliases before testing
uniqueness. References are claims in the tracker partition only.
They grant no repository access. Check both bindings before resolving
or disclosing a relationship.

`coverage: "complete"` means the authorized history from creation
through the reported source revision is present. Include the initial
state entry and every later transition with distinct occurrence
times. Reject a complete history with missing or ambiguous transitions
or a final entry that disagrees with `state`. Use `partial` for
a known gap and `unknown` when completeness cannot be assessed.
Within the batch byte limit, send fewer observations if necessary.
For longer histories send bounded partial lists at increasing source
revisions. Never truncate a scope into a smaller commitment. Omit
that event, report a gap and leave the metric unavailable. If no
event can be supplied, omit history. Neither omission nor a partial
list deletes retained events or proves first entry.

On a forge observation, optional `landed` requires `state: "merged"`.
It supplies the stable merge event, correction revision, actual
occurrence time and target commits immediately before and after the
merge. Do not substitute the proposed head or observation time.
Neither observation authorizes mutation. Apply the
[event revision rules](ordering-and-recovery.md#source-batch-replay)
for both kinds.

### Intake quota

Each integration credential may send 120 requests a minute and 64 MiB of
request bodies an hour, counted together across `OP-SRC-05` through
`OP-SRC-08`. Past either limit the Hub answers `rate-limited` with the
`retryMs` to the next minute or hour, records nothing and does not count the
refused request. The connector keeps the page and sends it again. The Hub
counts in memory, so a restart begins a new allowance.

The quota is also the growth bound of ordinary observations, which the Hub
does not remove yet. An accepted source revision adds one observation, at most
one approval decision, one invalidation and one row for each new event
revision. A stale report can add only event revisions the Hub has not seen and
one dispute for each subject until a trusted read settles it. Small reports can take about six times their
size once stored and indexed, so plan for up to 400 MiB an hour from a
credential that spends its whole quota. Incomplete approval histories have
[their own bounds](ordering-and-recovery.md#approval-replay).

### `OP-SRC-05` — `tracker.observed` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Private [integration runtime](../../GLOSSARY.md#integration-runtime) → Hub · `host`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · batch of 1..100 observations keyed by canonical `(trackerInstanceId, trackerNamespace, issueId)`
- **Permission:** Enrolled `role: "integration"` credential whose approved `integrationGrants` explicitly cover `(trackerInstanceId, trackerNamespace, "tracker-issue")`—rechecked against enabled `grantRevision` at commit + Layer 1 `RFC 9421` + current `recoveryEpoch`. Cannot claim work, launch sessions or approve writes.
- **Preconditions:** Connector supplies its own monotonic `sourceRevision` (distinct from hub-assigned `evidenceRevision`), `observedAtMs <= hubClock + 30s`, optional `issueKey`, `title`, `url`, normalized `workflowState` (`done | in-progress | queued | blocked | backlogged | cancelled`), `closedAtMs` (nullable integer; items closed within the hub's recent-done retention window—default 14 days—remain queryable for Epic Progress), optional `actorAttribution`, and tri-state optional fields (`epicId` and `parentIssueId`: `null` = confirmed standalone, omitted = unknown; `blockedBy[]` of `{ trackerInstanceId, namespace, issueId, issueKey }`: `[]` = confirmed unblocked, omitted = unknown; `assignee`: `null` = confirmed unassigned, omitted = unknown; `issueLabels[]`: `[]` = confirmed empty, omitted = unknown, preserving exact source spelling). Allowed during `quarantine-active` and a long recovery hold: records source observations only and admits no work, grant, lease or effect.
- **State transition / Durable decision point:** Under tracker partition lock: reject an equal `sourceRevision` whose canonical observation digest differs from the stored revision; the compared digest leaves out `observedAtMs`, so a later re-read of an unchanged revision is a repeat; count and ignore an equal revision only when that digest matches, and a lower revision as stale. For a higher revision, assign hub-owned monotonic `evidenceRevision` (persisted in write-ahead log), persist resumable work-partition invalidation obligation, and return `intake.accepted` naming assigned `evidenceRevision` per item
- **Allowed effects:** Unverified connector observations update display/hints only until a trusted tracker read/adapter confirms assignment or mutation preconditions at claim/publish
- **Transport / Route & Proof:** `POST /v1/intake/tracker` on `host` · Layer 1 `RFC 9421`; hub-signed reply (`intake.accepted`)
- **Limits, Timeouts & Retries:** Body max 1 MiB (1..100 observations/batch); [intake quota](#intake-quota) per credential; 5s deadline; reuse Layer 2 `id` and Layer 3 `idempotencyKey` together
- **Coded failure modes:** `invalid-request`, `digest-mismatch`, `signature-invalid`, `signature-expired`, `nonce-reused`, `credential-revoked`, `outside-scope`, `grant-stale`, `stale-revision`, `stale-recovery-epoch`, `incarnation-fenced`, `key-reused`, `rate-limited`, `payload-too-large`, `recovery-paused`, `internal-defect`

### `OP-SRC-06` — `forge.observed` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Private integration runtime → Hub · `host`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · batch of 1..50 pull-request observations keyed by canonical `(forgeId, repoId, pullId)`
- **Permission:** Enrolled `role: "integration"` credential whose `integrationGrants` cover `(forgeId, repoId, factFamilies)` rechecked at commit + Layer 1 `RFC 9421` + current `recoveryEpoch`
- **Preconditions:** Connector supplies monotonic `sourceRevision`, 40-char `headSha`/`baseSha`, `mergeableState`, `unresolvedThreadCount`, `observedAtMs <= hubClock + 30s`, optional `title`, `url`, `author`, `requestedReviewers[]`, `isDraft`, `commentCount`, `additions`, `deletions`, `changedFiles`, tri-state `pullLabels[]` (`[]` = confirmed empty, omitted = unknown, exact source spelling), `requiredChecksPassed`, `actorAttribution` and optional `approvalEvidence` under the `forge` fact family. Allowed during `quarantine-active` and a long recovery hold: records source observations only and admits no work, grant, lease or effect.
- **State transition / Durable decision point:** Under repository partition lock: reject an equal `sourceRevision` whose canonical observation digest differs from the stored revision; the compared digest leaves out `observedAtMs`, so a later re-read of an unchanged revision is a repeat; count and ignore an equal revision only when that digest matches, and a lower revision as stale. For a higher revision, assign hub-owned `evidenceRevision` (write-ahead logged), invalidate dependent readiness comparisons on head/base move, persist resumable work-partition invalidation, emit `pr.changed` and `viewer.batch`
- **Allowed effects:** Updates Work display and prompts refresh. Unverified connector observations **cannot** independently certify merge readiness (`ADR-0029`) or trigger follow-up from a `merged` claim until confirmed by a trusted source read (`OP-SRC-03` or trusted host/dispatcher forge verification at `OP-EFF-01`).
- **Transport / Route & Proof:** `POST /v1/intake/forge` on `host` · Layer 1 `RFC 9421`; hub-signed reply (`intake.accepted`)
- **Limits, Timeouts & Retries:** Body max 1 MiB (1..50 observations/batch); [intake quota](#intake-quota) per credential; 5s deadline; reuse Layer 2 `id` and Layer 3 `idempotencyKey` together
- **Coded failure modes:** `invalid-request`, `digest-mismatch`, `signature-invalid`, `signature-expired`, `nonce-reused`, `credential-revoked`, `outside-scope`, `grant-stale`, `stale-revision`, `stale-recovery-epoch`, `incarnation-fenced`, `key-reused`, `rate-limited`, `payload-too-large`, `recovery-paused`, `internal-defect`

### Pull request approval evidence

Use the same [evidence record](schemas/common.schema.json) for a
governed read and a private report. Bind it to the enclosing instance,
forge, canonical repository and pull, `headSha`, `baseSha`, `baseRef`,
source revision and observation time. Resolve repository aliases before
matching. If the branch or target cannot be established, omit the
record. Omission supplies no evidence and never clears history.

- `forgeDecision` is the directly reported effective result for that
  comparison. Preserve `approved`, `changes-requested`, `review-required`,
  confirmed absence (`none`) and `unavailable` separately. Report
  `decisionChangedAtMs` and a digest identifying the effective requirements
  only when observable. Never count reviews to manufacture the decision.
- `coverage` describes **history**. A complete list includes all relevant
  occurrences from creation through the observation. An empty complete
  list means known empty. Use `partial` for known gaps and `unknown`
  for uncertain coverage. A fresh, independently verified current
  decision remains useful even when earlier history is incomplete.
- Each event has a stable `eventId`, correction `revision` and actual
  `occurredAtMs`. Neither the occurrence nor decision change can follow
  the observation. Use immutable, source-scoped account IDs. Keep the
  reviewer separate from the actor requesting or dismissing a review.
  Preserve human, bot, app and unknown kinds. Only an independently
  authenticated run binding can identify a managed agent. Never trust a
  display name, comment body or connector claim as proof of identity.
- A request or renewed request has its own `requestId`. Removal names that
  request. A submitted approval, request for changes or comment gets
  a `reviewId` and names its author as reviewer. A dismissal or supersession
  identifies that original review. Reapproval requires a new review ID.
  Preserve the requested or reviewed commit, using null when unavailable.
  A withdrawal keeps the original reviewer and commit and cannot
  precede the original event. Missing originals require incomplete
  history. Never infer withdrawal from silence or a new push.
- Include reported requirement changes as distinct timed events with
  their effective digest. A changed digest alone cannot date a change.
  If attribution, timestamps or stable identity are unavailable, omit
  the affected occurrence, mark the gap and withhold the corresponding
  interval. Avoid fabricated identities for unsupported reviewer groups.

Fit up to 64 events per observation within the batch byte limit. Send
longer histories in partial slices using fresh batch keys, increasing
`sourceRevision` and current comparison facts. Each slice carries the same
`historySnapshot` digest, its zero-based page and total page count; only the
last page sets `complete: true`. `coverage` remains `partial`: the completion
marker says the connector delivered every page of that bounded snapshot, not
that the source history has no gaps. Retain the pages by snapshot digest and
withhold assembled-history conclusions until every page arrives and the final
marker is present. Never mark the last slice's coverage complete. Apply the
[approval replay rules](ordering-and-recovery.md#approval-replay) and
[storage boundaries](../hub-storage/evidence.md#pull-request-approvals).

Keep the forge decision, any effective human approval on this exact head
and Jig's own requirements independent. Evaluate the latter locally using
the [existing readiness rules](../../docs/adr/ADR-0029-merge-readiness-is-read-from-facts.md)
and trusted current policy. Neither a request nor an app comment supplies
human approval. A dismissed, superseded or older-head review remains
historical. A reviewer check cannot stand in for a person's approval.
This read-only record grants no review, dismissal, dispatch or merge
authority and does not change [delegated merge admission](../../docs/adr/ADR-0030-delegate-merges-at-the-certified-head.md).

### `OP-SRC-07` — `ci.observed` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Private integration runtime or external CI adapter → Hub · `host`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · batch of 1..100 observations keyed by `(sourceInstanceId, repo, provider, runId, runAttempt, headSha, checkName)`
- **Permission:** Enrolled `hostMode: "integration"` credential whose `sourceBindings[]` grant explicitly covers `(sourceInstanceId, scope, "ci")` and `ciProviders[]` rechecked at commit + Layer 1 `RFC 9421` + current `recoveryEpoch`
- **Preconditions:** Logs stay at source (only bounded `conclusionUrl` + status summary sent); `provider` in closed `ciProvider` enum; `runId` non-empty; `runAttempt >= 1`; `sourceRevision >= 1`. Allowed during `quarantine-active` and a long recovery hold: records source observations only and admits no work, grant, lease or effect.
- **State transition / Durable decision point:** Commits CI run observation in repository partition, advances hub `evidenceRevision`, persists resumable work-partition invalidation
- **Allowed effects:** Displays CI status and may prompt `ci.repair` evaluation; **cannot** certify a required check for merge readiness alone (`ADR-0029` / `ADR-0030`)
- **Transport / Route & Proof:** `POST /v1/intake/ci` on `host` · Layer 1 `RFC 9421`; hub-signed reply (`intake.accepted`)
- **Limits, Timeouts & Retries:** Body max 256 KiB (1..100 observations/batch); [intake quota](#intake-quota) per credential; 5s deadline; reuse Layer 2 `id` and Layer 3 `idempotencyKey` together
- **Coded failure modes:** `invalid-request`, `signature-invalid`, `credential-revoked`, `outside-scope`, `grant-stale`, `stale-recovery-epoch`, `incarnation-fenced`, `key-reused`, `rate-limited`, `payload-too-large`, `recovery-paused`, `internal-defect`

### `OP-SRC-08` — `intake.inventory` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Private integration runtime ↔ Hub · `host`
- **Hub instance / Subject:** Layer 1 `X-Jig-Instance-Id` · complete inventory reconciliation for one canonical `(sourceInstanceId, scope)`
- **Permission:** Enrolled `role: "integration"` credential covering the entire declared `(sourceInstanceId, scope)` rechecked at commit + Layer 1 `RFC 9421` + current `recoveryEpoch`
- **Preconditions (two-step Hub-bounded scan; both steps allowed during `quarantine-active` and a long recovery hold because a scan records or reconciles source observations only and admits no work, grant, lease or effect):**
  1. **Start boundary (`POST /v1/intake/inventory/start` → `intake.inventory.boundary`):**
     Connector requests a Hub-issued `scanBoundaryId`, `grantRevision`, and
     authoritative `baselineEvidenceRevision` (valid for 15 minutes) before
     enumerating the source.
  2. **Submit (`POST /v1/intake/inventory/submit` → `intake.accepted`):**
     Connector submits `idempotencyKey`, `scanBoundaryId`, `grantRevision`,
     `pageSeq` (strictly contiguous `1..totalPages`), optional `totalPages`
     (required equal to `pageSeq` when `complete === true`), `complete`
     (`boolean`), `consistencyMode` (`individually-confirmed` for Mode A |
     `consistent-snapshot` for Mode B), `presentIds[]` (max **500** item IDs
     per page), `snapshotToken`, and strict `oneOf` payload discrimination
     between two Hub-verifiable deletion modes:
     - **Mode A (`consistencyMode: "individually-confirmed"` — Hub-reachable sources):**
       Connector submits optional `candidateDeletions[]` (`{ subjectId,
       lastKnownSourceRevision, observedAbsentAtMs, scanBoundaryId }`) without
       fabricating any Hub digest. After receiving the complete contiguous page
       chain (`1..totalPages`), the **Hub itself** executes a governed direct
       source read (`OP-SRC-03` / `OP-SRC-04`) for each candidate deletion
       against the issued `scanBoundaryId`, scope and live `grantRevision`,
       records its internal `hubVerificationDigest` over `(scanBoundaryId,
       subjectId, sourceStatus, verifiedSourceRevision, grantRevision,
       verifiedAtMs)`, and commits deletion **only** for Hub-confirmed absences
       (any unconfirmed, unreachable or ambiguous `403`/`404` candidate remains
       `stale-unverified`).
     - **Mode B (`consistencyMode: "consistent-snapshot"` — private or offline sources with provider-signed snapshot):**
       Connector submits **zero unsigned per-row deletion claims** (schema
       forbids `confirmedDeletions` and `candidateDeletions` on Mode B) and
       attaches `providerSnapshotAttestation` (required when `complete: true`)
       carrying `{ providerId, sourceInstanceId, scope, scanBoundaryId,
       baselineEvidenceRevision, pageChainDigest, totalPages,
       completenessScope: "full-scope-complete", generatedAtMs,
       providerSignature }`. Here
       `pageChainDigest = sha256(page1Digest || ... || pageNDigest)`
       (each `pageKDigest = sha256(RFC 8785({ scanBoundaryId, pageSeq: K,
       presentIds }))`, and the digests are joined in their
       `sha256:<64 hex>` form) and `providerSignature` signs the exact `RFC 8785`
       canonical JSON bytes of `{ baselineEvidenceRevision,
       completenessScope: "full-scope-complete", generatedAtMs,
       pageChainDigest, providerId, scanBoundaryId, scope, sourceInstanceId,
       totalPages }` under the Hub-pinned provider signing key, cryptographically
       attesting that the contiguous pages `1..totalPages` of `presentIds[]`
       are the complete, visibility-verified live inventory for
       `(sourceInstanceId, scope)` at `generatedAtMs`. The **Hub itself derives
       deletions** strictly from the authenticated snapshot: any Hub-tracked
       row in `(sourceInstanceId, scope)` with `evidenceRevision <=
       baselineEvidenceRevision` absent from the verified union of `presentIds`
       across `1..totalPages` is deleted by the Hub.
     Unsigned connector per-row deletion claims are rejected by schema. Partial
     scans (`complete: false`) never delete rows. Authorization loss or
     ambiguous `403`/`404` reads are treated as `unknown` and never submitted as
     deletions.
- **State transition / Durable decision point:** Under partition lock: verify `scanBoundaryId` unexpired and `grantRevision` matches the issued scope and current enabled grant; record each page keyed by `(scanBoundaryId, pageSeq)`. On `complete: true`, **require** `totalPages === pageSeq`, verify every contiguous page `1..totalPages` was durably received with zero gaps (failing closed with `409 stale-revision` if any page is missing or reordered), and commit absent-row deletion **only** where `row.evidenceRevision <= baselineEvidenceRevision` and either (a) Mode A Hub-executed direct source read (`OP-SRC-03` / `OP-SRC-04`) confirms the candidate deletion and records the internal `hubVerificationDigest`, or (b) Mode B Hub-verified `providerSnapshotAttestation` (`providerSignature` verified against the pinned provider key over the canonical `RFC 8785` snapshot with `completenessScope: "full-scope-complete"`, matching `pageChainDigest`, contiguous `1..totalPages`, `scanBoundaryId`, issued `scope`, and live `grantRevision`) proves the row is absent from the authenticated live `presentIds` union. Where a private connector-only source lacks Mode B provider attestation and is unreachable by the Hub, the Hub **never** deletes on connector assertion—it marks absent rows `stale-unverified` and escalates for human confirmation.
- **Allowed effects:** Safely reconciles closed/deleted items without false deletion from shifting pagination, dropped pages or untrusted scans
- **Transport / Route & Proof:** `POST /v1/intake/inventory/start` and `POST /v1/intake/inventory/submit` on `host` · Layer 1 `RFC 9421`; hub-signed replies
- **Limits, Timeouts & Retries:** Body max 1 MiB (max 500 `presentIds` per page across contiguous multi-page chain); 10s deadline; idempotent by `(scanBoundaryId, pageSeq, idempotencyKey)`
- **Coded failure modes:** `invalid-request`, `signature-invalid`, `outside-scope`, `grant-stale`, `scan-boundary-expired`, `stale-recovery-epoch`, `incarnation-fenced`, `key-reused`, `payload-too-large`, `rate-limited`, `recovery-paused`, `internal-defect`

## Boundary 3: Dashboard, CLI and MCP

All `OP-VIEW-*` operations (except direct browser writes `OP-VIEW-14`) serve the
web/mobile app, the installed `jig hub` CLI and private MCP tools (`POST /mcp`
exposing JSON-RPC tool bindings over the exact same cutover schemas:
`hub_snapshot`—which also serves cutover Inbox reads via `views: ["inbox"]`—
`hub_host_capacity`, `hub_work_list`, `hub_work_show`, `hub_receipt_get`,
`hub_thread_get`, `hub_work_retry`, `hub_work_hold`, `hub_work_release`,
`hub_work_stop`, `hub_request_show`; dedicated `hub_inbox_list` is deferred to
post-cutover `OP-EXT-13`) through one shared set of hub operations. Every
response sets `Cache-Control: no-store` and carries `grantRevision`,
`grantExpiresAtMs` and `serverTimeMs`.

#### Reading pull request approvals

Project optional `approval` independently on each primary and linked pull
in snapshots, changes, lists, detail and watch. Its `target` reuses the
identity fields of `viewerMergeTarget` even while checking. Match the pull,
head, base branch and commit, and that pull's evidence revision. On a
primary pull match the row revision and any `mergeTarget` exactly. This
read supplies neither a merge target nor a way to submit a review.

- **Forge.** Show the independently confirmed `forgeDecision` for that
  `sourceRevision`, with `observedAtMs` and `expiresAtMs`. An explicit
  `none` differs from `unavailable`. Only the latter has null expiry.
  Enforce the [observation deadline](../hub-storage/evidence.md#pull-request-approvals)
  at emission. Never reconstruct the decision from
  requests, review counts, threads, checks or an unverified connector report.
- **Jig.** Read the [existing readiness rules](../../packages/harness/src/skills/drive-pr/lib/merge-ready.ts).
  Report a qualifying person's effective approval of this exact head in
  `humanHeadApproval`. Verify identity and repository association before
  reporting `present`, and require complete current visibility for `missing`.
  `jigReason` identifies where the rules require it (review witness,
  author, both or neither). Only `present` can satisfy that requirement.
  Keep `jigRequirement` unknown where the rule or its evidence is uncertain.
- **Wait.** `approvalWait` distinguishes another known blocker
  (`concurrent`) from `only-blocker`. The latter requires a confirmed
  outstanding approval and `blockersComplete: true`, with every other
  applicable rule checked and clear. Unread protections prevent that
  claim. Use `none` only when no approval is owed. With incomplete
  history, unavailable facts or expiry, leave the combined wait unknown.
  A fresh, independently verified decision can still be shown when older
  events are missing.

Only `work.show` includes the optional `approvalHistory` for the primary
pull at that same revision. Match its base branch and decision to the row.
The row may retain complete current evidence while a bounded or redacted
history is partial; never promote that history's coverage to make it match.
Apply source visibility and viewer grants before projecting events, identities,
roles, digests and summaries. Omit history if disclosure would reveal hidden
activity. Omission clears prior detail. See the [dismissal example](fixtures/accepted/viewer-approval.json).

#### Evidence for personal actions

The [viewer schema](schemas/viewer.schema.json) carries these optional
projections on snapshot and change feeds, and the same row fields on list,
detail and watch reads. Project from the authorized revision before paging.
Omit evidence that is missing, incomplete, unverified or outside the viewer's
scope. Replace entire rows and cards on change. Omission clears prior evidence
and disables the corresponding action. Never infer permission from a field.

- **Issue identity.** On a primary issue return `issueRef` with the same
  `issueKey` as the row. Join `blockedBy[]` and linked issues by
  `(trackerInstanceId, namespace, issueId)`. Only dispatch a verified
  issue after checking its tracker binding, blockers and eligibility.
- **Merge.** `mergeTarget` carries `forgeId`, `pullId`, `repoId`, `prNumber`,
  `headSha`, `baseRef`, `baseSha` and `evidenceRevision`. Repository,
  number and revision must match the row. Require `checking: false`,
  `mergeReadiness: "ready"` and a live `readinessExpiresAtMs`. On any
  change of head, base or readiness, drop the target and confirmation.
  Treat `mergeCommand` as display text only. Never offer this merge, sent
  with a token the browser holds, on a phone. A merge the Hub carries out
  ([merge-from-dashboard.md](../merge-from-dashboard.md)) may be asked for there.
- **Times.** `agentStartedAtMs` and `agentEndedAtMs` say when the agent of the
  newest attempt ran, from the host's `launch-started` and `launch-exited`
  proofs. A pull request without an attempt of its own tells of the attempt
  that opened it. A grant or an admission is no start, so without the proof
  the field is left out, never sent as zero. A start without an end is a
  running agent only while `state` is `running`. `approvalAskedAtMs` says
  since when a result waits for approval, and is left out once it does not.
  Send all three only to a viewer who may see the attempt's host and whose
  HTTP request accepts `application/json; profile="urn:jig:work-timing"`.
  Readers may ask an earlier Hub with this header and receive rows without times.
- **Model and repair rounds.** `agentModel` is the recorded launch model of the
  item's newest attempt, once its host proved that it started. Only a viewer
  who may see that host receives the model. `repairRounds` counts started
  repair attempts on a pull request the Hub opened, including zero when none
  started. For other items the count is omitted. Clients with the updated row
  schema request both fields with `X-Jig-Work-Run-Facts: 1`.
- **Account and last contact.** `agentAccount` is the configured account alias
  reported in the newest attempt's proved launch. `lastContactAtMs` is when the
  Hub last accepted a lease renewal, lease release, effect report or result
  for that attempt. A host-wide status report says nothing about an individual
  attempt. Each field is omitted when unknown and is returned only to viewers
  who may see the attempt's host and send `X-Jig-Work-Attempt-Contact: 1`.
  `agentAccount` is also omitted for a viewer whose `fleetScope` for the row's
  repository is `team-scoped`. What a host says of an attempt reaches such a
  viewer without the attempt's account and runner names. An agent's own words
  are repeated as written.
- **Holds and stops.** `holds` names up to 20 holds and stops in force that
  are aimed at the row's own work, oldest first. It is present while
  `blockerKinds` has `hold` or `stopped`, and empty when only a label or a
  control of related work holds the row. Each entry has a `holdId`, its `kind`
  (`hold` or `stop`), whether the Hub, an administrator or a viewer placed it
  (`placedBy`), and when it was placed and ends by itself, where recorded. The
  hold of a refused result or of an agent's question has the ID of its Inbox
  item. Every other `holdId`
  is a digest, so it never says which person placed the hold or what they
  called it. `work.release` takes the `holdId`, or its short name: `hold:` and
  the first 12 digits of the digest of the request ID, which chat lists.
  Clients with the updated row schema request the field with
  `X-Jig-Shown-Occurrence: 1`, and MCP replies always carry it.
- **The newest attempt.** `attempt` is the number of the item's newest attempt,
  running or ended, and absent before the first. A retry and the stop of an
  attempt name it. The same header requests it.
- **Review rounds.** `reviewRounds` describes the review rounds of a row's
  pull request: a pull row's own, or the last one the Hub opened for an issue
  row, when the row also links it. `count` is the number of rounds.
  `newComments` holds the new comments of the newest 20 at most, oldest first,
  and `comments` is the total. `openThreads` is the number left open at
  `openThreadsRound`, the last round that was sampled. A count is a number
  when it was measured, including zero, and otherwise says why not:
  `absent` (never read), `withheld` (the viewer may not see the evidence) or
  `withdrawn` (its evidence was erased). A total that leaves out an
  unmeasured round carries `partial`. The grants are those of `work.rounds`,
  and hidden evidence is withheld, never counted as less. List, detail,
  snapshot and changes send the same value, and a new review page sends the
  row again. A round reads `absent` until a source records its review pages.
  Clients request the field with `X-Jig-Work-Rounds: 1`.
- **Change areas.** `changeAreas` describes the areas a pull row's head
  changes, for a pull whose merge readiness the Hub reads. The areas are
  those of the change-area catalog that `.config/jig.yaml` names as
  `drive.change_areas_catalog`, both read at the comparison's base commit,
  named in `revision`; a repository that names none has `no-declaration`. The
  Hub reads each area's `paths` and `reviewRisk: high`, never guessing from
  path names. Each entry gives an area's added and removed
  lines, a renamed file counting under both of its names, and whether the
  area is high-risk. `highRiskAdditions` and `highRiskDeletions` count each
  file in a high-risk area once, whatever its other areas. `headSha` names
  the head the facts belong to: facts read at another head are not sent, and
  the row says `unknown` instead. `state: unknown` carries a `reason`
  (`no-declaration`, `invalid-declaration`, `declaration-unread`, or
  `files-unread` when the file list was not read in full or belongs to
  another head), carries no counts, and is never zero areas or zero
  high-risk lines. Clients
  request the field with `X-Jig-Work-Change-Areas: 1`.
- **Outside work and ready wait.** `openedOutside: true` says that an open
  pull row was neither opened by an attempt of the Hub nor handed over to it.
  Only `true` is sent: a row without it makes no claim, for example while the
  outcome of an opening on that branch is still unknown. `readySinceMs` is sent
  with `mergeReadiness: ready` alone. It is the time of the first read of the
  uninterrupted run of reads that found this head ready. A new head, a
  blocker, a hold, a stop or a running attempt starts the run again; a read
  that could not see every fact does not. The Hub keeps it in the record of
  each read, so a wait begins at the first read by a Hub that records it.
  Clients request both fields with `X-Jig-Pull-Standing: 1`.
- **Inbox.** For an actionable `needs-decision` card, project `decision`
  with matching `occurrenceId` and `questionDigest`, the station address
  (`receiver`), decision `key`, typed `destination` (pull in the card's
  repository or scoped tracker issue), stored `framingDigest` and the
  [retained decision](../../plugin/protocol/needs-and-answers.md)
  (`framing`, `parked-decision/v1`, at most 8192 UTF-8 bytes). Apply
  the retained strict decision check before projecting any choices.
  Use the [canonical address](../../plugin/protocol/addresses.md#the-form-of-an-address)
  for `receiver`. Match the repository and the drive or follow-up pull
  number, or the pickup tracker key, to the verified destination. Reject
  ambiguous option names and recommendations missing from the options.
  Carry the stored
  12-hex decision digest through redaction. Never reconstruct it from
  displayed text or truncate the hub's question digest to obtain it.
  When a framing cannot safely be shown in full, send only a summary.
  A question that an agent asked through the Hub carries `answerTo: "hub"`
  and is answered with `OP-VIEW-22`. Clients request these items with
  `X-Jig-Hub-Questions: 1`; others get nothing of them, because an older
  dashboard would send the answer to the forge. Its `destination` is the
  issue, or the merged pull request when a follow-up asks.

For `OP-VIEW-14`, resolve identities against the configured provider, never
against a supplied URL or command. Recheck the live target including both
commit identities or both decision digests and the selected option before
sending. Require a fresh confirmation on any change. Use the shared answer
builder and retained comment marker. Reconcile an unknown result before
another attempt. The [example snapshot](fixtures/accepted/viewer-action-evidence.json)
illustrates independent work and Inbox cards.

Complete CLI exit-code table (`jig hub * --json` / `--jsonl`):

| Exit code | Meaning and mapped coded failures |
| --- | --- |
| `0` | Valid answer returned or request durably recorded (distinguishes acceptance from completion) |
| `2` | Invalid CLI input, malformed JSON argument or invalid cursor (`invalid-request`, `invalid-cursor`, `cursor-invalid`, `payload-too-large`, `method-not-allowed`) |
| `3` | Authentication, CSRF, instance or authorization denied (`unauthorized`, `token-revoked`, `csrf-failed`, `instance-mismatch`, `outside-scope`, `grant-stale`, `grant-changed`) |
| `4` | Incompatible package/protocol version (`version-incompatible`) |
| `5` | Precondition, resource or state conflict (`not-found`, `unknown-target`, `stale-revision`, `key-reused`, `work-stopped`, `budget-exhausted`, `cursor-expired`) |
| `6` | Rate limit, transport, timeout or service-unavailable failure (`rate-limited`, `hub-busy`, `quarantine-active`, `recovery-paused`, `dependency-unavailable`, `deadline-passed`, `internal-defect`) |

### `OP-VIEW-01` — `viewer.hello` (`v: 1`)

- **Disposition / Scope:** `replaced` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Dashboard app, `jig hub` CLI or private MCP client → Hub · `feed` or `auth`
- **Hub instance / Subject:** Listener-bound `instanceId` · authenticated viewer session or scoped token
- **Permission:** Valid front header (`feed`), short-lived scoped viewer token (`feed`), or `__Host-jig_session` cookie (`auth`)
- **Preconditions:** Caller supplies `clientKind` (`browser | cli | mcp`), `protocolVersions[]`, and optional `packageDigest`
- **State transition / Durable decision point:** Read-only grant lookup returning `viewer.hello` with `instanceId`, `principalId`, `principalKind` (`human | service`), `fleetScope` (4-tier host visibility: `none` at cutover, `owned` at cutover for the individual's own hosts, `team-scoped` reserved for the post-cutover hierarchical teams extension covering team-member hosts plus shared team pool hosts without private workstation paths or host takeover controls, and `all` at cutover for fleet administrators), `capabilities[]` (closed subset of `["work.read", "health.read", "fleet.read", "work.operate", "fleet.admin", "work.merge", "teams.configure"]`, where `"work.merge"` is a separate grant that requires a recorded forge login and is returned only to the human’s dashboard session, `"teams.configure"` is a separate grant to a human who sees the whole fleet, which a token holds only when it names it, and `"fleet.admin"` is strictly separate from `"work.operate"`, `"work.read"`, `"health.read"` and `"fleet.read"` and is required—alongside `Origin` + `X-Jig-Csrf` on browser writes, `idempotencyKey` and immutable audit logging—for central host configuration `OP-EXT-18` and host ownership/team reassignment `OP-EXT-19`, never granted to `"work.operate"` or read-only team managers), `scopeDigest`, `grantRevision`, `grantExpiresAtMs`, optional `manifestDigest`, `serverTimeMs` and (for browser sessions on `feed`/`auth`) `csrfToken`, and, for a reader of the whole fleet, `workFilters` naming the optional `work.list` filters this hub answers (`endedOn`), and, for a page that asks with `x-jig-operate-repositories: 1`, `operateRepositories` naming where the person holds both `work.read` and `work.operate`, left out when that is every repository they read, and, for a person's page that asks with `x-jig-review-logins: 1`, `reviewLogins` naming their own login at each owner of the repositories they read, without the owners where the hub cannot tell
- **Allowed effects:** Initializes client state, clock-offset calculation (`serverTimeMs`), CSRF token and capability gating; rejects incompatible versions before any feed read
- **Transport / Route & Proof:** `POST /feed/hello` on `feed`/`auth` · Front header, scoped bearer token, or session cookie
- **Limits, Timeouts & Retries:** Body max 16 KiB; 5s deadline, as for the reads that follow it, since a Hub that is reading a long list answers nothing else; safe idempotent retry
- **Coded failure modes:** `invalid-request`, `unauthorized`, `token-revoked`, `outside-scope`, `version-incompatible`, `recovery-paused`, `internal-defect`

### `OP-VIEW-02` — `viewer.snapshot` (`v: 1`)

- **Disposition / Scope:** `replaced` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Dashboard app, CLI or MCP → Hub · `feed` or `auth`
- **Hub instance / Subject:** Listener-bound `instanceId` · viewer's authorized slice of Work, Merge, Inbox and Health
- **Permission:** Active viewer grant with `work.read` (and `health.read`/`fleet.read` for Health/fleet fields); `public` / `fleet` / `machine` field scrubbing applied before aggregation and serialization
- **Preconditions:** Valid `views[]`, optional `repoFilter`, optional `pageCursor` (keyset paging only; `offset` forbidden), optional `limit` (`1..200`, default `50`); zero upstream forge/tracker reads spent
- **State transition / Durable decision point:** Consistent snapshot read across partitions returning `viewer.snapshot` (with optional Layer 2 `meta` tracing block): HMAC-signed `cursor` bound to `(instanceId, principalId, grantRevision, scopeDigest, views, streamSeq)`—**page 1's `cursor` (pinned to the snapshot's starting `streamSeq`) seeds subsequent `OP-VIEW-03` (`viewer.changes`) polls once all pages finish so zero updates occurring during multi-page reads are lost**—`page` (`pageInfo: { limit, nextCursor, hasMore, watermarkRevision, totalEstimate }`), `streamSeq`, `scopeDigest`, `grantRevision`, `grantExpiresAtMs`, `serverTimeMs`, `rows[]` (each row carrying `workId`, `repoId`, optional `hostId`, `prNumber`, `issueKey`, `issueRef`, `mergeTarget`, `approval`, `title`, `url`, `state`, `evidenceRevision`, `updatedAtMs`, nullable `priority` `0..4`, `checking`, `readinessExpiresAtMs`, `mergeCommand`, tri-state `epicId`/`parentIssueId`/`blockedBy[]`/`assignee`/`issueLabels[]`/`pullLabels[]`, `workflowState`, `closedAtMs`, native PR stats `author`/`requestedReviewers[]`/`isDraft`/`commentCount`/`unresolvedThreadCount`/`mergeableState`/`ciStatus`/`additions`/`deletions`/`changedFiles`, first-class hub `driveState`/`blockerKinds[]`/`mergeReadiness`, and many-to-many `linkedIssues[]`/`linkedPulls[]`), `inbox[]` (carrying `inboxId`, `workId`, `repoId`, optional `occurrenceId`, `questionDigest`, `decision`, `category`, `summary`, `createdAtMs`) and `health` summary (with raw analytics fields preserved from cutover plus optional `hosts[]` of `hostCapacityEntry`, scrubbed per `OP-VIEW-15`)
- **Health account budgets:** `health.accounts` carries a budget once per provider and operator display name for declared shared accounts, and is present only for `fleetScope: "all"`. `health.capacityWaitUntilMs` is the earliest reset that can unblock work the viewer may see. When the viewer sends `X-Jig-Account-Details: 1`, `health.capacityWait` adds the count and repositories of that waiting work and, for `fleetScope: "all"`, the limited accounts blocking it.
- **Health sources:** `health.degradedSources` names each source with a read that the Hub still owes itself, that it cannot read now, or that it never listed to the end: a repository as `owner/name`, the issues of a separate tracker as `linear:owner/name`, both within the grant. It comes with `health.hubCircuitBreakers` for a viewer with `health.read`. Without that field an empty list says nothing about the sources; with it, an empty list says that none is short of facts.
- **Allowed effects:** Populates Work, Merge, Inbox and Health atomically; client enforces `hubNow < readinessExpiresAtMs` and `hubNow < grantExpiresAtMs` offline using `meta.serverTimeMs` / `payload.serverTimeMs` clock offset
- **Transport / Route & Proof:** `POST /feed/snapshot` on `feed`/`auth` · Front/token/cookie auth
- **Attempt decline.** `attemptDecline` is the recorded code and reason from
  the newest failed attempt. It is plain text, with control characters
  removed and a limit of 512 characters. Return it on Work rows and spent
  attempts in Inbox only to viewers who may see the attempt's host and send
  `X-Jig-Attempt-Decline: 1`. Omit it when no decline reason was recorded.
- **Writes of a follow-up.** `followupWrites` links what a merge's follow-up
  wrote to the tracker, also when it then failed: each write once, from every
  try of the newest attempt's host. Return it on Work rows only to viewers who
  may see that host and send `X-Jig-Followup-Writes: 1`. Omit it when nothing
  was written.
- **Paused priority lane.** `pausedLane` names the weighted priority lane
  (`core`, `tactical`, `peripheral` or `bug-other`) that is out of rotation and
  holds the pickup. `reason` says the lane is paused. Return the field on Work
  rows only while the pause holds the pickup and to viewers who send
  `X-Jig-Paused-Lane: 1`.
- **Limits, Timeouts & Retries:** Response max 4 MiB; p95 latency target 300 ms; 5s deadline; safe idempotent retry
- **Coded failure modes:** `invalid-request`, `cursor-invalid`, `unauthorized`, `token-revoked`, `outside-scope`, `grant-stale`, `grant-changed`, `rate-limited`, `recovery-paused`, `hub-busy`, `internal-defect`

### `OP-VIEW-03` — `viewer.changes` (`v: 1`)

- **Disposition / Scope:** `replaced` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Dashboard app, CLI or MCP ↔ Hub · `feed` or `auth`
- **Hub instance / Subject:** Listener-bound `instanceId` · viewer's subscribed feed from `cursor`
- **Permission:** Active viewer grant (`work.read`); rechecked at admission and again before releasing a held poll reply
- **Preconditions:** Valid HMAC-authenticated `cursor` matching `(instanceId, principalId, grantRevision, scopeDigest)`; optional `waitMs` in `0..30000`; optional `batchId` and `partIndex` when requesting continuation part `2..N` of a split batch
- **State transition / Durable decision point:** Long-poll wait up to 30s; answers immediately with `viewer.batch` carrying `cursor` (`null` on intermediate split parts `1..N-1`, non-null commit cursor on final part `batchPart === batchTotal`), optional `batchId`, `batchPart`, `batchTotal`, `streamSeq`, `scopeDigest`, `grantRevision`, `grantExpiresAtMs`, `serverTimeMs`, optional top-level `reset: true`, `updates[]`, `removals[]`, optional `inboxUpdates[]`, `inboxRemovals[]`, `healthDelta`, and optional `scopeInvalidation: { reason: "scope-changed" | "grant-narrowed" | "cursor-expired", removedRepositories?, removedHostIds? }`. When more than 200 row changes occur in one atomic revision, or the changes are too large for one reply (4 MiB at the client), the hub emits split part 1 with `cursor: null`, `batchId`, `batchPart: 1`, `batchTotal: N`; the client requests each subsequent part by passing `(cursor, batchId, partIndex: k)` and advances its saved `cursor` only after receiving part `N` with the non-null commit cursor. `streamSeq` stays strictly increasing across parts: part `k` carries part 1's `streamSeq` + `k` − 1, part 1's is greater than the last committed `streamSeq`, and the committed `streamSeq` is the final part's. The next revision is numbered above it; only a reply without changes may repeat the committed `streamSeq`. A client refuses any other numbering as an inconsistent batch. A client that sends `X-Jig-Inbox-Replaced: 1` may get `inboxReplaced: true`: `inboxUpdates[]` is then the whole Inbox, and the client first drops every item it has. The hub sends it when it no longer knows the Inbox the `cursor` stands for, as after a restart; a client that did not ask gets `reset: true` in that case. A client resuming from a saved `cursor` does not know the committed `streamSeq`, so it checks from the first batch it receives.
- **Allowed effects:** Client applies `updates`, `removals`, `inboxUpdates`, `inboxRemovals` and `healthDelta` atomically (using `repoId` and `hostId` to drop invalidated rows without marking occurrences settled) before saving `cursor`; rejects any late response with `grantRevision < latestSeen`
- **Transport / Route & Proof:** `POST /feed/changes` on `feed`/`auth` · 30s HTTPS long poll (40s HTTP deadline)
- **Limits, Timeouts & Retries:** Max 200 row deltas per part; normal empty reply is `200` success; immediate reconnect on success; jittered backoff on error; reload `OP-VIEW-02` on `reset: true` or `410 cursor-expired`; one viewer holds at most 24 of the 128 active-request slots, at most 8 of them `/feed/changes` requests; all `/feed/changes` requests together hold at most 96, so polls can never take the slots left for other requests, operator requests included; each continuation part counts as a `/feed/changes` request, and a client refused one restarts the batch from its saved `cursor`; a viewer over its own share gets a retryable `rate-limited`, and a request that finds the shared slots taken gets a retryable `hub-busy`, each with `retryMs`
- **Coded failure modes:** `invalid-request`, `invalid-cursor`, `unauthorized`, `token-revoked`, `instance-mismatch`, `outside-scope`, `grant-stale`, `cursor-expired`, `payload-too-large` (here it speaks of the reply: one row, or the Inbox, is larger than a reply can carry), `rate-limited`, `recovery-paused`, `hub-busy`, `deadline-passed`, `internal-defect`

### `OP-VIEW-04` — `work.list` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Dashboard app, `jig hub work list --json`, MCP `hub_work_list` → Hub · `feed` or `auth`
- **Hub instance / Subject:** Listener-bound `instanceId` · authorized work items queried with typed keyset paging, closed filters and deterministic sort
- **Permission:** Active viewer grant with `work.read` (`public` + scoped `fleet`/`machine` fields); **every filter, join, total estimate and sort evaluates strictly inside `(grantRevision, scopeDigest)` before returning any row or count**. Specifically, `filter.hostIds[]` is always intersected with the viewer's effective `fleetScope` **before** matching; unauthorized or unknown `hostIds` return empty results and never reveal whether a peer host exists or owns a run.
- **Preconditions:** Optional `limit` (`1..200`, default `50`), optional HMAC-bound `pageCursor` (no `offset` allowed; authenticates `(instanceId, audience, operation, principal, grantRevision, scopeDigest, queryDigest, watermarkRevision, seekTuple)` so switching operations, filters, sort or seek tuple fails closed, and the hub rechecks `grantRevision`/`scopeDigest` before emitting the constructed page), optional `sort[]` (1..4 `{ field: "updatedAtMs" | "closedAtMs" | "priority" | "driveState" | "prNumber" | "workId", direction: "asc" | "desc" }` with deterministic tie-breaker on `workId`), and optional closed `filter` (`repoIds[]`, `hostIds[]` max 20, `unclaimedOnly`, `issueKeys[]`, `pullRefs[]` `{ repoId?, prNumber }`, `epicIds[]`, `workflowStates[]`, `driveStates[]`, `blockerKinds[]`, `mergeReadiness[]`, `includeRecentlyDone`, `assignees[]`, `unassigned`, `authors[]`, `requestedReviewers[]`, `isDraft`, `issueLabels: { any?, all?, none? }` max 20 each, `pullLabels: { any?, all?, none? }` max 20 each, `titleContains` 1..128 chars plain substring/token match, `query` 1..128 chars `Cmd-K` lookup across `issueKey`/`prNumber`/`title`, `updatedAfterMs`, `updatedBeforeMs`, `closedAfterMs`) Optional `filter.endedOn` (`{ hostId, outcome: "completed" | "failed" | "aborted" }`) lists the items, open or closed, of that machine's attempts with that outcome in the last 24 hours, as its Last 24 hours figure counts them; only a reader with `health.read` or `fleet.read` and `fleetScope: "all"` may ask it (otherwise `outside-scope`), and `viewer.hello` names it in `workFilters`.
- **State transition / Durable decision point:** Read-only `PagedCollection<ViewerRowUpdate>` query returning `work.list` (with optional Layer 2 `meta`) carrying `items[]` (including many-to-many `linkedIssues[]`/`linkedPulls[]`, `epicId`, `blockedBy[]`, `driveState`, `blockerKinds[]`, `mergeReadiness`, native PR stats, distinct `issueLabels[]`/`pullLabels[]`), `page` (`{ limit, nextCursor, hasMore, watermarkRevision, totalEstimate }`), `scopeDigest`, `grantRevision`, `grantExpiresAtMs` and `serverTimeMs`; with `filter.endedOn`, `endedAttempts` (`{ attempts, items, partial? }`) counts the attempts on the listed items only, and `partial: true` says that the window holds attempts the reader may not see, without counting them
- **Allowed effects:** Display, `Cmd-K` lookup, Epic Progress and script inspection only; spends zero upstream reads
- **Transport / Route & Proof:** `POST /feed/work/list` (`feed`/`auth`) & `POST /mcp` (`hub_work_list`)
- **Limits, Timeouts & Retries:** Response max 1 MiB; 5s deadline; safe idempotent retry; changing `filter`/`sort` across pages fails with `400 cursor-invalid`; narrowing grant fails with `403 grant-changed`
- **Coded failure modes:** `invalid-request`, `cursor-invalid`, `unauthorized`, `token-revoked`, `outside-scope`, `grant-stale`, `grant-changed`, `rate-limited`, `recovery-paused`, `internal-defect`

### `OP-VIEW-05` — `work.show` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Dashboard app, `jig hub work show <workId> --json`, MCP `hub_work_show` → Hub · `feed` or `auth`
- **Hub instance / Subject:** Listener-bound `instanceId` · single `workId`
- **Permission:** Viewer grant with `work.read` covering target's repository/namespace; host execution detail scrubbed per `fleetScope`
- **Preconditions:** Valid `workId`
- **State transition / Durable decision point:** Read-only lookup returning `work.show` with `row`, `activeAttempt`, optional `approvalHistory`, optional `receiptIds[]`, optional `threads[]` (`{ threadId, threadRevision, status: "open" | "resolved", updatedAtMs }`, enabling callers to discover `threadId` before calling `OP-VIEW-08` `thread.get`), `scopeDigest`, `grantRevision`, `grantExpiresAtMs` and `serverTimeMs`
- **Allowed effects:** Read-only inspection; CLI outputs single versioned JSON object on stdout
- **Transport / Route & Proof:** `POST /feed/work/show` (`feed`/`auth`) & `POST /mcp` (`hub_work_show`)
- **Limits, Timeouts & Retries:** Response max 1 MiB; 5s deadline; returns `404 not-found` if work is outside scope to avoid disclosure
- **Coded failure modes:** `invalid-request`, `unauthorized`, `token-revoked`, `not-found`, `grant-stale`, `rate-limited`, `recovery-paused`, `internal-defect`

Viewers that send `X-Jig-Work-Ran-On: 1` receive optional `ranOn`, with a
display `name` or null and an optional `place` code in the form specified
by `OP-HOST-03`, under the shared-label exception in `OP-VIEW-15`. Any
viewer authorized to read the work item receives the shared host's
display name for its newest attempt; a personal host outside the viewer's
`fleetScope` returns `name: null`. The reply omits `ranOn` when the host is
unknown or the name to show is empty or a network address. The field
contains no host ID.

### `OP-VIEW-06` — `feed.watch` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `harness` / `hub`
- **Sender → Recipient / Audience:** `jig hub watch --cursor-file <path> --jsonl` ↔ Hub · `feed`
- **Hub instance / Subject:** Listener-bound `instanceId` · filtered viewer stream
- **Permission:** Short-lived scoped CLI viewer token (`OP-ID-13`) with `work.read` (never borrows dispatcher credential)
- **Preconditions:** Optional `--start-cursor` or readable `--cursor-file` (cursor max 4096 chars, bound to caller, hub, `scopeDigest`, filters and grant)
- **State transition / Durable decision point:** Emits closed JSON Lines records on stdout (`watch.snapshot` carrying `cursor`, `streamSeq`, `grantRevision`, `grantExpiresAtMs`, `scopeDigest`, `serverTimeMs`, `complete` (`boolean` indicating whether all authorized rows fit within the 500-row snapshot cap), and `rows[]` on initial load or after reset; `watch.batch` for each committed `viewer.batch`; and `watch.reset` with `reason` before re-snapshotting), flushes stdout, then atomically renames `--cursor-file`
- **Allowed effects:** Emits `watch.reset` + fresh `watch.snapshot` on cursor expiry or scope change; stops and discards withdrawn state with exit `3` on revocation; never widens scope on reconnect
- **Transport / Route & Proof:** HTTPS `POST /feed/snapshot` + `POST /feed/changes` on `feed` · Scoped bearer token
- **Limits, Timeouts & Retries:** 30s poll hold / 40s HTTP deadline; full-jitter reconnect backoff on transport error
- **Coded failure modes:** Same as `OP-VIEW-02` and `OP-VIEW-03`, mapped to CLI exit codes `0`, `2`, `3`, `4`, `5`, `6`

### `OP-VIEW-07` — `feed.receipt.get` (`v: 1`)

- **Disposition / Scope:** `retained` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Dashboard app, CLI or MCP (`hub_receipt_get`) → Hub · `feed` or `auth`
- **Hub instance / Subject:** Listener-bound `instanceId` · `(workId, receiptId)`
- **Permission:** Viewer must hold `fleet.read` capability and `fleet` visibility on the reporting host (`fleetScope: "owned"` for own host, or `fleetScope: "all"` covering host's full enrolled scope)
- **Preconditions:** Valid `workId` and `receiptId`
- **State transition / Durable decision point:** Read-only lookup (`kind: "receipt.get"`) returning `receipt.detail` (`receiptId`, `workId`, `repoId`, `attempt`, `outcome`, optional `summary`, `recordedAtMs`, `grantRevision`, `grantExpiresAtMs`, `serverTimeMs`); returns `404 not-found` (never `403`) when viewer lacks `fleet` visibility so existence is not disclosed
- **Allowed effects:** Read-only inspection; machine-local paths scrubbed if viewer lacks `machine` visibility
- **Transport / Route & Proof:** `POST /feed/receipt/get` (`feed`/`auth`) & `POST /mcp` (`hub_receipt_get`)
- **Limits, Timeouts & Retries:** Response max 512 KiB; 2s deadline; safe idempotent retry
- **Coded failure modes:** `invalid-request`, `unauthorized`, `token-revoked`, `not-found`, `grant-stale`, `rate-limited`, `recovery-paused`, `internal-defect`

### `OP-VIEW-08` — `feed.thread.get` (`v: 1`)

- **Disposition / Scope:** `retained` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Dashboard app, CLI or MCP (`hub_thread_get`) → Hub · `feed` or `auth`
- **Hub instance / Subject:** Listener-bound `instanceId` · `(workId, threadId)`
- **Permission:** Viewer grant with `work.read` covers target's repository; account metadata cleared from launch/outcome entries when viewer lacks `fleet` visibility on reporting host
- **Preconditions:** Valid `workId` and `threadId`
- **State transition / Durable decision point:** Read-only lookup (`kind: "thread.get"`) returning `thread.detail` (`threadId`, `workId`, `repoId`, `threadRevision`, `resolved`, optional `summary`, `grantRevision`, `grantExpiresAtMs`, `serverTimeMs`)
- **Allowed effects:** Display only; never exposes local `operator-conversation` records (`ADR-0014`)
- **Transport / Route & Proof:** `POST /feed/thread/get` (`feed`/`auth`) & `POST /mcp` (`hub_thread_get`)
- **Limits, Timeouts & Retries:** Response max 1 MiB; 5s deadline; safe idempotent retry
- **Coded failure modes:** `invalid-request`, `unauthorized`, `token-revoked`, `not-found`, `grant-stale`, `rate-limited`, `recovery-paused`, `internal-defect`

### `OP-VIEW-09` — `work.retry` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Dashboard app, `jig hub work retry`, MCP `hub_work_retry` → Hub · `feed` or `auth`
- **Hub instance / Subject:** Listener-bound `instanceId` · `workId` at `expectedEvidenceRevision`
- **Permission:** Caller holds both `work.read` and `work.operate` on the repository of the work; browser callers on both `feed` and `auth` must pass `Origin` + `X-Jig-Csrf`
- **Preconditions:** `idempotencyKey` (`1..128` chars), `workId`, `expectedEvidenceRevision` and the ended attempt that the caller was shown, by its number in `attempt` or by its Inbox item in `expectedInboxId`. Another newest attempt is refused with `409 stale-revision`, and a request that names none with `400 invalid-request`. Under work-partition writer lock: (1) check current access, `work.read` and `work.operate`, (2) check `(instanceId, caller, "work.retry", idempotencyKey)` and verify canonical digest—exact duplicate returns original `requestId` (`request.recorded`) even if `workId` has since advanced, (3) for a new key enforce `currentEvidenceRevision === expectedEvidenceRevision`, no active human stop and remaining retry budget
- **State transition / Durable decision point:** Serialized work-partition decision → write-ahead recovery log append (arguments, caller, key, revision, receipt, remaining budget) → local SQLite commit inserting durable `requestId` (`requestRevision: 1`) and incrementing `evaluationGeneration`; returns `request.recorded`
- **Allowed effects:** Schedules deterministic hub re-evaluation; **promises no launch**
- **Transport / Route & Proof:** `POST /feed/requests/retry` (`feed`/`auth`) & `POST /mcp` (`hub_work_retry`)
- **Limits, Timeouts & Retries:** Body max 16 KiB; 5s deadline; safe to retry with identical `idempotencyKey` and payload on lost reply (even across CLI/app/MCP clients as same caller)
- **Coded failure modes:** `invalid-request`, `unauthorized`, `token-revoked`, `csrf-failed`, `outside-scope`, `grant-stale`, `not-found`, `stale-revision`, `key-reused`, `work-stopped`, `budget-exhausted`, `rate-limited`, `recovery-paused`, `hub-busy`, `internal-defect`

### `OP-VIEW-10` — `work.hold` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Dashboard app, `jig hub work hold`, MCP `hub_work_hold` → Hub · `feed` or `auth`
- **Hub instance / Subject:** Listener-bound `instanceId` · `workId`
- **Permission:** Caller holds both `work.read` and `work.operate` on the repository of the work; browser callers on both `feed` and `auth` must pass `Origin` + `X-Jig-Csrf`
- **Preconditions:** `workId`, `expectedEvidenceRevision`, `idempotencyKey`, bounded `reason` (max 512 chars)
- **State transition / Durable decision point:** Serialized work-partition decision → write-ahead recovery log append → local commit placing durable hold on `workId`, cancelling unconsumed pending offers, recording `requestId`, incrementing `evaluationGeneration`, and emitting `work.stopped` (`reason: "hold"`) on `host.feed`
- **Allowed effects:** Prevents new `work.claim` and `effect.consume` admissions and signals running hosts to cancel workers via `OP-WORK-10`; does not recall an already-consumed effect
- **Transport / Route & Proof:** `POST /feed/requests/hold` (`feed`/`auth`) & `POST /mcp` (`hub_work_hold`)
- **Limits, Timeouts & Retries:** Body max 16 KiB; 5s deadline; idempotent by `idempotencyKey`
- **Coded failure modes:** `invalid-request`, `unauthorized`, `token-revoked`, `csrf-failed`, `outside-scope`, `grant-stale`, `not-found`, `stale-revision`, `key-reused`, `rate-limited`, `recovery-paused`, `hub-busy`, `internal-defect`

### `OP-VIEW-11` — `work.release` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Dashboard app, `jig hub work release`, MCP `hub_work_release` → Hub · `feed` or `auth`
- **Hub instance / Subject:** Listener-bound `instanceId` · `workId`
- **Permission:** Caller holds both `work.read` and `work.operate` on the repository of the work; **releasing a human stop (`OP-VIEW-12`) requires `principalKind === "human"`** (service tokens fail closed with `403 outside-scope`); browser callers on both `feed` and `auth` must pass `Origin` + `X-Jig-Csrf`
- **Preconditions:** `workId`, `expectedEvidenceRevision`, `idempotencyKey`, optional `reason` and optional `holdId`, the name of one hold or stop from the row or merge control that the caller was shown. A `holdId` that is no longer in force is refused with `409 stale-revision`. A request without a `holdId` lifts nothing, also when only one hold or stop is in force: it is refused with `409 work-stopped` and a reason that says how many there are and how to see and name them, or with `409 stale-revision` when there are none
- **State transition / Durable decision point:** Serialized work-partition decision → write-ahead recovery log append → local commit clearing that one hold or stop and no other, recording `requestId` and incrementing `evaluationGeneration`
- **Allowed effects:** Once nothing else holds the work, allows hub evaluator to re-evaluate `workId` for eligibility; promises no immediate launch
- **Transport / Route & Proof:** `POST /feed/requests/release` (`feed`/`auth`) & `POST /mcp` (`hub_work_release`)
- **Limits, Timeouts & Retries:** Body max 16 KiB; 5s deadline; idempotent by `idempotencyKey`
- **Coded failure modes:** `invalid-request`, `unauthorized`, `token-revoked`, `csrf-failed`, `outside-scope`, `grant-stale`, `not-found`, `stale-revision`, `work-stopped`, `key-reused`, `rate-limited`, `recovery-paused`, `hub-busy`, `internal-defect`

### `OP-VIEW-12` — `work.stop` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Dashboard app, `jig hub work stop`, MCP `hub_work_stop` → Hub · `feed` or `auth`
- **Hub instance / Subject:** Listener-bound `instanceId` · `workId` (carried across attempts, hosts and replacement tasks at the drive or stage scope)
- **Permission:** Caller holds both `work.read` and `work.operate` on the repository of the work (`principalKind === "human"` for human-stop scope); browser callers on both `feed` and `auth` must pass `Origin` + `X-Jig-Csrf`
- **Preconditions:** `scope` (`attempt | drive | stage` — repo-wide and hub-wide stops belong strictly to `OP-ID-14` `admin.stop`), optional `stage` (`pickup | drive | followup | steward`, required when `scope === "stage"`), `workId`, `attempt` (required when `scope === "attempt"`; a request without it is refused with `400 invalid-request`, and one whose attempt no longer runs with `409 stale-revision`), `idempotencyKey`, bounded `reason`. A drive or stage stop is about the work, whichever attempt runs
- **State transition / Durable decision point:** Serialized work-partition decision → write-ahead recovery log append → local commit recording durable stop, invalidating active offers, blocking future `work.claim` and `effect.consume` calls, returning `request.recorded`, and immediately emitting `work.stopped` on `host.feed` (and `work-stopped` on `lease.renew`)
- **Allowed effects:** Permanently blocks automated resumption until an authorized human executes `OP-VIEW-11` (`work.release`) and instructs running dispatchers to cancel active workers via `OP-WORK-10`; changing `workId` cannot clear the stop; already-consumed effects remain subject to reconciliation
- **Transport / Route & Proof:** `POST /feed/requests/stop` (`feed`/`auth`) & `POST /mcp` (`hub_work_stop`)
- **Limits, Timeouts & Retries:** Body max 16 KiB; 5s deadline; idempotent by `idempotencyKey`
- **Coded failure modes:** `invalid-request`, `unauthorized`, `token-revoked`, `csrf-failed`, `outside-scope`, `grant-stale`, `not-found`, `stale-revision`, `key-reused`, `rate-limited`, `recovery-paused`, `hub-busy`, `internal-defect`

### `OP-VIEW-13` — `request.show` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Dashboard app, `jig hub request show <requestId> --json`, MCP `hub_request_show` → Hub · `feed` or `auth`
- **Hub instance / Subject:** Listener-bound `instanceId` · durable `requestId`
- **Permission:** Caller must still hold current `work.read` access to the request's target repository; revoking access blocks even receipt lookup (`401`/`403`/`404`)
- **Preconditions:** Valid `requestId`
- **State transition / Durable decision point:** Read-only lookup returning `request.status` with `requestId`, `requestRevision`, `verb`, `targetId`, `state` (`recorded | applied | superseded | rejected | expired`), `recordedAtMs`, `updatedAtMs`, `grantRevision`, `grantExpiresAtMs` and `serverTimeMs`
- **Allowed effects:** Read-only progress tracking
- **Transport / Route & Proof:** `POST /feed/requests/show` (`feed`/`auth`) & `POST /mcp` (`hub_request_show`)
- **Limits, Timeouts & Retries:** Response max 32 KiB; 2s deadline; safe idempotent retry
- **Coded failure modes:** `invalid-request`, `unauthorized`, `token-revoked`, `outside-scope`, `not-found`, `grant-stale`, `rate-limited`, `recovery-paused`, `internal-defect`

### `OP-VIEW-14` — `browser.personal.write` (`v: 1`)

- **Disposition / Scope:** `retained` · `cutover`
- **Owner:** `hub` (UI framing) / external forge and tracker
- **Sender → Recipient / Audience:** Person in browser or on their own machine → Forge or Tracker directly · `outbound` (client-direct)
- **Hub instance / Subject:** Target pull request, parked decision [occurrence identity](../../GLOSSARY.md#occurrence-identity) or tracker item
- **Permission:** Person's own unlocked forge/tracker credential (`ADR-0019`, `ADR-0023`); hub holds no personal write token
- **Preconditions:** Fresh readiness evidence (`hubNow < readinessExpiresAtMs` for merges) or current occurrence digest (for parked-decision answers); explicit human confirmation
- **State transition / Durable decision point:** Direct write committed at the forge or tracker; hub subsequently observes it via `OP-SRC-01`–`OP-SRC-06`, deduplicates receipts in Inbox and dispatches follow-up or resumes parked work after dispatcher verifies actor, question occurrence and answer
- **Allowed effects:** Authoritative human merge, parked-decision answer, label change, `jig send` command, or cutover one-click dispatch (assigning/starting an item in the tracker under the person's own credential via `factory`). An optional post-cutover hub-mediated `work.dispatch` follows `OP-VIEW-09` (`work.retry`) exactly: requires `work.operate` capability (never granted to read-only team managers), exact `Origin` and `X-Jig-Csrf`, `idempotencyKey`, and `expectedEvidenceRevision`, returns `request.recorded`, and remains subject to hub policy, open `blockedBy[]` dependency checks, active stops, and `effect.consume`.
- **Transport / Route & Proof:** Direct HTTPS from browser/machine to forge/tracker under local unlock
- **Limits, Timeouts & Retries:** Governed by forge/tracker rate limits; Inbox deduplicates repeated answers for one occurrence
- **Coded failure modes:** Forge/tracker HTTP errors surfaced directly to the person; stale merge readiness disables the browser action locally before send

### `OP-VIEW-15` — `host.capacity` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Dashboard app, `jig hub fleet hosts --json`, MCP `hub_host_capacity` → Hub · `feed` or `auth`
- **Hub instance / Subject:** Listener-bound `instanceId` · paged summary of hosts visible under the viewer's `fleetScope`
- **Permission:** Viewer holds `health.read` or `fleet.read` capability; returned rows and fields are strictly filtered by the viewer's `fleetScope` tier and repository/team grant **before** computing workload-derived counts:
  - `fleetScope: "none"`: returns an empty list (`items: []`); no host existence is disclosed.
  - `fleetScope: "owned"`: returns only hosts owned by the caller (`ownership: "mine"`) plus shared hosts eligible for the caller's authorized repositories (`hostKind: "shared"`, `ownerPrincipalId: null`). On shared hosts, host-wide posture fields (`status`, `lastSeenAtMs`, `incarnation`, `packageSetStatus`, `totalSlots`, `limitedBy`, `accountWalls[]`, `circuitBreakerStates[]`) are visible, whereas workload-derived counts (`usedSlots`, `availableSlots`, `activeAttemptCount`, `unresolvedEffectCount`, `ownerLeaseRepos[]`, `metrics24h`) are computed strictly **after** intersecting with the caller's repository/team grant so hidden work on unauthorized repositories cannot be inferred by subtraction.
  - `fleetScope: "team-scoped"` (post-cutover teams extension): returns team-member hosts (`ownership: "team"`) and team shared hosts (`hostKind: "shared"`, `ownerPrincipalId: null`) with workload-derived counts computed strictly over `team subtree ∩ readRepositories`, omitting private workstation paths and host admin controls.
  - `fleetScope: "all"`: returns full fleet-wide capacity, occupancy and rolling 24-hour operational metrics across all enrolled hosts (`ownerPrincipalId: null` enforced by schema for `hostKind: "shared"`).
- **Preconditions:** Optional `limit` (`1..200`, default `50`), optional HMAC-bound `pageCursor` (no `offset` allowed; authenticated to `(instanceId, audience, "host.capacity", principal, grantRevision, scopeDigest, watermarkRevision, seekTuple)` and rechecked against live grant before reply emission)
- **State transition / Durable decision point:** Read-only `PagedCollection<HostCapacityEntry>` query returning `host.capacity` (with optional Layer 2 `meta`) carrying `grantRevision`, `grantExpiresAtMs`, `scopeDigest`, `serverTimeMs`, `items[]` (strict `oneOf` between `sharedHostCapacityEntry` requiring `hostKind: "shared"` and `ownerPrincipalId: null` vs `personalHostCapacityEntry` with `hostKind: "personal"`), and `page`
- **Slot reports:** `usedSlots`, `availableSlots`, and `totalSlots` are all null before the first report. A numeric zero means the host reported zero. A last report may be stale and is kept out of current totals. `ownerLeaseRepos[]` names only repositories of the caller's grant, whatever the `fleetScope`.
- **Last 24 hours:** `metrics24h` counts how each attempt ended. An attempt's duration and tokens come from the newest report of it that states them, and a run that reported neither takes its duration from the Hub's record of the launch. `tokenSummary` adds up the attempts that reported their tokens and is left out when none did. The whole field is left out while a duration or the slots in use are unknown, or when it rests on work outside the caller's grant. Only `fleetScope: "all"` gets it, because the slots in use tell of all the host's work.
- **Limit reason:** Viewers that send `X-Jig-Host-Capacity-Reason: 1` may receive optional `limitedBy` from the present host process in a capacity entry. This applies to Health snapshots and updates as well as capacity pages and uses the code form in `OP-HOST-03`. A viewer can omit codes it does not recognize.
- **Shared-label exception (`OP-VIEW-05` `work.show`):** `host.capacity` and `health.hosts[]` keep the `fleetScope` restrictions above unchanged. As a bounded exception on `OP-VIEW-05` (`work.show`), viewers that send `X-Jig-Work-Ran-On: 1` and hold `work.read` for the work item's repository receive optional `ranOn` for the host of its newest attempt, also after that host left: the shared host's current display `name` (never a `hostId`, slot count, status, or peer workload) and optional `place` code when known, or `name: null` for a personal host outside the viewer's `fleetScope`. A viewer whose `fleetScope` covers a personal host receives its name. A record whose host is unknown, or whose name to show is empty or a network address, omits `ranOn`.
- **Allowed effects:** Populates Fleet Health cards and host filter pickers without leaking cross-grant workload activity
- **Transport / Route & Proof:** `POST /feed/fleet/hosts` (`feed`/`auth`) & `POST /mcp` (`hub_host_capacity`)
- **Limits, Timeouts & Retries:** Response max 1 MiB; 2s deadline; safe idempotent retry; grant change between page construction and reply emission fails closed with `403 grant-changed`
- **Coded failure modes:** `invalid-request`, `cursor-invalid`, `unauthorized`, `token-revoked`, `outside-scope`, `grant-stale`, `grant-changed`, `rate-limited`, `recovery-paused`, `internal-defect`

### `OP-VIEW-16` — `merge.wish` (`v: 1`)

- **Disposition / Scope:** `new` · `later`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Dashboard app → Hub · `feed` or `auth`. The `jig hub` command line and MCP have no such verb
- **Hub instance / Subject:** Listener-bound `instanceId` · one pull request of one `workId`
- **Permission:** The `work.merge` viewer capability, which the build adds to `viewerCapability`; `work.operate` does not include it. `principalKind: human` through the person's own dashboard session. On `feed` the configured front must name the person, and on `auth` a Hub browser session cookie must vouch for them. A service token, a command-line token and an MCP token get `403 outside-scope`. The Hub refuses every wish (`403 effect-forbidden`) while a host that runs agents has not shown that they can neither read nor use such a session
- **Preconditions:** Same-origin session with exact `Origin` and `X-Jig-Csrf`; `expectedHeadSha`, `expectedBaseRef` and `expectedEvidenceRevision` still current (`409 stale-revision`); the optional `expectedOccurrenceId`, when sent, still names the merge control as it was shown, which covers its head and its evidence revision (`409 stale-revision`); `mode` still offered by the repository's policy (`409 stale-revision`); for a change to protected paths, `mode` is not `when-ready`, the browser's headers show a computer, `protectedPathsDigest` equals the digest shown, and the change has at most 50 protected paths, which is what one answer can show (`403 effect-forbidden`); a merge identity is set up (`403 effect-forbidden`); no live wish and no unresolved merge for this pull request (`409 exclusivity-held`); no hold or stop on the work (`409 work-stopped`); the head has not failed a merge check (`403 effect-forbidden`)
- **State transition / Durable decision point:** Records one [merge wish](../../GLOSSARY.md#merge-wish) with its mode, head, base, actor, time limit and recovery epoch, and returns `request.recorded`. The [dashboard-authorized effect contract](../merge-from-dashboard.md#how-it-merges) requires reservation and consumption through `merge.send` against current wish authority and evidence
- **Allowed effects:** Offers a merge check (`OP-WORK-11`) and then one dashboard-authorized merge at the wished head. A `when-ready` wish follows new heads that Jig itself pushed
- **Transport / Route & Proof:** `POST /feed/merge/wish` (`feed`/`auth`)
- **Limits, Timeouts & Retries:** Body max 8 KiB; 2s deadline; safe retry of an unanswered request with the same `idempotencyKey`. A request sent again after `stale-revision` has another payload and so takes a new key. A `merge` or `check-and-merge` wish ends after 1 hour, a `when-ready` wish after 7 days
- **Coded failure modes:** `invalid-request`, `unauthorized`, `token-revoked`, `csrf-failed`, `outside-scope`, `grant-stale`, `not-found`, `stale-revision`, `effect-forbidden`, `exclusivity-held`, `work-stopped`, `key-reused`, `rate-limited`, `hub-busy`, `recovery-paused`, `internal-defect`

### `OP-VIEW-17` — `merge.withdraw` (`v: 1`)

- **Disposition / Scope:** `new` · `later`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Dashboard app → Hub · `feed` or `auth`
- **Hub instance / Subject:** Listener-bound `instanceId` · the `requestId` of one merge wish
- **Permission:** `work.merge` or `work.operate` on the repository, `principalKind: human`; anyone who may stop the work may withdraw another person's wish
- **Preconditions:** Same-origin dashboard session with exact `Origin` and `X-Jig-Csrf`, using the same front or browser proof as `merge.wish`. No expected revision, so a moving pull request never blocks a withdrawal
- **State transition / Durable decision point:** Ends the wish with the reason `withdrawn` and returns `request.recorded`. Withdrawal and consumption in `merge.send` commit in the same partition, so one of them comes first: once the merge effect is consumed the answer is `409 already-consumed`. A wish that has already ended returns `request.recorded` again
- **Allowed effects:** Cancels a running merge check through `OP-WORK-10` and abandons an unconsumed reservation through `OP-EFF-08`
- **Transport / Route & Proof:** `POST /feed/merge/withdraw` (`feed`/`auth`)
- **Limits, Timeouts & Retries:** Body max 4 KiB; 2s deadline; safe retry with the same `idempotencyKey`
- **Coded failure modes:** `invalid-request`, `unauthorized`, `token-revoked`, `csrf-failed`, `outside-scope`, `grant-stale`, `not-found`, `already-consumed`, `key-reused`, `rate-limited`, `hub-busy`, `recovery-paused`, `internal-defect`

### `OP-VIEW-18` — `merge.show` (`v: 1`)

- **Disposition / Scope:** `new` · `later`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Dashboard app → Hub · `feed` or `auth`
- **Hub instance / Subject:** Listener-bound `instanceId` · up to 50 `workId`s
- **Permission:** `work.read`. A viewer without `work.merge` gets `button: "none"`, `whenReady: "unavailable"` and `unavailable: "not-permitted"`, with the waiting reasons still shown
- **Preconditions:** 1 to 50 distinct `workIds`
- **State transition / Durable decision point:** Read-only answer `merge.status` with one `mergeControl` for each pull request of the requested items: the button and switch on offer, what it waits for, the protected paths it changes, its live or most recent wish and its last merge check with whether that still holds (`current`). Only an answer for a single `workId` carries the check's findings and the protected paths themselves; a longer one carries their counts (`findingCount`, `total`). An answer for a single `workId` also names, beside `check-failed`, the failed checks the merge waits for (`failedChecks`, at most 20), beside `findings` the severe findings that the reviewer reports only in its summary (`openFindings`, at most 20, each a severity and a place), and beside `evidence`, what the Hub's last read of the pull request could not see (`unread`): a complete, trusted comparison with its base, the pull request's own state, its checks, the merge settings on its base, its review threads, the findings in the reviewer's summary or its reviews, whether GitHub can merge it, or a branch rule the read cannot list. `protectedPaths` holds the whole list or only its count, never both, and above 50 paths only the count. `digest` is the SHA-256 of the list as canonical JSON, sorted by code point; the app recomputes it and offers no confirmation when it differs
- **Allowed effects:** Display only. A shown button admits nothing; `merge.wish` evaluates everything again
- **Transport / Route & Proof:** `POST /feed/merge/show` (`feed`/`auth`). A wish or check changes without a new `evidenceRevision`, so the app asks again after every `viewer.changes` answer for the rows on screen that have a live wish, at most 30 seconds apart, and after each of its own commands. No feed message changes. Viewers that send `X-Jig-Merge-Wait-Reason: 1` may receive `waitReason` in a control's wish; others get the same answer without it, because an older app refuses the field. Viewers that send `X-Jig-Merge-Blockers: 1` or `2` may receive `failedChecks` and `unread`; others get the same answer without them, for the same reason. Only with `2` does an answer have `findings` and `openFindings`; others read `threads` in place of `findings`. Viewers that send `X-Jig-Shown-Occurrence: 1` receive `occurrenceId`, the Inbox item that a merge of this head answers, and the `holds` of each entry in `releases`
- **Limits, Timeouts & Retries:** Response max 1 MiB and 50 controls; 2s deadline; safe idempotent retry. `truncated: true` marks a cut answer. Items the grant does not cover are left out
- **Coded failure modes:** `invalid-request`, `unauthorized`, `token-revoked`, `outside-scope`, `grant-stale`, `rate-limited`, `recovery-paused`, `internal-defect`

### `OP-VIEW-19` — `work.publication.decide` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Dashboard app → Hub · `feed` or `auth`
- **Hub instance / Subject:** Listener-bound `instanceId` · one work item and attempt
- **Permission:** A human dashboard principal with repository-scoped `work.read` and `work.operate`. A bearer credential cannot decide. The installation enables these decisions only for hosts whose agent isolation has been verified against the dashboard.
- **Preconditions:** Exact `Origin` and `X-Jig-Csrf`. The current unpublished proposal has the named digest, which covers its commit, title, body and review material. The optional `expectedOccurrenceId`, when sent, names that proposal as it was shown, which covers its approval, its attempt, the exact preview and the last decision about it. A host may revise its preview and keep the approval it asked for, and another person may decide first, so an earlier state is refused with `409 stale-revision` in the deciding transaction. A protected change requires acknowledgement of the protected files. The same approval is available on phones and computers. Unknown or incomplete file evidence leaves approval on the host. A withdrawn or expired approval cannot authorize a push.
- **State transition / Durable decision point:** Record approval or withdrawal with its actor and time in the work partition and return `request.recorded`. The host feed carries `work.publication.approved` to the host holding the proposal. The publisher binds its push to the decision and the Hub checks it again with effect consumption. Withdrawal is refused once the push is consumed. The original CLI approval remains available.
- **Allowed effects:** One publication through the existing publisher effect ledger. No browser credential is sent to the host.
- **Transport / Route & Proof:** `POST /feed/work/publication/decide` (`feed`/`auth`).
- **Limits, Timeouts & Retries:** 8 KiB request, 5s deadline. Approval lasts one hour and ends on restore. Retry an unanswered decision with the same idempotency key.
- **Coded failure modes:** `invalid-request`, `unauthorized`, `csrf-failed`, `outside-scope`, `not-found`, `stale-revision`, `effect-forbidden`, `already-consumed`, `work-stopped`, `key-reused`, `rate-limited`, `recovery-paused`, `internal-defect`.

### `OP-VIEW-20` — `work.publication.show` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Dashboard app → Hub · `feed` or `auth`
- **Hub instance / Subject:** Listener-bound `instanceId` · one work item
- **Permission:** A human dashboard principal with scoped `work.read` and `work.operate`.
- **State transition / Durable decision point:** Read the publisher's bounded preview and current decision. A preview contains the exact title, body, commit, complete path list and the protected paths among them, with no diff. The dashboard lists the protected paths above the button, whose label says the result changes protected paths. Inspect the change in the pull request. Viewers that send `X-Jig-Shown-Occurrence: 1` receive `occurrenceId` with a preview. It is the one its Inbox item carries, and it changes with the preview and with each decision.
- **Allowed effects:** Display only. The decision operation checks eligibility again.
- **Transport / Route & Proof:** `POST /feed/work/publication/show` (`feed`/`auth`).
- **Limits, Timeouts & Retries:** 2s deadline. Safe to read again after a feed update or decision.
- **Coded failure modes:** `invalid-request`, `unauthorized`, `outside-scope`, `not-found`, `grant-stale`, `recovery-paused`, `internal-defect`.

### `OP-VIEW-21` — `work.dispatch` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Dashboard app → Hub · `feed` or `auth`
- **Hub instance / Subject:** Listener-bound `instanceId` · one open GitHub issue as work
- **Permission:** A human dashboard principal with scoped `work.operate` and `work.read` covering the issue's repository. A bearer credential cannot dispatch.
- **Preconditions:** Exact `Origin` and `X-Jig-Csrf`. The issue's `expectedEvidenceRevision` matches the Hub's current revision. An optional `attempt` names the newest attempt that the page showed, or `null` for none; when another attempt is the newest, the request is refused with `stale-revision` in the transaction that would record the offer, and a request without `attempt` is decided by the other preconditions alone. The Hub is not in recovery quarantine, no hold (`work.hold`, `work.stop`, or `jig:hold`), open blocker, active offer, open attempt, completion, published pull request, or exhausted attempt budget blocks the issue, and one eligible host is enrolled for its repository.
- **State transition / Durable decision point:** Checks replay for `(principalId, OP-VIEW-21, idempotencyKey)` first so retries return the original `request.recorded` receipt and never create a second offer. Serializes on the Hub's offer turn (`inTurn`) and atomically records one pickup offer, its `work.offered` host-feed event, and the keyed replay receipt in the work partition. Uses already-committed trusted issue evidence and the last known repository base when the Hub's GitHub read budget is exhausted so no GitHub read is spent waiting. Relay sends this command first and adds `jig:hub-pickup` on GitHub second (`ADR-0023` v1.2, `ADR-0019` v1.3).
- **Allowed effects:** One pickup offer on the enrolled host's feed. No forge write is performed by the Hub and no new credential is stored in the browser.
- **Transport / Route & Proof:** `POST /feed/work/dispatch` (`feed`/`auth`).
- **Limits, Timeouts & Retries:** 4 KiB request, 10s deadline. Safe retry with the same `idempotencyKey`.
- **Coded failure modes:** `invalid-request`, `unauthorized`, `csrf-failed`, `outside-scope`, `grant-stale`, `not-found`, `stale-revision`, `work-stopped`, `effect-forbidden`, `exclusivity-held`, `attempt-closed`, `budget-exhausted`, `key-reused`, `quarantine-active`, `dependency-unavailable`, `rate-limited`, `hub-busy`, `recovery-paused`, `deadline-passed`, `internal-defect`.

### `OP-VIEW-22` — `work.answer` (`v: 1`)

- **Disposition / Scope:** `new` · `cutover`
- **Owner:** `hub`
- **Sender → Recipient / Audience:** Dashboard app → Hub · `feed` or `auth`
- **Hub instance / Subject:** Listener-bound `instanceId` · one question that an agent asked about one issue, or about one merge that it follows up on
- **Permission:** A human dashboard principal with scoped `work.operate` and `work.read` covering the repository of that work. A bearer credential cannot answer.
- **Preconditions:** Exact `Origin` and `X-Jig-Csrf`. The named occurrence is the question that waits and has the named digest. The option is one of its options. The issue is as it was asked about, apart from its state, assignee, labels and priority. For a follow-up, the merge is the one it asked about. The host that asked passes the isolation check of `OP-VIEW-19`.
- **State transition / Durable decision point:** Records the option, the note, the actor and the time with the attempt that asked, lifts that question's own hold and stores a keyed receipt, all in the work partition. A hold or stop that a person placed stays. An option whose `next` is `hold` or `person` leaves the work held in the name of the person who chose it, until a person releases it. The next offer of the work carries the answer.
- **Allowed effects:** None on the forge or the tracker. The option is data for the next agent and widens nothing that its attempt may do.
- **Transport / Route & Proof:** `POST /feed/work/answer` (`feed`/`auth`).
- **Limits, Timeouts & Retries:** 8 KiB request, note of at most 1000 characters, 5s deadline. Safe retry with the same `idempotencyKey`. `hub-busy` while a change of the issue is announced and not read yet.
- **Coded failure modes:** `invalid-request`, `unauthorized`, `csrf-failed`, `outside-scope`, `not-found`, `stale-revision`, `effect-forbidden`, `grant-stale`, `key-reused`, `rate-limited`, `hub-busy`, `recovery-paused`, `internal-defect`.
