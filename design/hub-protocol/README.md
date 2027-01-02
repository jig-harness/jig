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
| [catalog.md](catalog.md) | Master operation index across all seven boundaries, field legend, surviving tick-duty parity mapping and explicit cutover retirements |
| [catalog-identity-and-sources.md](catalog-identity-and-sources.md) | Detailed specifications for Boundary 1 (Identity and management, including CLI/MCP viewer tokens and unmanaged mode registry), Boundary 2 (Source systems and hub) and Boundary 3 (Dashboard, CLI and MCP) |
| [catalog-host-and-worker.md](catalog-host-and-worker.md) | Detailed specifications for Boundary 4 (Hub and dispatcher, including resync, held-state recovery, decline and surviving owner-lease duties) and Boundary 5 (Plugin, harness and worker) |
| [catalog-effects-and-extensions.md](catalog-effects-and-extensions.md) | Detailed specifications for Boundary 6 (Consequential actions, unified `effect.*`, abandon, escalate and admin-only resolution) and Boundary 7 (Post-cutover extensions including Slack chat and hierarchical teams) |
| [ordering-and-recovery.md](ordering-and-recovery.md) | Identifier taxonomy, serialized write-ahead recovery log, canonical digests, attempt/effect state machines, incarnation restart, restore fence and writer exclusion at cutover |
| [traces.md](traces.md) | Annotated, schema-verified end-to-end transition traces for conflict repair, lost launch/push admission replies, definite post-handoff refusal, viewer invalidation, hub restore and signed post-revocation leave |
| [verification-matrix.md](verification-matrix.md) | Per-operation risk classification, design-time vs implementation-time obligations, cross-operation Quint/Lean obligations and unverified assumptions |
| [dashboard-ux-inputs.md](dashboard-ux-inputs.md) | Stage 3b handoff document mapping Relay dashboard screens, `Cmd-K` lookup, Epic Progress, faceting, native pull request indicators and cutover parity gaps to the Stage 2 protocol |
| [typebox-blueprint.md](typebox-blueprint.md) | Complete portable TypeBox schema definitions ready for `packages/protocol` (design-only; adds no dependency) |
| `schemas/*.schema.json` | Complete strict Draft 2020-12 JSON Schemas derived 1-to-1 from the blueprint |
| `fixtures/accepted/` and `fixtures/rejected/` | Concrete valid and hostile message fixtures checked against `schemas/*.schema.json` and `traces.md` by [`tools/design/verify-hub-protocol.ts`](../../tools/design/verify-hub-protocol.ts) |
| [page-admission-cases.json](page-admission-cases.json) | Regression cases for [review page admission](ordering-and-recovery.md#review-page-admission), each decided at `effect.reserve` and again at `effect.consume` by the [reference model](../../tools/design/hub-page-admission.ts) |
| [contract-inputs.json](contract-inputs.json) | The [contract input set](../../GLOSSARY.md#contract-input-set): the reviewed inventory, decisions and required regressions. [Recorded digests](../hub-contract-digests) pin each source file and the decisions for the [contract freeze gate](../../GLOSSARY.md#contract-freeze-gate) |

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
  Front["Private-Network Front / CLI / MCP"] -->|"Front header + CSRF or scoped token"| F["feed listener (/feed/*, /mcp)"]
  Browser["Browser / Phone (auth.mode: hub|both)"] -->|"__Host-jig_session + CSRF"| A["auth listener (/auth/*, /feed/*)"]
```

| Listener | Bound routes | Network placement | Caller authentication | Never serves |
| --- | --- | --- | --- | --- |
| `webhooks` (`webhooks.listen`) | `POST /webhooks/github`, `POST /webhooks/linear` (and future registered source adapters) | Loopback or private address behind outbound webhook tunnel | Source keyed-hash message authentication code (`HMAC`) verified over raw bytes before JSON parse; 25 MiB cap; per-source rate limit | `/v1/*`, `/feed/*`, `/mcp`, `/auth/*`, dashboard pages |
| `host` (`host.listen`) | `POST /v1/epoch` (bounded unauthenticated challenge lane), `POST /v1/join`, `POST /v1/join-status`, `POST /v1/join-redeem`, `POST /v1/leave`, and all enrolled `/v1/*` dispatcher and integration operations | Loopback (attached dispatcher), private network, or dedicated [TLS](../../GLOSSARY.md#tls) reverse proxy separate from the webhook tunnel | `RFC 9421` Ed25519 request signature + enrolled credential + current [recovery epoch](../../GLOSSARY.md#recovery-epoch); private [integration runtimes](../../GLOSSARY.md#integration-runtime) authenticate here under an `integration` namespace grant; every response is signed with the hub Ed25519 key | Human cookies, front headers, `/feed/*`, `/mcp`, `/auth/*`, `/webhooks/*` |
| `feed` (`feed.listen`) | `GET /health`, `POST /feed/*` (snapshots, 30-second [viewer feed](../../GLOSSARY.md#viewer-feed) long poll, work/request reads, cutover operator requests `work.retry`, `work.hold`, `work.release`, `work.stop`, viewer token lifecycle `/feed/tokens/*`) and `POST /mcp` (private [MCP](../../GLOSSARY.md#mcp-model-context-protocol) tool endpoint) | Unix domain socket (`0660`/`0710`) or loopback + `x-jig-front-secret` behind a private-network front, plus optional dedicated private HTTPS ingress for remote CLI/MCP bearer tokens | Trusted private-network front header for browser views (`auth.mode: front | both`) with mandatory `Origin` and `X-Jig-Csrf` checks on every browser state-changing `POST`; short-lived scoped bearer token (`Authorization: Bearer <token>`) for `jig hub` [CLI](../../GLOSSARY.md) and private MCP clients (never a host credential or browser cookie) | `/webhooks/*`, `/v1/*`, `/auth/*` |
| `auth` (`auth.listen`, active when `auth.mode` is `hub` or `both`) | `GET /auth/login`, `GET /auth/callback`, `GET /auth/me`, `POST /auth/logout`, `POST /auth/logout-all`, `GET`/`POST /auth/enroll*`, `GET`/`POST /auth/hosts*`, `POST /feed/*`, `GET /health`, dashboard static assets | Loopback behind TLS 1.2+ reverse proxy with `Strict-Transport-Security` | Verified `__Host-jig_session` cookie (`HttpOnly; Secure; SameSite=Lax; Path=/`) plus `Origin` and `X-Jig-Csrf` synchronizer token on every `POST`; front headers strictly ignored | `/webhooks/*`, `/v1/*` |

**Browser [CSRF](../../GLOSSARY.md#csrf) protection on both `feed` and `auth`.**
Every state-changing browser `POST` (`work.retry`, `work.hold`, `work.release`,
`work.stop`, `/feed/tokens/*`, `/auth/*`) requires:

1. exact `Origin` match against the configured dashboard public origin
   (rejecting missing `Origin` and `Origin: null` fail closed), and
2. a per-session or per-front-viewer HMAC synchronizer token in `X-Jig-Csrf`
   (issued in `viewer.hello` / initial page bootstrap and verified in constant
   time).

Non-browser CLI and MCP callers on `feed` authenticate with an explicit
`Authorization: Bearer <scoped-viewer-token>` header (no ambient browser
cookie), so browsers cannot trigger them cross-site.

## Strict three-layer framing

Every network exchange on `/v1/*` and every versioned JSON protocol message
follows a strict three-layer split so transport proofs, logical message routing
and domain sequence ordering never blur or contradict each other.

### Layer 1: Transport and authentication context (`RFC 9421` headers)

On every enrolled `/v1/*` request (dispatcher or private integration runtime),
transport and authentication metadata lives **exclusively in HTTP headers** and
is **never duplicated in the JSON body**.

Required singleton request headers on enrolled `/v1/*` calls:

| Header | Format and bounds | Meaning |
| --- | --- | --- |
| `X-Jig-Instance-Id` | `^[A-Za-z0-9._-]{1,128}$` | Pinned hub instance identifier expected by the caller; must match the listener's bound hub instance |
| `X-Jig-Credential-Id` | `^[A-Za-z0-9._-]{1,128}$` | Active enrolled host or integration credential identifier |
| `X-Jig-Incarnation` | `^[A-Za-z0-9._-]{1,128}$` | Monotonic or random per-boot incarnation of the calling process state |
| `X-Jig-Authority-Generation` | Positive decimal integer (`1..9007199254740991`) | Highest hub-instance [authority generation](../../GLOSSARY.md#authority-generation) verified by the caller; per-repository or per-tracker bindings that advance independently carry their own `bindingAuthorityGeneration` inside the operation target |
| `X-Jig-Recovery-Epoch` | Non-negative decimal integer (`0..9007199254740991`) | Current signed [recovery epoch](../../GLOSSARY.md#recovery-epoch) obtained via `POST /v1/epoch` |
| `Content-Digest` | `sha-256=:<base64>:` (`RFC 9530`) | Exact `SHA-256` digest of the raw request body bytes (before JSON parsing) |
| `Signature-Input` | `RFC 9421` Structured Field Dictionary (`RFC 8941`, member `jig=(...)`) | Declares covered components, `created`, `expires`, `nonce`, `keyid` and `alg="ed25519"` |
| `Signature` | `RFC 9421` Structured Field Dictionary (`RFC 8941`, member `jig=:<base64>:`) | Ed25519 signature over the `RFC 9421` signature base computed with the enrolled [host signing key](../../GLOSSARY.md#host-signing-key) |
| `traceparent` | Optional `W3C` Trace Context (`00-<32-hex-traceId>-<16-hex-spanId>-<2-hex-flags>`) | Distributed trace correlation header carried on `host`, `feed` and `auth` HTTP requests and replies; pairs with Layer 2 `meta.traceId` and `meta.spanId` |

Exact `RFC 9421` covered components required on every enrolled `/v1/*` request
(including the signed timing and replay parameters, `keyid` and `alg`):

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

Strict verification order at the `host` listener (fail closed at the first
violation before JSON parsing):

1. **Singleton headers and Structured Fields parsing.** Reject duplicate
   occurrences of any security header (`X-Jig-*`, `Content-Digest`,
   `Signature-Input`, `Signature`, `Host`) with `400 invalid-request`. Parse
   `Signature-Input`, `Signature` and `Content-Digest` strictly under `RFC 8941`
   Structured Fields rules, verifying exact decoded lengths (16–64 bytes for
   `nonce`, 32 bytes for `SHA-256`, 64 bytes for Ed25519 signature).
2. **Verified request target routing.** Enforce raw body byte cap while
   streaming (1 MiB on `/v1/*`; reject oversized requests with
   `413 payload-too-large`). Route the request using the exact same normalized
   `@method`, `@authority`, `@path` and `@query` values covered by the
   signature; reverse proxies in front of `host.listen` must preserve the signed
   path, query and `Host`/`@authority` verbatim.
3. **Instance and recovery-epoch fence.** Require exact `X-Jig-Instance-Id`
   match against the listener's bound hub instance (`403 instance-mismatch`) and
   exact `X-Jig-Recovery-Epoch` match against the external anchor's active
   recovery epoch (`409 stale-recovery-epoch`). Pre-restore signed requests fail
   here even when their `nonce` has never been seen.
4. **Timing window.** Require `expires > created`, `expires - created <= 60`
   seconds, and hub clock `nowSec` within `[created - 30, expires + 30]`
   (`401 signature-expired`).
5. **Body digest.** Compute `SHA-256` over the exact raw request bytes and
   compare against `Content-Digest` in constant time (`400 digest-mismatch`).
6. **Key lookup and signature verification.** Look up the enrolled Ed25519
   public key by `X-Jig-Credential-Id` (or, solely on `POST /v1/leave`, its
   durable revocation tombstone), verify `keyid === X-Jig-Credential-Id` and
   `alg === "ed25519"`, and verify the `RFC 9421` signature base
   (`401 signature-invalid` or `401 credential-revoked`). Verify that
   `X-Jig-Incarnation` is the host's currently active incarnation (except on
   `POST /v1/hello` incarnation advance or `POST /v1/leave`; fenced prior
   incarnations fail closed with `409 incarnation-fenced`).
7. **Full-window durable nonce retention.** Atomically insert
   `(instanceId, credentialId, recoveryEpoch, nonce, retainUntilAtMs)` into the
   durable replay store where `retainUntilAtMs = (expires + 30) * 1000` (the
   **last acceptable instant** including the trailing 30-second skew allowance,
   persisted across restarts). Any duplicate nonce fails closed with
   `401 nonce-reused` before JSON parsing.
8. **Payload decoding.** Only after steps 1–7 pass may the handler parse JSON
   and validate Layers 2 and 3.

Retries of a logical operation must generate a **fresh** `RFC 9421` `nonce`,
`created`, `expires` and `Signature` while **reusing** the original Layer 2
message `id` (and Layer 3 `idempotencyKey` where applicable).

#### Signed hub response format (`/v1/*`)

Every response from the `host` listener—success, coded refusal, `503`
quarantine or load-shedding `retryMs`, and `POST /v1/epoch`—carries singleton
signed reply headers:

| Response header | Value |
| --- | --- |
| `X-Jig-Instance-Id` | Authenticated hub instance ID |
| `X-Jig-Recovery-Epoch` | Hub's active recovery epoch at signing time |
| `X-Jig-Nonce` | Exact echo of the request `RFC 9421` `nonce` (or client `challenge` on `POST /v1/epoch`, `POST /v1/join` and `POST /v1/join-status`, or `redeemChallenge` on `POST /v1/join-redeem`) |
| `X-Jig-Op` | Logical reply `kind` (for example, `work.granted`, `effect.refused`, `error`) |
| `X-Jig-Version` | Integer schema version `v` of the reply (`1`) |
| `X-Jig-Public-Key` | Hub Ed25519 public key (base64url) matching the client's [pinned hub identity](../../GLOSSARY.md#pinned-hub-identity) |
| `X-Jig-Signature` | Ed25519 signature over canonical UTF-8 bytes `jig-hub-reply-v1\n<instanceId>\n<recoveryEpoch>\n<nonce>\n<opKind>\n<version>\n<httpStatus>\n<sha256Hex(rawBodyBytes)>` |

Before parsing JSON or acting on any reply (including signed `retryMs` or any
grant), clients must:

1. reject duplicate response security headers,
2. verify `X-Jig-Public-Key` against their pinned hub fingerprint,
3. verify `X-Jig-Signature` over the exact raw response bytes,
4. correlate `X-Jig-Nonce` against the single outstanding request nonce/challenge,
   `X-Jig-Instance-Id` against the expected hub instance, `X-Jig-Op` and
   `X-Jig-Version` against the expected reply set for the invoked operation, and
   `X-Jig-Recovery-Epoch >= clientHighestVerifiedEpoch` (persisting any higher
   verified epoch atomically and rejecting any epoch regression), and
5. confirm that parsed body fields (`kind`, `v`, and `instanceId` /
   `recoveryEpoch` where carried in body such as `epoch.current`) agree with
   the verified headers.

On `/v1/*`, clients honor the signed Layer 2 `meta.retryMs` as the canonical
retry delay (falling back to signed `payload.retryMs` only when `meta.retryMs`
is absent or `null`, and rejecting conflicting values when both are present),
clamp a non-null value to `1000..300000` ms, and apply full jitter within that
clamped delay. They ignore unsigned HTTP `Retry-After` headers.

#### Transport framing on `feed`, `auth`, `webhooks` and local harness

- **`feed` and `auth`:** Carry caller identity in the trusted front header
  (plus `Origin` and `X-Jig-Csrf` on browser state-changing requests), scoped
  bearer token (`Authorization: Bearer <token>`), or `__Host-jig_session` cookie
  (plus `Origin` and `X-Jig-Csrf` on `POST`). Every response sets
  `Cache-Control: no-store` and carries `grantRevision`, `grantExpiresAtMs` and
  `serverTimeMs` in Layer 3 so browsers and CLI clients reject late responses
  from an older or expired grant and compute offline expiry against hub time.
- **`webhooks`:** External senders deliver native payloads and signature
  headers (`X-Hub-Signature-256` and `X-GitHub-Delivery` for GitHub;
  `Linear-Signature`, `Linear-Delivery` and `Linear-Timestamp` for Linear). The
  webhook adapter authenticates the raw bytes first, persists intake and the
  work its acknowledgement covers atomically — a resumable work-partition
  invalidation obligation, or the base-move decision for a tracked branch push
  — and translates into internal source observations.
- **Local plugin ↔ harness ↔ worker:** Runs over standard input and standard
  output (`stdin`/`stdout`) of an explicitly pinned standalone binary invoked
  directly without a shell or `PATH` search. Messages travel as bounded
  newline-delimited JSON frames (UTF-8, single-line JSON terminated by `\n`,
  max 64 KiB host-to-worker frame, max 64 KiB worker-to-host frame, zero
  non-protocol text on `stdout`; diagnostics go strictly to `stderr`). Large
  thread lists (over 50 items) and full repository/PR context travel inside an
  immutable local snapshot file (`workerSnapshotFile`) referenced by
  `snapshot.snapshotRef`, keeping every stdio work-order frame well below the
  64 KiB limit even with 32 bundles, 32 mounts and 32 connectors.

### Layer 2: Common JSON envelope

Every Jig-defined request, reply, feed event, error response and local
work-order frame uses one closed top-level JSON envelope:

```json
{
  "kind": "work.claim",
  "v": 1,
  "id": "msg-01J9Z4K7Q8M2N3P4R5S6T7U8V9",
  "replyTo": "optional-request-id-on-replies-only",
  "payload": {},
  "meta": {
    "serverTimeMs": 1765900002000,
    "traceId": "4bf92f3577b34da6a3ce929d0e0e4736",
    "spanId": "00f067aa0ba902b7",
    "requestId": "req-01J9Z4K7Q8",
    "retryMs": null
  }
}
```

| Envelope field | Type and bounds | Rules |
| --- | --- | --- |
| `kind` | String, `^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$` or `"error"`, max 64 chars | Lowercase dot-separated operation, reply or event name from the closed `packages/protocol` registry |
| `v` | Safe integer, `>= 1` | Schema version of this `kind` (`1` at cutover), independent of product version and Jig Protocol chapter version |
| `id` | String, `^[A-Za-z0-9._-]{1,128}$` | Stable logical message identifier chosen by the sender; reused unchanged across retries of the same logical message |
| `replyTo` | Optional string, `^[A-Za-z0-9._-]{1,128}$` | Present on direct replies and coded error responses to correlate the answered request `id`; omitted on requests and unsolicited feed events; never `null` |
| `payload` | Closed JSON object (`additionalProperties: false`) | Operation-specific fields for `(kind, v)`; contains no duplicated Layer 1 request headers |
| `meta` | Optional closed JSON object (`additionalProperties: false`) on replies and errors only | Standardized tracing and clock envelope: `{ serverTimeMs, traceId, spanId?, requestId?, retryMs? }` where `traceId` is a non-zero 32-char lowercase hex `W3C` trace identifier, `spanId` is a non-zero 16-char lowercase hex span identifier, `requestId` is an optional correlation token, and `retryMs` is a non-negative integer duration or `null`. Layer 1 `traceparent` is an unsigned transport hint (all-zero trace or span IDs are rejected); Layer 2 `meta` sits inside the signed `/v1/*` response body and is the single canonical signed location for `serverTimeMs`, `traceId` and `retryMs`. Consumers honor signed `meta.retryMs` whenever it is non-null (including metadata-only replies without `payload.retryMs`), fall back to signed `payload.retryMs` only when `meta.retryMs` is omitted or `null`, and reject any reply where both `meta.retryMs` (non-null) and `payload.retryMs` appear with different values (enforced by the shared runtime validator). When both `meta.serverTimeMs` and `payload.serverTimeMs` appear, they report the same hub clock instant. |

Error responses use `kind: "error"`, `v: 1` (with `replyTo` set to the request
`id` whenever the request envelope parsed far enough to provide one), and
`details` bounded to at most 16 `lowerCamelCase` keys:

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
      "expectedEvidenceRevision": 42,
      "currentEvidenceRevision": 43
    }
  }
}
```

Transport/auth metadata from Layer 1 (`instanceId`, `credentialId`,
`incarnation`, `authorityGeneration`, `recoveryEpoch`, `nonce`, `created`,
`expires`, `contentDigest`) must not appear in Layer 2 or in request payloads on
`/v1/*`. Where a durable **grant term**, **admission receipt**, **incarnation
advance** or **local offline work order** explicitly binds an identity into its
payload (for example, `work.granted` and `effect.admitted` binding `instanceId`,
`hostId`, `incarnation`, `authorityGeneration` and `grantRevision`, or local
`stdin`/`stdout` work orders carrying `authorityGeneration`), that field is part
of the grant or local contract rather than a duplicate of an HTTP request
header.

### Layer 3: Explicitly named payload sequence numbers

Bare `revision` or `seq` fields are prohibited anywhere in Layer 2 or Layer 3
(including nested objects such as review thread entries). Every sequence counter
carries an explicit domain name:

| Sequence field | Monotonic domain | Assigned by | Used in |
| --- | --- | --- | --- |
| `sourceRevision` | Per source object within one external connector/source fact family | External source or integration runtime | `tracker.observed`, `forge.observed`, `ci.observed`, `intake.inventory` |
| `evidenceRevision` | Per target (`workId`, pull request or issue) inside one hub instance (persisted in write-ahead recovery log so it never resets on restore) | Hub source/work partition exclusively | `pr.changed`, `tracker.changed`, `work.offered`, `work.claim`, `work.granted`, `work.result`, `effect.*`, work orders, `expectedEvidenceRevision` preconditions |
| `hostSampleSeq` | Per `(hostId, incarnation)` | Enrolled dispatcher | `host.status` resource and slot samples |
| `requestRevision` | Per durable `requestId` | Hub work partition | `request.recorded`, `request.status` updates |
| `streamSeq` | Per feed partition or subscriber stream | Hub feed writer | `viewer.batch`, `host.batch`, `host.ack` cursor checkpoints |
| `evaluationGeneration` | Per target (`workId`) pending/eligibility evaluation | Hub work partition | `work.offered`, `duty.offered`, `work.claim`, `work.granted`, evaluator commit guards |
| `grantRevision` | Per viewer grant or per host grant (opaque monotonic integer; separate sequences) | Hub directory partition (mirrored to partitions) | `viewer.hello`, `viewer.snapshot`, `viewer.batch`, `work.offered`, `work.granted`, `lease.renew`, `effect.*`, `grant.changed` |
| `ownerGeneration` | Per repository single-writer owner lease acquisition | Hub work partition | `owner.lease.acquire`, `effect.reserve`, `effect.consume`, `policy.sync` |
| `threadRevision` | Per review thread within a pull request | Hub / forge adapter | `review.respond` frozen thread list |

## External commitments retained at cutover

Cutover replaces the dispatcher tick, host-hub wire protocol and plugin-cache
launcher while **preserving** the external contracts that repositories, people,
forges, trackers and third-party readers already depend on:

1. **[Jig Protocol](../../plugin/protocol/README.md) chapters** keep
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
   - `forge-claims` (v1, stable) — takeover, launch and merge-ready forge claims
   - `tracker-facets` (v1, provisional) — issue type, priority and size facets
   - `needs-and-answers` (v1, provisional) — parked decisions and structured answers
   - `steward-records` (v1, provisional) — steward submission record kinds (the
     record schemas remain identical; in managed mode the steward worker emits
     them in `owner.duty.proposed` for the trusted owner publisher to validate
     and apply via `effect.*` instead of writing a local tick file)
2. **Forge and tracker coordination records.** External claims, pull request
   ledger checkpoints, parked-decision markers and follow-up claims remain
   written by the trusted host publisher at cutover so humans and external
   readers keep full visibility ([hosted-hub.md § Who may publish](../hosted-hub.md#who-may-publish)).
3. **Inbound source webhooks.** `POST /webhooks/github` (read-only GitHub App,
   `X-Hub-Signature-256`) and `POST /webhooks/linear` (Linear OAuth app,
   `Linear-Signature` + `Linear-Timestamp`) stay compatible with existing
   installations.
4. **Human personal writes.** Direct browser personal writes
   ([ADR-0019](../../docs/adr/ADR-0019-the-dashboard-page-answers-as-the-person.md),
   [ADR-0023](../../docs/adr/ADR-0023-browser-actions-use-a-local-unlock.md))
   remain supported at cutover. Slack notifications and the Socket Mode chat
   bridge
   ([ADR-0022](../../docs/adr/ADR-0022-a-chat-bridge-turns-a-click-into-one-request.md))
   are deferred past cutover, after the features for teams.

## Cutover boundary vs deferred capabilities

| Capability | Scope | Operations | Notes |
| --- | --- | --- | --- |
| Four-listener isolated hub (`webhooks`, `host`, `feed`, `auth` skeleton) with embedded SQLite and CSRF on browser `feed`/`auth` writes | `cutover` | `OP-ID-01`–`OP-ID-15` | `auth.mode: front` is default; `host` requires `RFC 9421` + `recoveryEpoch`; `POST /v1/epoch` uses a bounded lane |
| Unauthenticated hub-signed `POST /v1/epoch`, manual enrollment with dual-fingerprint confirmation, clean restart incarnation advance, 90-day rotation, signed post-revocation `POST /v1/leave`, CLI/MCP viewer tokens | `cutover` | `OP-ID-01`–`OP-ID-14` | Retires bearer-only `/v1/*` and offline `OwnerReleaseProof` |
| Inbound GitHub & Linear webhooks + private integration runtime batch intake and Hub-bounded inventory scans on `host` (`integration` grant) | `cutover` | `OP-SRC-01`–`OP-SRC-08` | Separate `sourceRevision` vs hub `evidenceRevision`; unverified connector facts are hints/display-only |
| Dashboard Work, Merge, Inbox, Health REST snapshots & 30-second viewer feed + `jig hub` CLI (`--json`/`--jsonl`/`--cursor-file`) + private MCP (`/mcp`) on `feed` | `cutover` | `OP-VIEW-01`–`OP-VIEW-15` | Includes `work.retry`, `work.hold`, `work.release`, `work.stop`, `capabilities[]` read/mutate split, `scopeDigest` cursors, `serverTimeMs`, direct browser personal writes and host capacity |
| 30-second host feed (`pr.changed`, `tracker.changed`, `work.offered`, `duty.offered`, `work.stopped`, `grant.changed`, `repo.default-branch-moved`), paged `host.resync`, `host.held-state`, `work.decline`, `host.ack`, non-blocking `lease.renew`, `work.result` and surviving owner-lease duties | `cutover` | `OP-HOST-01`–`OP-HOST-21` | Retires timer-based discovery tick; `work.claim` checks replay before freshness |
| Standalone pinned local harness (`stdin`/`stdout`), all six workflow orders/replies, `worker.cancel`, artifact handover, worker isolation (no `leaseId`), unmanaged local mode with defined registry absence proof | `cutover` | `OP-WORK-01`–`OP-WORK-10` | Retires plugin-cache `plugin/runtime/launcher.ts` |
| Unified `effect.reserve`, `effect.consume`, `effect.abandon`, `effect.status`, `effect.reconcile` (`confirmed-applied`, `definite-refusal`, `confirmed-absent`), `effect.escalate`, `operator-resolved` (never on `/v1/*`), `ADR-0030` delegated merge | `cutover` | `OP-EFF-01`–`OP-EFF-09` | Every publication settles via `effect.reconcile`; post-handoff crash never auto-clears push/merge |
| Raw analytics evidence capture with day-one actor attribution (`sourceSystem`, `externalActorId`, `principalId`), per-model `usage.tokenBreakdown[]`, `appliedContextBundles[]`, and advisory `learningSignals[]` | `cutover` | `OP-HOST-07`, `OP-SRC-05`, `OP-SRC-06` | Enables future team/individual attribution, token/cache economics, and reviewable learnings without backfill |
| Slack notifications and `ADR-0022` Socket Mode chat bridge | `later` | `OP-EXT-01`–`OP-EXT-02` | Deferred past cutover, after team features; retains its named bridge-identity exception |
| Outbound workflow webhooks and signed delivery callbacks | `later` | `OP-EXT-03`–`OP-EXT-04` | Post-cutover extension |
| Shared account slot pools (`slot-pools-v1`) | `later` | `OP-EXT-05`–`OP-EXT-07` | Managed mode supersedes offline starts (`F[h]`/`G[h]`) |
| Enterprise IdP human sign-in (GitHub OAuth / OIDC) and host self-enrollment | `later` | `OP-EXT-08`–`OP-EXT-11` | Aligned with `RFC 9421` + `recoveryEpoch` + dual-fingerprint confirmation |
| A person's dashboard merge wish, withdrawal and status | `built` | `OP-VIEW-16`–`OP-VIEW-18` | Browser only, built in the hosted Hub as specified in [merge-from-dashboard.md](../merge-from-dashboard.md); [catalog.md](catalog.md) and [schemas/registry.json](schemas/registry.json) keep the cutover boundary's original `later` scope for these operations |
| The merge check | `later` | `OP-WORK-11` | Worker handoff, as specified in [merge-from-dashboard.md](../merge-from-dashboard.md) |
| Agent inbox and outbox context messages | `later` | `OP-EXT-12`–`OP-EXT-13` | Context-only; never grants authority |
| Advanced analytics comparison queries and paged JSON Lines exports | `later` | `OP-EXT-14` | Pinned revision set, cutoff and `grantRevision` |
| Hierarchical teams (teams containing teams, read-only `"scoped"` manager visibility, point-in-time attribution, IdP/SCIM/GitHub Teams sync) | `later` | `OP-EXT-15` | Cutover keeps three minimal future-proofing hooks below; zero teams tables or routes ship at cutover |
| The [API for agents](#the-api-for-agents): export of the Hub's state, a served description, and flat teams written by an administrator's token | `later` | — | Beside the frozen contract. Teams containing teams stay `OP-EXT-15`, comparisons over pinned measurements `OP-EXT-14` |
| Shared organizational agent scaffolding bundles and host-brokered connectors | `later` | `OP-EXT-16` | Cutover carries optional pinned `contextBundles[]`, logical `requiredConnectors[]`, read-only `contextMounts[]`, `approvedConnectors[]`, and `work.decline` reasons (`bundle-unavailable`, `connector-unapproved`) |
| Learnings and self-improvement feedback loop | `later` | `OP-EXT-17` | Cutover carries optional strictly advisory `learningSignals[]` on `work.result` and worker replies; aggregates into human-reviewed proposals post-cutover |
| Hub-managed dispatcher operational overlay config (`host-managed-config.yaml`) | `later` | `OP-EXT-18` | Whole-YAML operational overlay per host under `fleet.admin` with strict dual-side validation and two-file host-sovereign separation; cutover reserves optional config feedback fields on `host.status` |
| Hub-managed host ownership and team reassignment | `later` | `OP-EXT-19` | Directory mutation under `fleet.admin` updating `hostKind`, `ownerPrincipalId`, `teamIds[]` and `poolId` with audit logging and zero host re-enrollment |
| Production PostgreSQL adapter | `later` | — | First infrastructure priority after cutover; logical schema designed in Stage 3a |

### Cutover hooks for future hierarchical teams

Cutover ships **no** team administration routes, team tables or team queries,
but fixes three minimal protocol invariants so hierarchical teams (`OP-EXT-15`)
can be added post-cutover without breaking clients:

1. **Closed read-versus-mutate viewer `capabilities[]`.** `viewer.hello`
   (`OP-VIEW-01`) returns a closed list of granted capability tokens
   (`work.read`, `health.read`, `fleet.read`, `work.operate`, `fleet.admin`, `work.merge`,
   `hub.export`, `teams.configure`).
   Only a human with a recorded forge login may hold `work.merge`, and the
   Hub exposes it to their dashboard session.
   Operator mutation endpoints (`OP-VIEW-09`–`OP-VIEW-12`) enforce
   `work.operate`, while central host configuration (`OP-EXT-18`) and host
   ownership/team reassignment (`OP-EXT-19`) enforce `fleet.admin` (plus
   `Origin` + `X-Jig-Csrf` on browser writes, `idempotencyKey`, and immutable
   audit logging)—cleanly separating read-only observers, future read-only team
   managers, work operators and fleet administrators, while keeping future
   `"scoped"` team visibility strictly separate from personal `machine`
   workstation paths and takeover authority.
2. **`scopeDigest`-bound viewer cursors and coarse `reset: true`.** Viewer HMAC
   cursors bind `(instanceId, viewer, grantRevision, scopeDigest, filters,
   streamHeads)` using a canonical server hash (`scopeDigest`) of the viewer's
   effective scope rather than embedding raw repository/host lists that would
   exceed the 4 KiB cursor limit. When effective scope changes (from a direct
   grant edit or a future team-graph change), `viewer.batch` emits a top-level
   `reset: true` alongside `scopeInvalidation: { reason: "scope-changed" |
   "grant-narrowed" | "cursor-expired", removedRepositories?, removedHostIds? }`
   (when bounded `<= 500`), keeping `grantRevision` an opaque monotonic integer.
3. **Day-one actor attribution on raw analytics.** Every raw work result and
   source observation captures `actorAttribution: { sourceSystem,
   externalActorId, principalId }` (where `principalId` is nullable until
   identity mapping resolves it), preserving point-in-time human and bot
   attribution for future historical team metrics without backfill.

### The API for agents

`api.describe`, the calls about teams and the export are built. [Two people on one repository](../hub-two-people.md#the-api-for-agents)
says what it is for, which rules are defaults and which scenarios prove it. This
section says how it goes over the wire.

It adds calls to the `feed` listener, beside the frozen contract, as
`health.totals` and `inbox.post` were added: an older Hub answers `404`, and an
older client never sends them. Each uses the [common envelope](#layer-2-common-json-envelope)
and the [common rules](#common-schema-and-wire-rules).
Use `question` in `inbox.post` only to repeat an old question. To ask a new
question, use `jig decision ask`.

| Call | Route | Capability | Idempotency |
| --- | --- | --- | --- |
| `api.describe` | `POST /feed/api` | Any valid token | `read-idempotent` |
| `export.start` | `POST /feed/export/start` | `hub.export`, and what [each collection](../hub-two-people.md#the-export) asks for | `read-idempotent` |
| `export.page` | `POST /feed/export/page` | The same | `read-idempotent` |
| `teams.list` | `POST /feed/teams/list` | `fleet.read` or `health.read` | `read-idempotent` |
| `teams.history` | `POST /feed/teams/history` | `teams.configure` | `read-idempotent` |
| `teams.create` | `POST /feed/teams` | `teams.configure` | `keyed-replay` |
| `teams.replace` | `PUT /feed/teams` | `teams.configure` | `keyed-replay` |
| `teams.remove` | `POST /feed/teams/remove` | `teams.configure` | `keyed-replay` |

- **Proof.** `Authorization: Bearer` with a token of `OP-ID-13`, and nothing else:
  no session and no front, so no page can be made to send a team write.
- **The new capabilities:** `teams.configure` is in the closed list of
  `viewer.hello`, and `hub.export` is to join it. A client that does not know a
  value refuses the whole answer. So readers are upgraded before anybody is given one, as with
  `work.merge`. `teams.configure` is narrower than `fleet.admin`, which also
  covers a host's configuration and ownership (`OP-EXT-18`, `OP-EXT-19`).
  Neither includes the other.
- **The description** is an [OpenAPI](https://spec.openapis.org/oas/v3.1.0) 3.1
  document in the reply's payload, under `description`, generated from the
  definitions in `packages/protocol`. Which calls a token can make is decided in
  [`token-calls.ts`](../../packages/protocol/src/token-calls.ts), and a call that is
  not decided there is refused to every token. That version
  uses the JSON Schema draft that the contract already uses.
  For `inbox.post`, a sender uses `question` only to repeat an old question.
  To ask a new question, use `jig decision ask`.
- **`export.start`** takes the collections and returns the header: the export's
  ID, the time, the grant, the classes left out, the usage withheld for want of
  `health.read` and the first page cursor. It
  writes one history record, and a repeated start is another export. A viewer has
  12 starts an hour, counted since the Hub last started.
  **`export.page`** returns at most 200 rows and 1 MiB, within 15 seconds, and no
  count of what is left. Rows are ordered by their stable ID, and the cursor is
  bound as [rule 6](#common-schema-and-wire-rules) says, and to its token. A
  cursor ends one hour after `export.start`. It pins no revision set: that is
  `OP-EXT-14`.
- **The turns for exports** are two for the Hub and one for a viewer. Whoever
  finds none is answered `hub-busy` or `rate-limited`, with `retryMs`. The read of
  a page gives way to any other reader, and is then answered `hub-busy`.
- **A team** is `{ teamId, groups[], hostIds[], teamRevision }`, and its `teamId` is
  its name: at most 200 teams, and 20 group values and 200 hosts in each. The team writes take a body
  of up to 64 KiB, because 200 of the longest host IDs do not fit the 16 KiB of
  the other viewer calls. `teams.create` names no revision. `teams.replace` and
  `teams.remove` carry `expectedTeamRevision`, and a different one is
  `stale-revision`.
- **`teams.list` and `teams.history`** return `teams[]` or `changes[]` and a
  `nextCursor`, which is null on the last page, with at most 200 rows and 1 MiB. A page that reaches the size first ends there and has a cursor.
  The history keeps a write for 24 months, and the newest write of each team as
  long as the team exists.
- **Order of the checks of a write:** the token and the current grant, then the
  `idempotencyKey`, then the revision, then the content. An unknown or revoked
  host is `invalid-request`, and its reason names the host. One person's tokens
  make at most 60 writes of teams an hour; a further one is `rate-limited`.
- **`dryRun: true`** runs the same checks and returns the difference. It
  uses up no key and writes no history record.
- **The commit** goes through the directory and its recovery log, with the
  history record in the same transaction. Whoever it narrows gets a new
  `grantRevision` in every partition before the reply (`OP-EFF-07`).

`jig hub api` and `jig hub teams` are clients of these calls, and use the
definitions the description is made from. So will `jig hub export` be.

### Cutover hooks for shared scaffolding, per-model token metrics and learnings

Additional cutover-compatible hooks (all defaulting to empty/omitted
unless populated) preserve forward compatibility for organizational scaffolding,
token economics and continuous improvement without expanding cutover build
scope:

1. **Pinned organizational scaffolding and host-brokered connectors (`OP-EXT-16`).**
   `policy.sync` (`OP-ID-10`), `work.offered` / `duty.offered` (`OP-HOST-01`)
   and local work orders (`OP-WORK-02`–`OP-WORK-07`) accept optional immutable
   `contextBundles[]` (`{ bundleId, repoId, commitSha, digest, role }` with
   `role` in `"rules" | "skills" | "docs" | "knowledge" | "tools"`, never
   mutable branch refs) and optional logical `requiredConnectors[]` (logical
   profile identifiers such as `mcp:org-knowledge-ro`, never raw web addresses,
   shell commands or credentials). After local digest verification and
   host-approval matching, the dispatcher supplies read-only `contextMounts[]`
   (`readOnly: true`, materialized outside the target git worktree) and
   host-brokered `approvedConnectors[]` on local work orders, records
   `appliedContextBundles[]` and `approvedConnectorIds[]` in
   `work.result.executionMeta`, and declines unapproved or missing inputs before
   claiming via `work.decline` (`OP-HOST-21`) with `bundle-unavailable` or
   `connector-unapproved`. See
   [catalog-effects-and-extensions.md § `OP-EXT-16`](catalog-effects-and-extensions.md#op-ext-16--scaffoldingbundles-v-1).
2. **Day-one per-model token, cache and time metrics (`OP-HOST-07`).** `usage`
   on `work.result` and worker replies includes `tokenBreakdown[]` with
   per-model, time-bounded entries (`provider`, `model`, optional `stage`,
   `inputTokens`, `outputTokens`, optional `cacheReadTokens`,
   `cacheWriteTokens`, `reasoningTokens`, `startedAtMs`, `endedAtMs`, optional
   `sourceEventId`) enforcing non-negative integers and
   `endedAtMs >= startedAtMs`. Tri-state reporting holds strictly: `0` means
   confirmed zero tokens, while omitting `cacheReadTokens`, `cacheWriteTokens`
   or `reasoningTokens` means the provider or harness did not report that
   sub-bucket (never fabricate `0`). A result with `runEvidence` counts input
   without cached tokens and output with its reasoning, whichever program ran,
   and reports a failed or stopped attempt too: `coverage: "partial"` then
   means at least these counts. Pairing `tokenBreakdown[]` with
   `appliedContextBundles[]` enables token economics and prompt-cache hit-rate
   analysis across models, procedures and scaffolding pins from day one.
3. **Day-one advisory learning signals (`OP-EXT-17`).** `work.result` and
   worker replies accept optional `learningSignals[]` (max 20 entries of
   `{ signalId, category, targetRef, summaryDigest, artifactId? }` where
   `category` is `"scaffolding" | "config" | "procedure" | "gate" | "rule"`).
   Learning signals are **strictly advisory**: emitting or reading them grants
   zero execution authority and triggers no automatic change to active policy,
   scaffolding pins or host approvals. See
   [catalog-effects-and-extensions.md § `OP-EXT-17`](catalog-effects-and-extensions.md#op-ext-17--learningsloop-v-1)
   and [design/reflection.md](../reflection.md).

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
   `[\p{Cc}\p{Cf}]` in identifiers and single-line text), array `maxItems`, map
   `maxProperties`, integer `minimum`/`maximum`, raw HTTP body caps (1 MiB
   `/v1/*` and `/feed/*`, 25 MiB `/webhooks/*`, 64 KiB local work orders, 64 KiB
   worker result frames) and maximum JSON nesting depth of 16.
4. **Missing vs `null` tri-state.** For optional nullable fields (such as
   `assignee`, `priority`, `mergeCommitSha`, `ownerHostId`), omitting the key
   means **unknown / not observed** (leaves existing hub facts untouched and
   cannot confirm absence), whereas explicit `null` means **confirmed absent /
   cleared** (for example, `"assignee": null` confirms an issue has no
   assignee). Required fields must be present; non-nullable optional fields
   reject `null`.
5. **Duplicates and idempotency.** Receivers persist `(instanceId, sender,
   kind, id)` or `(instanceId, sender, op, idempotencyKey)` with the canonical
   `SHA-256` digest of the logical request payload inside the deciding partition
   transaction (and write-ahead recovery log). An exact repeat within the
   caller's current scope returns the recorded outcome—checked **before**
   precondition freshness checks—except `effect.consume`, which never reissues
   an admission receipt on replay (returning `409 already-consumed` so the
   caller queries `effect.status` and reconciles). Reusing an `id` or
   `idempotencyKey` with a different digest fails closed with `409 key-reused`.
   Revoking a caller's access blocks even replay and receipt lookup (`401` /
   `403`).
6. **Standard `PagedCollection<T>` and typed collection queries.** Every
   paginated collection response (`work.list`, paged `viewer.snapshot` views,
   `host.resync`, `host.held-state`, future `analytics.export`) uses one closed
   `pageInfo` object (`{ limit, nextCursor, hasMore, watermarkRevision,
   totalEstimate }`, where `nextCursor` is a nullable HMAC-bound opaque keyset
   cursor and `totalEstimate` is a nullable non-negative integer) paired with
   its items array (`items[]` on pure collection replies such as `work.list`).
   - **No `offset` pagination:** `offset` is strictly forbidden on every
     collection request (`additionalProperties: false` rejects it with
     `400 invalid-request`).
   - **HMAC keyset cursor binding:** `nextCursor` is authenticated with an HMAC
     covering `(instanceId, audience, principal, grantRevision, scopeDigest,
     queryDigest, watermarkRevision)`. Changing `filter` or `sort` between
     pages fails closed with `400 cursor-invalid`; narrowing or revoking the
     caller's grant fails closed with `403 grant-changed` (or `403 grant-stale`).
   - **Typed collection query inputs:** Requests accept optional `limit`
     (`1..200`, operation-specific default such as `50`), optional `pageCursor`,
     optional `sort` (array of 1–4 `{ field, direction: "asc" | "desc" }`
     entries using a closed per-operation field enum with a documented
     deterministic tie-breaker on the stable entity identifier so keyset paging
     never skips or duplicates rows), and an optional closed per-operation
     `filter` object (`additionalProperties: false`). Inside `filter`, plural
     arrays express logical membership (`IN`) combined by logical conjunction
     (`AND`) across distinct fields, range bounds use uniform suffixes
     (`*AfterMs`, `*BeforeMs`, `*Min`, `*Max`), and arbitrary user query trees
     or regular expressions are forbidden.
   - **Scope-first evaluation:** Every filter, join, total estimate and sort
     evaluates strictly inside the caller's `(grantRevision, scopeDigest)`
     boundary before returning any row or count.
7. **Cancellation and deadlines.** Every operation runs inside a bounded unit
   of work carrying one deadline and cancellation signal
   ([hub-reliability.md § Bound the whole operation](../hub-reliability.md#bound-the-whole-operation)).
   Long polls hold for at most `30000` ms under a `40000` ms HTTP deadline and
   return an empty success batch on normal timeout. Dedicated non-blocking
   request lanes reserve capacity for `lease.renew`, `host.ack`, `effect.*` and
   urgent `work.result` separate from held polls, sweeps and unauthenticated
   `POST /v1/epoch` traffic.
8. **Redaction.** Credentials, signing keys, cookies, CSRF tokens, `HKDF`
   subkeys, prompts, code diffs, comment bodies and private local filesystem
   paths are never emitted in logs, metrics, traces, coded error `reason`
   strings or unauthorized viewer tiers.
9. **Incompatible versions and tested package sets.** `harness.handshake`
   verifies the signed release manifest's exact package digests on one
   machine and checks supported workflows for the requested order. `host.hello`
   requires the caller to name its package and verifies that the hub works with
   it; `viewer.hello` checks the caller's package when named, and may leave it
   out, in which case only supported protocol versions are checked. All three
   greetings verify supported protocol versions (`v`). None checks a required
   sign-in capability list yet: `host.hello` checks enrollment claims against
   the host record, and `viewer.hello` checks that the authenticated viewer
   grant carries at least one capability (individual routes enforce their
   required viewer capabilities). Today the hub's configuration
   names those packages. [Releases up to 8 weeks older](../releases.md#a-hub-and-its-machines)
   will be accepted by their signature. Any mismatch fails closed with
   `426 version-incompatible` (or
   local exit `4`) carrying reinstall instructions and the expected manifest
   digest; affected work stays pending, no message is acknowledged and no silent
   downgrade occurs. The [capture boundaries](../hub-storage/evidence.md#capture-boundaries)
   form part of the unreleased cutover version 1. The registry still
   names the same requests, replies and retry classes. Generate both
   peers from the same definitions. After release, a hub may accept a new
   optional field in a request. Adding even an optional field to what the hub
   sends requires version negotiation
   ([what may change](../releases.md#how-the-protocol-stays-compatible)).
10. **Exclusive authority at cutover.** Provision a fresh instance without
    importing previous hub or host stores. Verify the protected mode
    binding. Where earlier automation exists, fence previous writers and
    [settle open obligations](ordering-and-recovery.md#existing-automation-at-cutover)
    before enabling that scope.

## Coded failure catalog

Every error code uses lowercase hyphen-separated words (`^[a-z][a-z0-9-]{1,63}$`)
and travels inside the `kind: "error"` envelope (or the typed `code` field of
`effect.refused`—which returns HTTP `409` for state/revision/exclusivity
conflicts and HTTP `403` for authority/scope/policy refusals—or `worker.refused`).
Clients branch strictly on `code`, never on human-readable `reason` prose.

| Code | HTTP status | Retryable? | Signed `retryMs`? | Meaning and triggering boundaries |
| --- | --- | --- | --- | --- |
| `invalid-request` | `400` | No | No | Malformed JSON, duplicate security header, unknown field, `snake_case` field, nesting > 16, missing required field, invalid timestamp or bound violation (all boundaries) |
| `digest-mismatch` | `400` | No | No | `Content-Digest` header does not match `SHA-256` of raw request bytes (`host`) |
| `invalid-cursor` | `400` | No (reset snapshot) | No | Malformed, tampered or wrong-audience/wrong-instance feed cursor (`feed`, `auth`, `host`) |
| `cursor-invalid` | `400` | Restart from page 1 | No | Keyset `pageCursor` failed HMAC verification or mismatched `queryDigest` (`filter`/`sort` changed between pages) (`feed`, `auth`, `host`) |
| `unauthorized` | `401` | No | No | Missing, expired or invalid session cookie, scoped bearer token, front secret or source webhook signature (all listeners) |
| `signature-invalid` | `401` | No | No | `RFC 9421` request signature, `JoinGrant` signature or burn-attestation signature failed verification (`host`) |
| `signature-expired` | `401` | Re-sign once with fresh clock | No | `RFC 9421` `created`/`expires` window invalid or outside allowed ±30s clock skew (`host`) |
| `nonce-reused` | `401` | Re-sign with fresh nonce (never on `effect.consume`) | No | `RFC 9421` nonce already recorded for `(instanceId, credentialId, recoveryEpoch)` within `[created-30s, expires+30s]` (`host`) |
| `credential-revoked` | `401` | No | No | Enrolled host or integration credential has been revoked or superseded by rotation (`host`) |
| `token-revoked` | `401` | No | No | Short-lived CLI/MCP viewer token has been revoked or expired (`feed`) |
| `credential-suspended` | `403` | After owner re-verification | No | Owned host suspended due to stale upstream org/IdP verification (`host`, post-cutover) |
| `csrf-failed` | `403` | No | No | Missing/mismatched `Origin` or `X-Jig-Csrf` synchronizer token on browser `POST` (`feed`, `auth`) |
| `instance-mismatch` | `403` | No | No | `X-Jig-Instance-Id`, cursor or receipt bound to a different hub instance (`host`, `feed`, `auth`) |
| `outside-scope` | `403` | No | No | Requested repository, source instance, namespace, host or capability (`work.operate`, human-only `work.release`) is outside caller's active grant (all boundaries) |
| `grant-stale` | `403` | Refresh grant / re-evaluate | No | Supplied `grantRevision` is older than or mismatched with the partition's enabled revision (`host`, `feed`, `auth`) |
| `grant-changed` | `403` | Reload scope and restart from page 1 | No | Effective `(grantRevision, scopeDigest)` changed between paged keyset cursor requests (`feed`, `auth`, `host`) |
| `owner-ineligible` | `403` | No | No | Host is not authorized (`ownerEligible: false`) to hold an owner lease or execute owner duties (`host`) |
| `authority-unverified` | `403` | No | No | Protected forge/tracker mode history missing, disputed, or bound to a different hub instance or `authorityGeneration` (`host`, local harness) |
| `effect-forbidden` | `403` | No | No | Requested `effectKind` or target is barred by policy, work stop, human hold, delegated-merge exclusions or review page admission, or a paged review's `work.result` proposal lacks recorded page results for its whole inventory (`host`, local harness) |
| `not-found` | `404` | No | No | Unknown route on this listener, unknown `workId`/`requestId`/`reservationId`, or unauthorized hidden resource (`receipt.get` returns `404` to avoid confirming existence) |
| `unknown-target` | `404` | No | No | Target repository, PR or tracker item is not present in the hub's known inventory (`host`, `feed`) |
| `method-not-allowed` | `405` | No | No | HTTP verb not allowed on this route (all listeners) |
| `stale-revision` | `409` | Re-read and re-evaluate | No | `expectedEvidenceRevision`, `sourceRevision`, `expectedHeadSha` or a review page's inventory binding does not match current authoritative state (`feed`, `host`, `effect.*`) |
| `stale-generation` | `409` | Re-read and re-evaluate | No | `evaluationGeneration`, `ownerGeneration` or `authorityGeneration` is superseded (`host`, `effect.*`) |
| `stale-recovery-epoch` | `409` | Fetch `POST /v1/epoch` then re-sign | No | `X-Jig-Recovery-Epoch` does not match hub's active recovery epoch (`host`) |
| `incarnation-fenced` | `409` | Stop old incarnation; use active incarnation | No | `X-Jig-Incarnation` belongs to a prior incarnation fenced by an authenticated restart advance (`host`) |
| `key-reused` | `409` | No | No | Same `id` or `idempotencyKey` presented with a different canonical payload digest (`feed`, `host`, `effect.*`) |
| `offer-expired` | `409` | Wait for next offer | No | `offerId` in `work.claim` expired, was claimed by another host or was invalidated by a new `evaluationGeneration` (`host`) |
| `lease-lost` | `409` | Stop local attempt; reconcile if admitted | No | `leaseId` or `ownerLeaseId` was revoked or superseded by a newer attempt/owner (`host`, `effect.*`) |
| `lease-expired` | `409` | Re-claim or reconcile held effects | No | `leaseId` lapsed past expiry (+ drain margin) before replay or admission (`host`, `effect.*`) |
| `attempt-closed` | `409` | No | No | Target attempt already reached a terminal closed state (`host`, `effect.*`) |
| `proposal-mismatch` | `409` | Re-check local artifacts | No | `effect.consume` for a patch publication lacks a matching durable `work.result` proposal (`attempt` + `patchDigest`) (`host`, `effect.*`) |
| `exclusivity-held` | `409` | Wait / reconcile | No | Source branch or shared tracker item is locked by an active attempt or unresolved `possibly-started`/`running`/`possibly-sent`/`escalated` effect (`host`, `effect.*`) |
| `already-consumed` | `409` | Query `effect.status` only | No | `effect.consume` or `effect.abandon` called for a reservation already consumed; replay never reissues usable admission (`host`) |
| `reservation-expired` | `409` | Reserve again under a new `idempotencyKey` | No | `effect.consume` called for a reservation still `reserved` whose 60-second unconsumed expiry has passed (Hub clock at or after its `expiresAtMs`); it was never consumed and admits nothing (`host`) |
| `reconciliation-proof-invalid` | `409` | Re-sign once against live Hub tip (burn race) or escalate via `effect.escalate`; for a refused `reviewPageResult`, send `launch-exited` again under a new key with a matching result or none | No | `effect.reconcile` lacks valid typed `appliedProof`, `refusalProof`, or verifiable burn/fence proof, or its `launch-exited` carries a `reviewPageResult` that does not match the launch's page, names no page or comes with a non-zero exit (`host`) |
| `scan-boundary-expired` | `409` | Request new scan boundary | No | Hub-issued `scanBoundaryId` for `intake.inventory` expired or was invalidated (`host`) |
| `host-conflict` | `409` | No | No | Enrollment redemption collides with an existing host of a different owner or mode (`host`) |
| `work-stopped` | `409` | Human release required | No | Target carries an active human stop or `jig:hold` (`feed`, `host`, `effect.*`) |
| `budget-exhausted` | `409` | Human approval / wait for window | No | Retry budget or spend cap for the work item or stage is exhausted (`feed`, `host`, `effect.*`) |
| `cursor-expired` | `410` | Reload snapshot / `host.resync` | No | Feed cursor is older than retention or invalidated by restore/grant change (`feed`, `auth`, `host`) |
| `payload-too-large` | `413` | No | No | Request body exceeded listener or operation byte limit (all boundaries) |
| `version-incompatible` | `426` | Install a release this hub works with | No | Package, message `v` or required capability is outside what the hub works with (`host`, `feed`, `auth`, local harness) |
| `rate-limited` | `429` | Yes, after `retryMs` | Yes | Per-caller, per-source or outbound quota exceeded (all listeners) |
| `internal-defect` | `500` | No (alert operator) | No | Unexpected defect caught at unit defect boundary; carries `traceId`, never stack or internal detail (all listeners) |
| `quarantine-active` | `503` | Yes, after `retryMs` | Yes | Hub is in post-restore or startup quarantine (minimum 6 minutes); accepts epoch, hello, status, held-state, feed/resync, work.result, lease.release, effect.status/abandon/reconcile/escalate, and admits no new grants or effects (`host`) |
| `recovery-paused` | `503` | No (operator recovery required) | No | Independent recovery log or authorization ledger has a gap, missing payload or rollback mismatch; all admissions fail closed (`host`, `feed`, `auth`) |
| `hub-busy` | `503` | Yes, after `retryMs` | Yes | Admission queue or database writer saturated, or the Hub has yet to read an announced change of the work an `effect.*` request rests on; signed `retryMs` spreads reconnects (`host`, `feed`) |
| `dependency-unavailable` | `503` | Yes, after `retryMs` | Yes | Upstream forge, tracker or circuit-broken dependency unavailable; no unsafe fallback (`host`, `feed`, local harness) |
| `deadline-passed` | `504` | Reconcile before retrying mutations | No | Unit deadline elapsed before durable commit confirmation (`host`, `feed`, local harness) |

**Host offer-decline reason codes (`work.decline`, `OP-HOST-21`):** When a
dispatcher cannot run an offered task before claiming, it sends one of the
closed lowercase decline reasons `no-capacity`, `account-wall`,
`workspace-unavailable`, `tool-mismatch`, `policy-refused`, `draining`,
`bundle-unavailable` (a pinned `contextBundles[]` commit or digest could not be
verified locally), or `connector-unapproved` (a requested `requiredConnectors[]`
profile is not present in the host's local approval table).

## Compatibility across releases

A hub works with every machine whose release is at most 8 weeks (56 whole days)
older than its own ([ADR-0040](../../docs/adr/ADR-0040-a-hub-works-with-older-machines.md),
[How the protocol stays compatible](../releases.md#how-the-protocol-stays-compatible)).
Machines are everything that talks to the hub over the network: the dispatcher,
the integration runtime, and the `jig hub` command (its Model Context Protocol
tool client included). Local messages between `jig` and the dispatcher on one
machine are excluded because they are replaced together, and browser-only
dashboard calls are excluded because an open page reloads itself.

Every pull request compares the whole machine contract—both
`packages/protocol/src/contract/` and the routes beside the frozen contract in
`packages/protocol/src/` (such as topics, tasks, teams, exports, health reads,
and host-beside calls)—against every stored release copy still inside the 8
weeks under `packages/protocol/compatibility/releases/`. Until the first public
release is recorded, the baseline copy from commit `5f77882da9`
(`baseline-5f77882da9.json`) stays in use; the first recorded release replaces
it, and each release copy lapses once it is more than 56 whole days old.

The direction of a message decides what may change:

| | What a machine sends (`machine-to-hub`) | What the hub sends (`hub-to-machine`) |
| --- | --- | --- |
| Passes | A new optional field, a wider value, or a new route/message | A new optional field, value, or union variant that is declared, or a new route/message version |
| Fails | A new required field, a removed field, a narrower value, or a removed route | A field removed, made optional or changed, a widened bound, or an undeclared new field, value, or variant |

### Declaring a gated addition

Jig's messages are closed (`additionalProperties: false`), so an older machine
refuses any field, enum value, or union variant it does not know. To add one to
what the hub sends on an existing message version:

1. Make the new field optional in the schema (or introduce a new message
   version `v`, keeping the earlier version unchanged).
2. Gate the hub so it sends the addition only to machines that announced they
   understand it—through a new message version, a named sign-in capability
   (registered in `SIGN_IN_CAPABILITIES` in `packages/protocol/src/contract/opt-in.ts`),
   or an opt-in request header (exported as `*_HEADER` from `packages/protocol/src/`).
   The check refuses a declaration whose gate does not exist in the current
   contract, whose gate an active older copy already knows (including headers
   already read by the hub or sent by older clients), or that matches no
   difference against any stored copy. Entries needed only by inactive/lapsed
   copies print a cleanup note rather than failing builds by the calendar.
3. Declare the addition in
   [`packages/protocol/compatibility/declared-additions.json`](../../packages/protocol/compatibility/declared-additions.json).

Example of a declared optional field:

```json
{
  "route": "viewer.hello",
  "version": 1,
  "message": "viewer.hello",
  "path": "$.payload.reviewLogins",
  "change": "field",
  "gate": {
    "kind": "header",
    "name": "x-jig-review-logins",
    "value": "1"
  },
  "reason": "Sent only when the caller opts in with x-jig-review-logins: 1."
}
```

Use `"change": "value"` with `"value"` to declare a new enum value (for
example, a new history kind at `$.payload[view="history"].entries[].what`), and
`"change": "variant"` with `"discriminator": { "field": "...", "value": "..." }`
to declare a new union branch (for example, a new event kind in `host.batch`).

### Running the check and storing a release copy

Run the compatibility check locally:

```sh
bun tools/design/hub-compat/check.ts
```

Store the contract copy of a new release (from the checked-out commit, or from
a specific git revision with `--commit`, never from a running hub):

```sh
bun tools/design/hub-compat/record.ts --id <release-id> --date <YYYY-MM-DD> [--commit <rev>]
```

## Review

On 2026-12-17 independent reviewers examined the original Stage 2 communication
protocol specification, its operation registry
([schemas/registry.json](schemas/registry.json)), strict Draft 2020-12 JSON
Schemas ([schemas/](schemas/)), accepted and rejected fixtures
([fixtures/manifest.json](fixtures/manifest.json)), and transition traces
([traces.md](traces.md)). Their approvals cover the recorded revisions.
The [action evidence](catalog-identity-and-sources.md#evidence-for-personal-actions)
and [storage clarifications](ordering-and-recovery.md#storage-identity-and-replay-horizon)
belong to Stage 3.

- **Consumer / client and dispatcher perspective (`Claude`, independent review):**
  approved across all seven boundaries at
  `0082107eba3aa24788e60a1a4d7712c0307c001c`.
- **Producer / hub authority perspective (`Codex`, independent review):**
  approved across all seven boundaries at
  `c29c4b0d10f1483d912ec483b48430c8de22bfba`.
