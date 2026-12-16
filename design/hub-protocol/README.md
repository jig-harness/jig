# Hosted hub communication protocol: design

**What problem this solves.** The [hosted hub](../hosted-hub.md) separates
workflow decisions (the [hub](../../GLOSSARY.md)), machine control and
publication (the dispatcher), isolated execution (the local harness and worker)
and human observation (the dashboard, command-line interface and private tools).
Without one complete, unambiguous wire and local invocation contract across all
boundaries, producers and consumers disagree about header proofs, retries,
sequence ordering, access narrowing and recovery after a lost reply—turning a
network blip into a duplicate launch, a double push or a stale dashboard action.

This directory is the Stage 2 communication protocol design required by
[hosted-hub.md § What to review before planning delivery](../hosted-hub.md#what-to-review-before-planning-delivery)
and
[hub-interfaces.md § Reviewing the complete protocol](../hub-interfaces.md#reviewing-the-complete-protocol).
It specifies every operation in both directions across all seven participant
boundaries, the strict three-layer framing, ordering and recovery rules,
annotated end-to-end transition traces, verification obligations by risk class,
a portable [TypeBox](../../GLOSSARY.md#typebox) blueprint ready for
`packages/protocol`, [JSON Schema](https://json-schema.org/draft/2020-12)
definitions and verified accepted and rejected message fixtures. It refines
[ADR-0016](../../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md)
(v1.11) without overturning it and changes no shipped plugin code.

## Specification map

| Document | What it covers |
| --- | --- |
| [README.md](README.md) | Listener topology, three-layer framing, retained external commitments, cutover boundary, common schema rules and coded failure catalog |
| [catalog.md](catalog.md) | Master operation index across all seven boundaries, field legend and explicit cutover retirements |
| [catalog-identity-and-sources.md](catalog-identity-and-sources.md) | Detailed specifications for Boundary 1 (Identity and management), Boundary 2 (Source systems and hub) and Boundary 3 (Dashboard, CLI and MCP) |
| [catalog-host-and-worker.md](catalog-host-and-worker.md) | Detailed specifications for Boundary 4 (Hub and dispatcher, including surviving tick and owner-lease duties) and Boundary 5 (Plugin, harness and worker) |
| [catalog-effects-and-extensions.md](catalog-effects-and-extensions.md) | Detailed specifications for Boundary 6 (Consequential actions and unified `effect.*`) and Boundary 7 (Cutover Slack and post-cutover extensions) |
| [ordering-and-recovery.md](ordering-and-recovery.md) | Complete identifier taxonomy, persistence-before-ack, expiry, reordering, reconnect, restore quarantine, grant-revision order, `effect.reconcile` and cutover migration |
| [traces.md](traces.md) | Annotated end-to-end transition traces for conflict repair, lost launch/push admission replies, viewer cursor/grant/base-move invalidation, hub restore and signed post-revocation leave |
| [verification-matrix.md](verification-matrix.md) | Per-operation risk classification, design-time vs implementation-time obligations, Quint/Lean proof scope and unverified assumptions |
| [typebox-blueprint.md](typebox-blueprint.md) | Portable TypeBox schema definitions ready for `packages/protocol` (design-only; adds no dependency) |
| `schemas/*.schema.json` | Strict Draft 2020-12 JSON Schemas derived from the blueprint |
| `fixtures/accepted/` and `fixtures/rejected/` | Concrete valid and hostile message fixtures checked against `schemas/*.schema.json` by [`tools/design/verify-hub-protocol.ts`](../../tools/design/verify-hub-protocol.ts) |

## Four-listener topology

The hub enforces structural listener isolation
([hub-enterprise-auth.md § Explicit listener isolation](../hub-enterprise-auth.md#explicit-listener-isolation)).
Each listener binds its own socket or address, mounts only its own route table,
binds every admitted request to one [hub instance](../../GLOSSARY.md#hub-instance)
and answers coded `404` for any path belonging to another listener. A caller
header, host header or JSON field can never select a different hub instance or
cross listener boundaries.

```mermaid
flowchart LR
  Forge["Forge / Tracker Webhooks"] -->|"HMAC + raw bytes"| W["webhooks listener (/webhooks/*)"]
  Disp["Enrolled Dispatcher"] -->|"RFC 9421 + recoveryEpoch"| H["host listener (/v1/*)"]
  Integ["Private Integration Runtime"] -->|"RFC 9421 + integration grant"| H
  Front["Private-Network Front / CLI / MCP"] -->|"Front header or scoped token"| F["feed listener (/feed/*)"]
  Browser["Browser / Phone (auth.mode: hub|both)"] -->|"__Host-jig_session + CSRF"| A["auth listener (/auth/*, /feed/*)"]
```

| Listener | Bound routes | Network placement | Caller authentication | Never serves |
| --- | --- | --- | --- | --- |
| `webhooks` (`webhooks.listen`) | `POST /webhooks/github`, `POST /webhooks/linear` (and future registered source adapters) | Loopback or private address behind outbound webhook tunnel | Source keyed-hash message authentication code (`HMAC`) verified over raw bytes before JSON parse; 25 MiB cap; per-source rate limit | `/v1/*`, `/feed/*`, `/auth/*`, dashboard pages |
| `host` (`host.listen`) | `POST /v1/epoch` (unauthenticated challenge-response), `POST /v1/join`, `POST /v1/join-status`, `POST /v1/join-redeem`, `POST /v1/leave`, and all enrolled `/v1/*` dispatcher and integration operations | Loopback (attached dispatcher), private network, or dedicated [TLS](../../GLOSSARY.md#tls) reverse proxy separate from the webhook tunnel | `RFC 9421` Ed25519 request signature + enrolled credential + current [recovery epoch](../../GLOSSARY.md#recovery-epoch); private [integration runtimes](../../GLOSSARY.md#integration-runtime) authenticate here under an `integration` namespace grant; every response is signed with the hub Ed25519 key | Human cookies, front headers, `/feed/*`, `/auth/*`, `/webhooks/*` |
| `feed` (`feed.listen`) | `GET /health`, `GET` / `POST /feed/*` (snapshots, 30-second [viewer feed](../../GLOSSARY.md#viewer-feed) long poll, work/request reads, cutover operator requests `work.retry`, `work.hold`, `work.release`, `work.stop`, private [MCP](../../GLOSSARY.md#mcp-model-context-protocol) tool endpoint) | Unix domain socket (`0660`/`0710`) or loopback + `x-jig-front-secret` behind a private-network front or private HTTPS proxy | Trusted private-network front header for browser views (`auth.mode: front | both`); short-lived scoped bearer token for `jig hub` [CLI](../../GLOSSARY.md) and private MCP clients (never a host credential or browser cookie) | `/webhooks/*`, `/v1/*`, `/auth/*` |
| `auth` (`auth.listen`, active when `auth.mode` is `hub` or `both`) | `GET /auth/login`, `GET /auth/callback`, `GET /auth/me`, `POST /auth/logout`, `POST /auth/logout-all`, `GET`/`POST /auth/enroll*`, `GET`/`POST /auth/hosts*`, `GET`/`POST /feed/*`, `GET /health`, dashboard static assets | Loopback behind TLS 1.2+ reverse proxy with `Strict-Transport-Security` | Verified `__Host-jig_session` cookie (`HttpOnly; Secure; SameSite=Lax; Path=/`) plus `Origin` + `X-Jig-Csrf` synchronizer token on every `POST`; front headers strictly ignored | `/webhooks/*`, `/v1/*` |

## Strict three-layer framing

Every network exchange on `/v1/*` and every versioned JSON protocol message
follows a strict three-layer split so transport proofs, logical message routing
and domain sequence ordering never blur or contradict each other.

### Layer 1: Transport and authentication context (`RFC 9421` headers)

On every enrolled `/v1/*` request (dispatcher or private integration runtime),
transport and authentication metadata lives **exclusively in HTTP headers** and
is **never duplicated in the JSON body**.

Required request headers on enrolled `/v1/*` calls:

| Header | Format and bounds | Meaning |
| --- | --- | --- |
| `X-Jig-Instance-Id` | `^[A-Za-z0-9._-]{1,128}$` | Pinned hub instance identifier expected by the caller; must match the listener's bound hub instance |
| `X-Jig-Credential-Id` | `^[A-Za-z0-9._-]{1,128}$` | Active enrolled host or integration credential identifier |
| `X-Jig-Incarnation` | `^[A-Za-z0-9._-]{1,128}$` | Monotonic or random per-boot incarnation of the calling process state |
| `X-Jig-Authority-Generation` | Positive decimal integer (`1..9007199254740991`) | Highest [authority generation](../../GLOSSARY.md#authority-generation) the caller has verified for the hub instance |
| `X-Jig-Recovery-Epoch` | Non-negative decimal integer (`0..9007199254740991`) | Current signed [recovery epoch](../../GLOSSARY.md#recovery-epoch) obtained via `POST /v1/epoch` |
| `Content-Digest` | `sha-256=:<base64>:` (`RFC 9530`) | Exact `SHA-256` digest of the raw request body bytes (before JSON parsing) |
| `Signature-Input` | `RFC 9421` Structured Field Dictionary (`jig=(...)`) | Declares covered components, `created`, `expires`, `nonce`, `keyid` and `alg="ed25519"` |
| `Signature` | `RFC 9421` Structured Field Dictionary (`jig=:<base64>:`) | Ed25519 signature over the `RFC 9421` signature base computed with the enrolled [host signing key](../../GLOSSARY.md#host-signing-key) |

Exact `RFC 9421` covered components required on every enrolled `/v1/*` request:

```text
jig=("@method" "@authority" "@path" "@query" "content-digest"
     "x-jig-instance-id" "x-jig-credential-id" "x-jig-incarnation"
     "x-jig-authority-generation" "x-jig-recovery-epoch");
    created=<unix-seconds>;
    expires=<unix-seconds>;
    nonce="<base64url-128bit>";
    keyid="<credentialId>";
    alg="ed25519"
```

Verification order at the `host` listener (fail closed at the first violation):

1. Enforce body byte limit while streaming (1 MiB on `/v1/*`; reject oversized
   requests with `413 payload-too-large` before buffering or parsing).
2. Require exact `X-Jig-Instance-Id` match against the listener's bound hub
   instance (`403 instance-mismatch`).
3. Require `X-Jig-Recovery-Epoch` to equal the external anchor's active
   recovery epoch (`409 stale-recovery-epoch`). Pre-restore signed requests are
   rejected here even when their `nonce` has never been seen.
4. Validate `created` and `expires`: `expires > created`,
   `expires - created <= 60` seconds, and `now` within `[created - 30s, expires + 30s]`
   (`401 signature-expired`).
5. Compute `SHA-256` over the raw request bytes and compare against
   `Content-Digest` in constant time (`400 digest-mismatch`).
6. Look up the enrolled signing public key by `X-Jig-Credential-Id` (or, solely
   for `POST /v1/leave`, its durable revocation tombstone) and verify the
   `RFC 9421` Ed25519 `Signature` over the exact covered components
   (`401 signature-invalid` or `401 credential-revoked`).
7. Atomically insert `(instanceId, credentialId, recoveryEpoch, nonce, expiresAtMs)`
   into the durable replay store (retained until `expiresAtMs` across restarts).
   A duplicate nonce fails closed with `401 nonce-reused` before JSON parsing.
8. Only after steps 1–7 pass may the handler parse the JSON body and validate
   Layers 2 and 3.

Retries of a logical operation must generate a **fresh** `RFC 9421` `nonce`,
`created`, `expires` and `Signature` while **reusing** the original Layer 2
message `id` (and Layer 3 `idempotencyKey` where applicable).

#### Signed hub response format (`/v1/*`)

Every response from the `host` listener—success, coded refusal, `503`
quarantine or load-shedding `retryMs`, and `POST /v1/epoch`—carries a hub
Ed25519 signature over the exact response tuple:

| Response header | Value |
| --- | --- |
| `X-Jig-Instance-Id` | Authenticated hub instance ID |
| `X-Jig-Recovery-Epoch` | Hub's active recovery epoch at signing time |
| `X-Jig-Nonce` | Echo of the request `RFC 9421` `nonce` (or the client `challenge` on `POST /v1/epoch` / `/v1/join*`) |
| `X-Jig-Public-Key` | Hub Ed25519 public key (base64url) matching the client's [pinned hub identity](../../GLOSSARY.md#pinned-hub-identity) |
| `X-Jig-Signature` | Ed25519 signature over canonical UTF-8 bytes `jig-hub-reply-v1\n<instanceId>\n<recoveryEpoch>\n<nonce>\n<httpStatus>\n<sha256Hex(rawBodyBytes)>` |

Clients verify `X-Jig-Public-Key` against their pinned hub fingerprint and
verify `X-Jig-Signature` over the exact raw response bytes **before** parsing
JSON or acting on any field. On `/v1/*`, clients honor only the signed
`payload.retryMs` and ignore unsigned HTTP `Retry-After` headers.

#### Transport framing on `feed`, `auth`, `webhooks` and local harness

- **`feed` and `auth`:** Carry caller identity in the trusted front header,
  scoped bearer token (`Authorization: Bearer <token>`), or `__Host-jig_session`
  cookie (+ `Origin` and `X-Jig-Csrf` on `POST`). Responses always set
  `Cache-Control: no-store` and carry `grantRevision` and `grantExpiresAtMs` in
  the Layer 3 payload so browsers and CLI clients reject late responses from an
  older or expired grant.
- **`webhooks`:** External senders deliver their native payload and signature
  headers (`X-Hub-Signature-256`, `X-GitHub-Delivery`, `Linear-Signature`,
  `Linear-Delivery`). The webhook adapter authenticates the raw bytes first,
  then translates into internal Layer 2/3 observations inside the hub.
- **Local plugin ↔ harness ↔ worker:** Runs over standard input and standard
  output (`stdin`/`stdout`) of an explicitly pinned standalone binary (no shell,
  no `PATH` search). Because there is no HTTP layer, Layer 2/3 JSON messages
  travel framed as bounded newline-delimited JSON records, and local
  authorization binds to the host's verified release manifest and operating
  system user boundary.

### Layer 2: Common JSON envelope

Every Jig-defined request, reply, feed event, error response and local
work-order message uses one closed top-level JSON envelope:

```json
{
  "kind": "work.claim",
  "v": 1,
  "id": "msg-01J9Z4K7Q8M2N3P4R5S6T7U8V9",
  "replyTo": "optional-request-id-on-replies-only",
  "payload": {}
}
```

| Envelope field | Type and bounds | Rules |
| --- | --- | --- |
| `kind` | String, `^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$` or `"error"`, max 64 chars | Lowercase dot-separated operation, reply or event name. Closed set registered in `packages/protocol`. |
| `v` | Safe integer, `>= 1` | Schema version of this `kind` (`1` at cutover). Independent of product version and Jig Protocol chapter version. |
| `id` | String, `^[A-Za-z0-9._-]{1,128}$` | Stable logical message identifier chosen by the sender. Reused unchanged across retries of the same logical message. |
| `replyTo` | Optional string, `^[A-Za-z0-9._-]{1,128}$` | Present on direct replies and coded error responses to correlate the answered request `id`; omitted on requests and unsolicited feed events. Never `null`. |
| `payload` | Closed JSON object (`additionalProperties: false`) | Operation-specific fields for `(kind, v)`. Contains no duplicated Layer 1 request headers. |

Error responses use `kind: "error"`, `v: 1` (with `replyTo` set to the request
`id` whenever the request envelope parsed far enough to provide one):

```json
{
  "kind": "error",
  "v": 1,
  "id": "err-01J9Z4K7Q8M2N3P4R5S6T7U8VA",
  "replyTo": "msg-01J9Z4K7Q8M2N3P4R5S6T7U8V9",
  "payload": {
    "code": "stale-revision",
    "reason": "work w7 advanced from evidenceRevision 42 to 43",
    "traceId": "tr-9f4c2a1b",
    "details": {
      "workId": "w7",
      "expectedRevision": 42,
      "currentRevision": 43
    }
  }
}
```

Transport/auth metadata from Layer 1 (`instanceId`, `credentialId`,
`incarnation`, `authorityGeneration`, `recoveryEpoch`, `nonce`, `created`,
`expires`, `contentDigest`) must not appear in Layer 2 or in request payloads on
`/v1/*`. Where a durable **grant term** or **local offline work order** must
bind an identity into its signed/local payload (for example, `work.granted`
recording the granted `hostId`, `incarnation`, `authorityGeneration` and
`grantRevision`, or local `stdin`/`stdout` work orders carrying
`authorityGeneration`), that field is an explicit part of the grant or local
contract, never a copy of the caller's HTTP header.

### Layer 3: Explicitly named payload sequence numbers

Bare `revision` or `seq` fields are prohibited in Layer 2 and Layer 3. Every
sequence counter inside `payload` carries an explicit domain name so readers
never confuse a source-fact revision with a host telemetry sample, a request
revision or an access-grant revision:

| Sequence field | Monotonic domain | Assigned by | Used in |
| --- | --- | --- | --- |
| `evidenceRevision` | Per target (`workId`, pull request or issue) inside one hub instance | Hub source/work partition | Source observations, `pr.changed`, `work.offered`, `work.claim`, `work.granted`, `work.result`, `effect.*`, work orders, `expectedEvidenceRevision` preconditions |
| `hostSampleSeq` | Per `(hostId, incarnation)` | Enrolled dispatcher | `host.status` resource and slot samples (replaces older samples from the same incarnation) |
| `requestRevision` | Per durable `requestId` | Hub work partition | `request.recorded`, `request.status` updates |
| `streamSeq` | Per feed partition or subscriber stream | Hub feed writer | `viewer.batch`, `host.batch`, `host.ack` cursor checkpoints |
| `evaluationGeneration` | Per target (`workId`) pending/eligibility evaluation | Hub work partition | `work.offered`, `work.claim`, `work.granted`, evaluator commit guards |
| `grantRevision` | Per viewer grant or per host grant (separate sequences) | Hub directory partition (mirrored to partitions) | `viewer.snapshot`, `viewer.batch`, `work.offered`, `work.granted`, `lease.renew`, `effect.reserve`, `effect.consume`, `scopeInvalidation` |

## External commitments retained at cutover

Cutover replaces the dispatcher tick, host-hub wire protocol and plugin-cache
launcher while **preserving** the external contracts that repositories, people,
forges, trackers and third-party readers already depend on:

1. **All twelve [Jig Protocol](../../plugin/protocol/README.md) chapters** keep
   their existing formats, markers and stability guarantees until any future
   versioned migration:
   - `drive-exits` (v2, stable) — drive end states and exit codes
   - `mailbox` (v1, stable) — working-tree mailbox directives and acknowledgements
   - `pr-labels` (v1, stable) — pull request status and command labels
   - `comment-markers` (v5, stable) — hidden markers on forge and tracker comments
   - `repo-commands` (v1, stable) — repository-supplied command contracts
   - `followup-claim` (v1, stable) — post-merge follow-up claim and result markers
   - `rule-matchers` (v1, stable) — configuration rule matchers
   - `addresses` (v1, provisional) — derived station addresses and `jig send` verbs
   - `forge-claims` (v1, provisional) — takeover, launch and merge-ready forge claims
   - `tracker-facets` (v1, provisional) — issue type, priority and size facets
   - `needs-and-answers` (v1, provisional) — parked decisions and structured answers
   - `steward-records` (v1, provisional) — steward submission record kinds
2. **Forge and tracker coordination records.** External claims, pull request
   ledger checkpoints, parked-decision markers and follow-up claims remain
   written by the trusted host publisher at cutover so humans and external
   readers keep full visibility ([hosted-hub.md § Who may publish](../hosted-hub.md#who-may-publish)).
3. **Inbound source webhooks.** `POST /webhooks/github` (read-only GitHub App,
   `X-Hub-Signature-256`) and `POST /webhooks/linear` (Linear OAuth app,
   `Linear-Signature`) stay compatible with existing installations.
4. **Human personal writes and chat bridge.** Direct browser personal writes
   ([ADR-0019](../../docs/adr/ADR-0019-the-dashboard-page-answers-as-the-person.md),
   [ADR-0023](../../docs/adr/ADR-0023-browser-actions-use-a-local-unlock.md))
   and the Slack notification webhook / Socket Mode chat bridge
   ([ADR-0022](../../docs/adr/ADR-0022-a-chat-bridge-turns-a-click-into-one-request.md))
   remain supported at cutover.

## Cutover boundary vs deferred capabilities

| Capability | Scope | Notes |
| --- | --- | --- |
| Four-listener isolated hub (`webhooks`, `host`, `feed`, `auth` skeleton) with embedded SQLite | `cutover` | `auth.mode: front` is default; `host` requires `RFC 9421` + `recoveryEpoch` |
| Unauthenticated hub-signed `POST /v1/epoch`, manual enrollment with dual-fingerprint confirmation, 90-day rotation, signed post-revocation `POST /v1/leave` | `cutover` | Retires bearer-only `/v1/*` and offline `OwnerReleaseProof` |
| Inbound GitHub & Linear webhooks + private integration runtime polling on `host` (`integration` grant) | `cutover` | Read-only observation intake only; no execution or write rights |
| Dashboard Work, Merge, Inbox, Health REST snapshots & 30-second viewer feed + `jig hub` CLI (`--json`/`--jsonl`/`--cursor-file`) + private MCP on `feed` | `cutover` | Includes `work.retry`, `work.hold`, `work.release`, `work.stop` and direct browser personal writes (`ADR-0019`/`ADR-0023`) |
| 30-second host feed (`pr.changed`, `work.offered`), explicit/piggybacked `host.ack`, non-blocking `lease.renew`, `work.result` and surviving owner-lease duties | `cutover` | Retires timer-based discovery tick; `work.claim` idempotently replays live `work.granted` |
| Standalone pinned local harness (`stdin`/`stdout`), worker isolation (no `leaseId` visible to worker), unmanaged local mode | `cutover` | Retires plugin-cache `plugin/runtime/launcher.ts` |
| Unified `effect.reserve`, `effect.consume`, `effect.status`, `effect.reconcile` (`launch`, `git.push`, `forge.write`, `tracker.write`, `pr.merge`) + `ADR-0030` delegated merge | `cutover` | Lost-reply auto-clear only via signed local-burn attestation or new incarnation + absence proof |
| Raw analytics evidence capture (forecasts, actuals, pass usage, review finding costs, transitions) | `cutover` | Captured from day one so history is never lost |
| Slack notifications and `ADR-0022` Socket Mode chat bridge | `cutover` | Retained with its named bridge-identity exception |
| Outbound workflow webhooks and signed delivery callbacks | `later` | Post-cutover extension (`OP-EXT-03`–`OP-EXT-06`) |
| Shared account slot pools (`slot-pools-v1`) | `later` | Post-cutover extension (`OP-EXT-07`–`OP-EXT-12`); managed mode supersedes offline starts (`F[h]`/`G[h]`) |
| Enterprise IdP human sign-in (GitHub OAuth / OIDC) and host self-enrollment | `later` | Post-cutover extension (`OP-EXT-13`–`OP-EXT-19`); aligned with `RFC 9421` + `recoveryEpoch` |
| Agent inbox and outbox context messages | `later` | Post-cutover extension (`OP-EXT-20`–`OP-EXT-22`); context-only, never grants authority |
| Advanced analytics comparison queries and paged JSONL exports | `later` | Post-cutover extension (`OP-EXT-23`–`OP-EXT-25`) |
| Production PostgreSQL adapter | `later` | First infrastructure priority after cutover; logical schema designed in Stage 3a |

## Common schema and wire rules

1. **Field and token naming.** Every Jig-defined JSON field uses
   [lower camel case](../../GLOSSARY.md#lower-camel-case) (`workId`, `headSha`,
   `ciStatus`, `grantExpiresAtMs`). Closed objects set
   `additionalProperties: false`: `work_id` is rejected even when `workId` is
   absent. No aliases and no case conversion on input. External source payloads
   are translated explicitly at source adapters after authenticating raw bytes.
   Opaque map keys and external identifiers pass through unmodified.
2. **Time and duration units.** Every timestamp in new and migrated
   `packages/protocol` contracts is an integer Unix epoch millisecond named
   `*AtMs` (`0..9007199254740991`), never an ISO string or epoch seconds. Every
   duration is a non-negative safe integer in milliseconds named `*Ms`
   (`retryMs`, `drainMs`, `holdMs`, `elapsedMs`).
3. **Bounded inputs.** Every schema declares explicit bounds: string `minLength`
   / `maxLength` and character pattern (forbidding control/format characters
   `[\p{Cc}\p{Cf}]` in identifiers and single-line text), array `maxItems`,
   integer `minimum`/`maximum`, raw HTTP body caps (1 MiB `/v1/*` and `/feed/*`,
   25 MiB `/webhooks/*`, 16 KiB local work orders, 64 KiB worker result
   metadata) and maximum JSON nesting depth of 16.
4. **Missing vs `null` tri-state.** For optional nullable fields (such as
   `assignee`, `estimate`, `mergeCommitSha`, `ownerHostId`), omitting the key
   means **unknown / not observed** (leaves existing hub facts untouched and
   cannot confirm absence), whereas explicit `null` means **confirmed absent /
   cleared** (for example, `"assignee": null` confirms an issue has no
   assignee). Required fields must be present; non-nullable optional fields
   reject `null`.
5. **Duplicates and idempotency.** Receivers persist `(instanceId, sender,
   kind, id)` or `(instanceId, sender, op, idempotencyKey)` with the canonical
   `SHA-256` digest of the logical request payload in the same transaction as
   the decision. An exact repeat within the caller's current scope returns the
   recorded reply—except `effect.consume`, which never reissues an admission
   receipt on replay (the caller must query `effect.status` and reconcile via
   `effect.reconcile`). Reusing an `id` or `idempotencyKey` with a different
   digest fails closed with `409 key-reused`. Revoking a caller's access blocks
   even replay and receipt lookup (`401` / `403`).
6. **Cancellation and deadlines.** Every operation runs inside a bounded unit
   of work carrying one deadline and cancellation signal
   ([hub-reliability.md § Bound the whole operation](../hub-reliability.md#bound-the-whole-operation)).
   Long polls hold for at most `30000` ms under a `40000` ms HTTP deadline and
   return an empty success batch on normal timeout. Dedicated non-blocking
   request lanes reserve capacity for `lease.renew`, `host.ack`, `effect.*` and
   urgent `work.result` separate from held polls and sweeps.
7. **Redaction.** Credentials, signing keys, cookies, CSRF tokens, `HKDF`
   subkeys, prompts, code diffs, comment bodies and private local filesystem
   paths are never emitted in logs, metrics, traces, coded error `reason`
   strings or unauthorized viewer tiers.
8. **Incompatible versions and tested package sets.** Handshakes (`hello`,
   viewer/CLI/MCP `session.hello`, integration `hello` and local harness
   pre-claim checks) verify the signed release manifest's exact package digests,
   supported message versions (`v`) and required capabilities. Any mismatch
   fails closed with `426 version-incompatible` (or local exit `4`) carrying
   reinstall instructions and the expected manifest digest; affected work stays
   pending, no message is acknowledged and no silent downgrade occurs.
9. **Pending-record cutover migration.** Before activating managed mode, the
   operator drains active work, undoes offline owner releases, stops legacy
   timers and reconciles all external claims, ledger checkpoints, unsent
   results, stops and retry budgets. Every retained obligation is mapped into
   the new work partition or explicitly settled before advancing
   `authorityGeneration`. Missing evidence blocks activation (details in
   [ordering-and-recovery.md](ordering-and-recovery.md#pending-record-cutover-migration)).

## Coded failure catalog

Every error code uses lowercase hyphen-separated words (`^[a-z][a-z0-9-]{1,63}$`)
and travels inside the `kind: "error"` envelope (or the typed refusal field of
`effect.refused` / local worker refusal). Clients branch strictly on `code`,
never on human-readable `reason` prose.

| Code | HTTP status | Retryable? | Signed `retryMs`? | Meaning and triggering boundaries |
| --- | --- | --- | --- | --- |
| `invalid-request` | `400` | No | No | Malformed JSON, unknown field, `snake_case` field, nesting > 16, missing required field, invalid timestamp or bound violation (all boundaries) |
| `digest-mismatch` | `400` | No | No | `Content-Digest` header does not match `SHA-256` of raw request bytes (`host`) |
| `invalid-cursor` | `400` | No (reset snapshot) | No | Malformed, tampered or wrong-audience/wrong-instance feed cursor (`feed`, `auth`, `host`) |
| `unauthorized` | `401` | No | No | Missing, expired or invalid session cookie, scoped bearer token, front secret or source webhook signature (all listeners) |
| `signature-invalid` | `401` | No | No | `RFC 9421` request signature or `JoinGrant` / burn-attestation signature failed verification (`host`) |
| `signature-expired` | `401` | Re-sign once with fresh clock | No | `RFC 9421` `created`/`expires` window invalid or outside allowed clock skew (`host`) |
| `nonce-reused` | `401` | Re-sign with fresh nonce (never on `effect.consume`) | No | `RFC 9421` nonce already recorded for `(instanceId, credentialId, recoveryEpoch)` (`host`) |
| `credential-revoked` | `401` | No | No | Enrolled host or integration credential has been revoked or superseded by rotation (`host`) |
| `credential-suspended` | `403` | After owner re-verification | No | Owned host suspended due to stale upstream org/IdP verification (`host`, post-cutover) |
| `csrf-failed` | `403` | No | No | Missing/mismatched `Origin` or `X-Jig-Csrf` synchronizer token on browser `POST` (`auth`) |
| `instance-mismatch` | `403` | No | No | `X-Jig-Instance-Id`, cursor or receipt bound to a different hub instance (`host`, `feed`, `auth`) |
| `outside-scope` | `403` | No | No | Requested repository, tracker namespace, queue, host or operation is outside caller's active grant (all boundaries) |
| `grant-stale` | `403` | Refresh grant / re-evaluate | No | Supplied `grantRevision` is older than or mismatched with the partition's enabled revision (`host`, `feed`, `auth`) |
| `owner-ineligible` | `403` | No | No | Host is not authorized (`ownerEligible: false`) to hold an owner lease or execute owner duties (`host`) |
| `authority-unverified` | `403` | No | No | Protected forge/tracker mode history missing, disputed, or bound to a different hub instance or `authorityGeneration` (`host`, local harness) |
| `effect-forbidden` | `403` | No | No | Requested `effectKind` or target is barred by policy, work stop, human hold or delegated-merge exclusions (`host`, local harness) |
| `not-found` | `404` | No | No | Unknown route on this listener, unknown `workId`/`requestId`/`reservationId`, or unauthorized hidden resource (`receipt.get` returns `404` to avoid confirming existence) |
| `method-not-allowed` | `405` | No | No | HTTP verb not allowed on this route (all listeners) |
| `stale-revision` | `409` | Re-read and re-evaluate | No | `expectedEvidenceRevision` or `expectedHeadSha` does not match current authoritative state (`feed`, `host`, `effect.*`) |
| `stale-generation` | `409` | Re-read and re-evaluate | No | `evaluationGeneration` or `authorityGeneration` is superseded (`host`, `effect.*`) |
| `stale-recovery-epoch` | `409` | Fetch `POST /v1/epoch` then re-sign | No | `X-Jig-Recovery-Epoch` does not match hub's active recovery epoch (`host`) |
| `key-reused` | `409` | No | No | Same `id` or `idempotencyKey` presented with a different canonical payload digest (`feed`, `host`, `effect.*`) |
| `offer-expired` | `409` | Wait for next offer | No | `offerId` in `work.claim` expired, was claimed by another host or was invalidated by a new `evaluationGeneration` (`host`) |
| `lease-lost` | `409` | Stop local attempt; reconcile if admitted | No | `leaseId` expired, was revoked, or was superseded by a newer attempt (`host`, `effect.*`) |
| `exclusivity-held` | `409` | Wait / reconcile | No | Source branch or shared tracker item is locked by an active attempt or unresolved `possibly-started`/`possibly-sent` effect (`host`, `effect.*`) |
| `already-consumed` | `409` | Query `effect.status` only | No | `effect.consume` called for a reservation already consumed; replay never reissues usable admission (`host`) |
| `reconciliation-proof-invalid` | `409` | Escalate to person | No | `effect.reconcile` lacks valid local-burn attestation or new incarnation plus runtime/source absence confirmation (`host`) |
| `host-conflict` | `409` | No | No | Enrollment redemption collides with an existing host of a different owner or mode (`host`) |
| `work-stopped` | `409` | Human release required | No | Target carries an active human stop or `jig:hold` (`feed`, `host`, `effect.*`) |
| `budget-exhausted` | `409` | Human approval / wait for window | No | Retry budget or spend cap for the work item or stage is exhausted (`feed`, `host`, `effect.*`) |
| `cursor-expired` | `410` | Reload snapshot | No | Feed cursor is older than retention or invalidated by restore/grant change (`feed`, `auth`, `host`) |
| `payload-too-large` | `413` | No | No | Request body exceeded listener or operation byte limit (all boundaries) |
| `version-incompatible` | `426` | Upgrade/reinstall tested set | No | Package digest, message `v` or required capability is outside the hub's tested release manifest (`host`, `feed`, `auth`, local harness) |
| `rate-limited` | `429` | Yes, after `retryMs` | Yes | Per-caller, per-source or outbound quota exceeded (all listeners) |
| `internal-defect` | `500` | No (alert operator) | No | Unexpected defect caught at unit defect boundary; carries `traceId`, never stack or internal detail (all listeners) |
| `quarantine-active` | `503` | Yes, after `retryMs` | Yes | Hub is in post-restore or startup quarantine (minimum 6 minutes); accepts status/reconciliation, admits no new grants or effects (`host`) |
| `recovery-paused` | `503` | No (operator recovery required) | No | Independent recovery log or authorization ledger has a gap, missing payload or rollback mismatch; all admissions fail closed (`host`, `feed`, `auth`) |
| `hub-busy` | `503` | Yes, after `retryMs` | Yes | Admission queue or database writer saturated; signed `retryMs` spreads reconnects (`host`, `feed`) |
| `dependency-unavailable` | `503` | Yes, after `retryMs` | Yes | Upstream forge, tracker or circuit-broken dependency unavailable; no unsafe fallback (`host`, `feed`, local harness) |
| `deadline-passed` | `504` | Reconcile before retrying mutations | No | Unit deadline elapsed before durable commit confirmation (`host`, `feed`, local harness) |

## Review

Independent producer and consumer adversarial review is pending on this Stage 2
protocol design commit. No implementation tasks or frozen `packages/protocol`
interfaces may be derived from this design until both sides of every boundary
have reviewed and accepted it.
