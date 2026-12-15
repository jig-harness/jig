# Enterprise hub authentication and per-contributor dispatch: design

**What problem this solves.** Jig's optional [hub](../GLOSSARY.md) already lets
several hosts share one [world view](../GLOSSARY.md), coordinate launches with
[hub claims](../GLOSSARY.md#hub-claim), and assign single-writer repository
duties through [owner leases](../GLOSSARY.md#owner-lease). When an engineering
organization of 20 to 50 contributors adopts the hub alongside one or more
always-on repository owner hosts, four operational gaps appear:

- **Every dashboard viewer needs a private-network front and a static grant.**
  Teams that do not share one private overlay network (or whose contributors
  use corporate laptops with an existing identity provider) have no way to sign
  in to the hub directly, and an administrator must hand-edit static grant
  lines for every reader.
- **Host enrollment bottlenecks on one administrator.** Every contributor
  laptop must wait for a person with access to the hub's operating-system user
  to run `jig hub approve <code>` by hand, turning onboarding and 90-day
  re-enrollment into a manual queue.
- **Contributor laptops contend for repository owner duties.** A laptop that
  joins a repository with default `owner: true` competes for the repository's
  owner lease, causing 6-minute handoff churn whenever a laptop sleeps or
  disconnects, and risking duplicate notices or board writes if misconfigured.
- **Source-feed visibility is all-or-nothing for machine capacity.** On `/feed`,
  a viewer either receives repository-wide `public` facts only or a global
  `fleet: true` grant that reveals every enrolled host's accounts, walls, tick
  receipts and local paths. A contributor cannot inspect their own laptop's
  capacity and health on the dashboard without seeing teammates' private hosts.

With this built, the hub adds an optional, portable human sign-in layer behind
a small core port — GitHub OAuth first for zero-setup organizations, then OpenID
Connect ([OIDC](../GLOSSARY.md#oidc)) for enterprise identity providers
([IdPs](../GLOSSARY.md#idp)) — while keeping existing
[private-network fronts](../GLOSSARY.md) supported alongside it. Authenticated
contributors can self-enroll their own workstations after live repository
write-permission verification, run those workstations in
[contributor-only dispatcher](../GLOSSARY.md#contributor-only-dispatcher) mode
(`owner: false`, `serve[]`-only) while headless owner hosts hold repository
owner leases, and see their own enrolled hosts' `fleet` and `machine` capacity
beside shared repository `public` work on `/feed` without exposing any peer's
private host.

This is the design of [plan.md](plan.md) item 63. Nothing in its build order is
built yet. It reopens [ADR-0016](../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md#2026-12-15--hub-native-human-sign-in-self-enrollment-contributor-mode-and-host-owner-feed-scope-v110)
(amended at v1.10) and builds directly on:

- the hub's [portable core](../GLOSSARY.md) (`plugin/hub/core/`), partitioned
  [Drizzle](../GLOSSARY.md) SQLite storage (`plugin/hub/storage/`), host
  enrollment (`plugin/hub/core/host-enrollment.ts`), viewer grants
  (`plugin/hub/core/feed-grants.ts`), source feed (`plugin/hub/core/feed-routes.ts`,
  `plugin/hub/core/feed-fold.ts`) and repository owner leases
  ([control-plane.md](control-plane.md), [plugin/hub/README.md](../plugin/hub/README.md));
- the [dispatch dashboard](../GLOSSARY.md) source-feed visibility classes
  ([dispatch-dashboard.md](dispatch-dashboard.md#a-front-on-a-private-network))
  and the approved Relay dashboard views
  ([Relay prototype](prototypes/relay-dashboard/README.md));
- event-driven reactive remediation running under repository owner leases
  ([reactive-remediation.md](reactive-remediation.md));
- [governed transports](../GLOSSARY.md) for all outbound calls
  ([ADR-0021](../docs/adr/ADR-0021-outbound-calls-are-governed.md),
  [outbound-calls.md](outbound-calls.md)).

### Standing decisions preserved

- **Hosts keep authority and their own credentials
  ([ADR-0016](../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md)).**
  The hub still mints no forge or tracker tokens for hosts and stores no user
  OAuth access token after sign-in or permission verification. A person's
  writes (merging, answering parked decisions, `jig send`) still go from the
  person's own machine or browser under their own credentials
  ([ADR-0019](../docs/adr/ADR-0019-the-dashboard-page-answers-as-the-person.md),
  [ADR-0023](../docs/adr/ADR-0023-browser-actions-use-a-local-unlock.md)), with
  the [chat bridge](../GLOSSARY.md) remaining the hub's one named write
  exception
  ([ADR-0022](../docs/adr/ADR-0022-a-chat-bridge-turns-a-click-into-one-request.md)).
- **Host-local dashboards stay unchanged
  ([ADR-0013](../docs/adr/ADR-0013-records-not-a-daemon.md)).** ADR-0013's
  reopening section explicitly names *"a second person acts through a host's
  dashboard, or needs a scope Jig itself keeps rather than one a
  private-network front's grant carries"* and answers it directly: *"Then build
  a small control-plane service with a database, which the hosts write to and a
  person reads, not a bus ... ADR-0016 decides it."* Accordingly, ADR-0013 needs
  no amendment: host-local dashboards keep no human accounts or sessions, all
  hub-managed viewer sessions and grants live in the hub's directory partition,
  and every new hub SQLite table registers in
  `plugin/shared/records/registry-hub.ts` under ADR-0013's records-registry
  gate.
- **Personal profiles stay on the host
  ([ADR-0028](../docs/adr/ADR-0028-a-person-profile-stays-on-the-host.md)).**
  No `$JIG_HOME/person.yaml`, routine, time zone, quiet hours, or
  `$JIG_HOME/priorities.local.yaml` is ever transmitted to or stored by the
  hub. What the hub stores per contributor is strictly viewer identity,
  repository authorization grants, and enrolled host ownership (`owner_viewer`).

## How it works

### Portable Hub Human Auth port

**Invariant.** Human sign-in is an interchangeable identity boundary behind one
small port inside the hub's portable core (`plugin/hub/core/`). Whether a team
authenticates viewers through a private-network front, GitHub OAuth, or an
enterprise OIDC provider, every downstream handler (`/feed` and host
self-enrollment) receives one normalized viewer identity and repository grant
contract.

- **Port placement and portability.** Add `HumanAuthPort` in
  `plugin/hub/core/human-auth.ts`, wired as an optional port on `HubPorts` in
  `plugin/hub/core/ports.ts`. The core and every provider implementation under
  `plugin/hub/core/` import zero `bun:` or `node:` modules, reference zero
  runtime globals (`Bun`, `process`, `Deno`), and use only Web Standard APIs
  (`fetch` via `OutboundPort`, `crypto.subtle`, `URL`, `TextEncoder`) so
  `scripts/check-portability.ts` holds and both the process adapter
  (`plugin/hub/process/`) and the planned Cloudflare Workers and Durable
  Objects adapter run identical auth logic.
- **Core port contract.** Each provider implements a small, stateless interface
  returning `Outcome` values
  ([ADR-0012](../docs/adr/ADR-0012-failures-as-values.md)):

```ts
export type AuthProviderKind = "github-oauth" | "oidc";

export interface AuthenticatedPrincipal {
  /** Normalized viewer key, e.g. `github:alice` or `oidc:sub:...`. */
  readonly viewer: string;
  readonly provider: AuthProviderKind;
  readonly displayName: string;
  /** Verified forge login when known (always set for GitHub OAuth). */
  readonly forgeLogin: string | null;
  /** Repositories granted for `/feed` reads, already intersected with served repos. */
  readonly readRepositories: readonly string[];
  /** Repositories with verified write permission (required for self-enrollment). */
  readonly writeRepositories: readonly string[];
  /** True only when explicitly mapped to a fleet-operator role. */
  readonly fleetAdmin: boolean;
  readonly verifiedAt: number;
}

export interface HumanAuthPort {
  readonly kind: AuthProviderKind;
  /** Builds the provider redirect URL with PKCE challenge, state and nonce. */
  startFlow(
    context: UnitContext,
    input: { readonly state: string; readonly nonce: string; readonly codeChallenge: string; readonly redirectUri: string },
  ): Promise<Outcome<{ readonly authorizationUrl: string }>>;
  /** Exchanges the callback code, verifies identity and resolves live grants; discards upstream tokens before returning. */
  completeFlow(
    context: UnitContext,
    input: { readonly code: string; readonly codeVerifier: string; readonly expectedNonce: string; readonly redirectUri: string },
  ): Promise<Outcome<AuthenticatedPrincipal>>;
}
```

#### Sessions, cookies, CSRF, logout and revocation

All browser auth state lives in the hub's `directory` partition in Drizzle
SQLite (`plugin/hub/storage/schema.ts`), registered in
`plugin/shared/records/registry-hub.ts`, so both `bun:sqlite` and Durable
Object SQLite share one schema and one contract suite:

- **`hub_auth_flows` (short-lived login state).** Stores `flow_id` (hashed),
  `provider`, `state_hash`, `nonce_hash`, `pkce_verifier` (encrypted or sealed
  with a hub-local secret key), `return_to` (validated relative path only —
  never an external URL, preventing open redirects), optional `join_code` when
  started from self-enrollment, `created_at` and `expires_at` (10-minute
  lifetime). Bound to a browser cookie `__Host-jig_flow` (`HttpOnly`, `Secure`,
  `SameSite=Lax`, `Path=/`). Each row is deleted atomically on callback
  redemption or expiry, preventing replay and login
  [CSRF](../GLOSSARY.md#csrf) (cross-site request forgery).
- **`hub_human_sessions` (server-side opaque sessions).** Stores only a SHA-256
  hash of the random 256-bit session token (`session_hash`), `viewer`,
  `provider`, `display_name`, `forge_login`, `grant_revision`, `issued_at`,
  `last_seen_at`, `verified_at`, `expires_at` and `revoked_at`. Raw session
  tokens never touch storage or logs.
- **Session cookie hardening.** Set `__Host-jig_session=<token>; HttpOnly;
  Secure; SameSite=Lax; Path=/`. The `__Host-` prefix forces TLS, forbids
  `Domain` attributes (preventing sibling-subdomain cookie injection), and pins
  `Path=/`. Idle timeout defaults to 12 hours (sliding on activity) with a
  7-day hard absolute cap.
- **CSRF protection on state-changing routes.** Every `POST` under `/auth/`
  (`POST /auth/logout`, `POST /auth/logout-all`, `POST /auth/enroll/approve`,
  `POST /auth/enroll/deny`) requires:
  1. a matching `Origin` (or `Sec-Fetch-Site: same-origin`) matching the hub's
     configured public auth origin;
  2. a per-session synchronizer CSRF token derived via HMAC-SHA256 from the
     session hash and hub key, submitted in a form field or `X-Jig-Csrf`
     header and compared in constant time.
- **Permission re-verification.** Sessions carry `verified_at`. When a session
  exceeds the verification freshness window (`auth.reverify_interval`, default
  15 minutes for OIDC/static mappings or on grant-revision bump; for GitHub
  OAuth, where no user access token is persisted, the hub re-checks the user's
  current permission against the hub's own GitHub App installation collaborator
  permission endpoint via `OutboundPort` — keeping zero user tokens at rest).
  If a contributor has lost repository access or been removed from the
  organization, the hub narrows or clears their grant, bumps `grant_revision`
  ([grant revision](../GLOSSARY.md#grant-revision)), and emits a
  [scope invalidation](../GLOSSARY.md#scope-invalidation) on `/feed`. If
  upstream verification fails transiently during an active session, the hub
  fails closed on new self-enrollments and serves `/feed` only inside a short
  grace bound (default 5 minutes) marked stale before requiring re-sign-in.
- **Logout and revocation.**
  - `POST /auth/logout` sets `revoked_at` on the current session and clears
    `__Host-jig_session`.
  - `POST /auth/logout-all` revokes every active session for the signed-in
    viewer.
  - `jig hub revoke-viewer <viewer>` (run by a hub administrator) revokes every
    active session for `<viewer>`, bumps `grant_revision`, optionally revokes
    all hosts owned by `<viewer>` (`--with-hosts`), and appends a
    `viewer-revoked` record to `hub_enrollment_audit`.

#### Provider 1: GitHub OAuth (first, zero-IdP teams)

GitHub OAuth ships first because any team hosting repositories on GitHub can
enable human sign-in and host self-enrollment without deploying or configuring
a separate enterprise IdP:

- **Dedicated OAuth client with minimal scopes.** Configured under
  `auth.github` with `client_id` and `client_secret_file` (mode `0600`, hub
  user only — or encrypted platform secret on Cloudflare). Requests only
  minimal identity scopes (`read:user`, plus `read:org` when organization
  membership filtering is enabled) using authorization code flow with
  [PKCE](../GLOSSARY.md#pkce) (Proof Key for Code Exchange), `state` and
  short-lived flow binding. Never asks for `repo`, `write:org`, or any write
  scope.
- **Live repository permission verification.** During `completeFlow`, the hub
  exchanges the authorization code for a short-lived user access token, reads
  the authenticated user's canonical numeric GitHub user ID and login (`GET
  /user`), verifies organization allowlist membership (`auth.github.allowed_orgs`,
  defaulting to `webhooks.github.owners`) and Enterprise Managed User
  compatibility ([Enterprise Managed User](../GLOSSARY.md#enterprise-managed-user)),
  and checks the user's live permission level (`admin`, `maintain`, `write`,
  `triage`, `read`) on each served repository.
- **Immediate token disposal.** Before `completeFlow` returns, the OAuth access
  token is discarded from memory and never written to SQLite, cookies, logs,
  spans or host replies. Subsequent periodic permission checks query the
  served repository's collaborator permission through the hub's existing
  read-only GitHub App (using `Metadata: read` / installation permissions where
  available; if an installation cannot verify a user's live permission without
  user sign-in, the session expires at `auth.reverify_interval` and re-runs
  silent OAuth re-verification).
- **Read vs. write permission split.**
  - `/feed` read access grants served repositories where the user holds at
    least `auth.github.feed_min_permission` (`write` by default; `read` when a
    team wants read-only collaborators to watch the dashboard).
  - Host self-enrollment always requires verified `write` (or higher:
    `maintain`, `admin`) permission on every requested repository; `read` or
    `triage` is always refused.

#### Provider 2: OpenID Connect (OIDC, second, enterprise IdPs)

OIDC ships second for organizations that centralize access and offboarding in
Okta, Microsoft Entra ID, Google Workspace, Keycloak, or another standards-compliant
[IdP](../GLOSSARY.md#idp):

- **Portable discovery and JWKS verification.** Configured under `auth.oidc`
  with `issuer`, `client_id`, `client_secret_file` (optional when public PKCE
  client is used), `scopes` (default `["openid", "profile", "email"]`, plus
  groups scope when configured), and `redirect_uri`. On startup and on cache
  expiry, the hub fetches `<issuer>/.well-known/openid-configuration` and its
  `jwks_uri` through `OutboundPort` ([ADR-0021](../docs/adr/ADR-0021-outbound-calls-are-governed.md)),
  caching discovery and [JWKS](../GLOSSARY.md#jwks) (JSON Web Key Set) keys in
  the directory partition with bounded expiry and key-rotation refetch on
  unknown `kid` (rate-limited to prevent cache-busting floods).
- **Strict ID token verification.** Uses Web Crypto (`crypto.subtle.verify`) to
  verify the [JWT](../GLOSSARY.md#jwt) (JSON Web Token) signature (`RS256` or
  `ES256`; `none` and symmetric algorithms refused), exact `iss`, exact `aud`
  (and `azp` when multiple audiences appear), `exp` and `nbf` with bounded
  clock skew (60 seconds), exact `nonce` matching `hub_auth_flows`, and
  `email_verified: true` whenever email is used as a claim key.
- **Claims mapping and repository grant resolution.** Maps verified IdP claims
  to repository grants strictly via hub settings (fail closed: unmapped users
  or groups receive zero repositories):
  - `auth.oidc.group_claim` (e.g. `groups`) paired with
    `auth.oidc.group_grants`: maps IdP group names or IDs to repository slugs
    (or `"all"` for explicit organization-wide teams) and optional
    `fleet_admin: true` for platform operators.
  - Optional forge-login pairing (`auth.oidc.forge_login_claim`, or one-time
    verified GitHub OAuth link): when `enrollment.self_enroll.require_forge_write`
    is `true` (the default), OIDC self-enrollment verifies that the
    contributor's mapped forge login also holds write permission on every
    requested repository before signing a join grant.

#### Coexistence with private-network fronts

Hub settings add an optional `auth` section whose `mode` defaults to `front`,
preserving 100% backward compatibility for existing deployments:

| `auth.mode` | Accepted viewer sources | Typical deployment |
| --- | --- | --- |
| `front` (default) | Private-network front header (`Tailscale-User-Login`, `X-Jig-Viewer`, or validated Cloudflare Access JWT) on the front Unix socket or secret-guarded loopback port | Solo developer or small team on a private overlay network |
| `hub` | Verified `__Host-jig_session` cookie issued by `HumanAuthPort` (GitHub OAuth or OIDC) on the human-auth/feed listener behind TLS | Multi-contributor team without a shared private-network front |
| `both` | Front headers on the dedicated front socket or verified hub session cookie on the human-auth listener | Teams migrating from a private-network front or combining operator tailnet access with contributor browser single sign-on |

Strict header-trust isolation holds in every mode:

- The front listener (Unix socket or loopback with `x-jig-front-secret`) is the
  only path that reads front identity headers.
- The human-auth listener unconditionally strips and ignores
  `Tailscale-User-Login`, `X-Jig-Viewer`, and `Tailscale-App-Capabilities` on
  every inbound request, authenticating strictly from `__Host-jig_session`.
- Both paths normalize into the same `AuthenticatedViewer` object (`viewer`,
  `repositories`, `fleetScope`, `grantRevision`, `grantExpiresAt`) before
  calling any `/feed` handler.

### IdP-verified host self-enrollment

**Invariant.** A contributor with verified write access to a repository can
enroll their own workstation without waiting on a hub administrator, while
preserving every cryptographic guarantee of manual enrollment: pinned hub
identity, host-key-sealed credentials, narrow `HostScope`, 90-day rotation,
instant revocation, and full auditability.

Manual enrollment (`jig hub approve <code>`) remains available and is the only
mode enabled by default (`enrollment.self_enroll.enabled: false`). When a team
enables self-enrollment:

```mermaid
sequenceDiagram
  participant L as Contributor Laptop
  participant H as Hub (/v1 and /auth)
  participant I as GitHub OAuth / OIDC IdP

  L->>H: POST /v1/join (machineId, user, publicKey, requested HostScope)
  H-->>L: code, pollToken, hub fingerprint, verificationUrl, expiresAt
  Note over L: Contributor opens verificationUrl in browser
  L->>H: GET /auth/enroll?code=XXXX-XXXX
  H->>I: Redirect (PKCE + state + nonce)
  I-->>H: Callback with verified identity + repo permissions
  H-->>L: Confirmation screen (host, user, address, fingerprint, verified scope)
  L->>H: POST /auth/enroll/approve (CSRF token + confirmed fingerprint)
  Note over H: Verify write access on each repo, check per-viewer cap, sign JoinGrant, audit in hub_enrollment_audit
  L->>H: POST /v1/join-status (pollToken)
  H-->>L: Signed JoinGrant
  L->>H: POST /v1/join-redeem (JoinGrant + publicKey)
  H-->>L: Sealed host & watch credentials (owner_viewer set, owner_eligible=false)
  Note over L: Verify hub Ed25519 signature against pinned fingerprint, save credentials
```

- **Reuses `plugin/hub/core/host-enrollment.ts` directly.** `startJoin`,
  `pollJoin`, and `useJoin` keep the exact 8-character `JOIN_CODE`, 10-minute
  expiry (`JOIN_MS`), 5-failure lockout, per-address rate limit (`admitJoin`),
  ephemeral public-key credential sealing (`sealCredentials`), and pinned
  Ed25519 hub fingerprint verification.
- **Verification and scope narrowing.** On confirmation, the hub checks:
  1. `enrollment.self_enroll.enabled` is `true` and the viewer is permitted by
     any allowlist (`enrollment.self_enroll.allowed_viewers` or IdP group).
  2. Every requested repository is served by the hub and present in the
     contributor's verified `writeRepositories` (for GitHub OAuth, verified
     live against the forge; for OIDC, verified against `group_grants` and
     optional forge write check). Any unverified repository is refused fail-closed
     (the confirmation page shows which repositories are eligible so the
     contributor can explicitly approve the narrowed scope or cancel; the hub
     never silently widens a scope).
  3. Requested tracker queues (`HostScope.queues`) are checked against the
     hub's served queues and any configured `queue_grants` mapping for that
     viewer's repositories or groups.
  4. The contributor's active (non-revoked) enrolled host count is below
     `enrollment.self_enroll.max_hosts_per_viewer` (default `3`), and total
     active hub enrollments are below `enrollment.max_hosts` (default `60`).
  5. The contributor confirms the exact hub fingerprint shown on their terminal
     so a phishing or man-in-the-middle redirect cannot trick a browser into
     approving an attacker's host.
- **Ownership and audit trail.** Redeeming a self-enrolled grant writes
  `owner_viewer = <normalized viewer>`, `enrollment_mode = "self"`, and
  `owner_eligible = 0` onto `hub_enrollments`, and records
  `event: "host-self-enrolled"` in `hub_enrollment_audit` with `actor` set to
  the authenticated viewer (`github:alice` or `oidc:<sub-hash>`), the calling
  address, requested vs. approved `HostScope`, and hub fingerprint.
- **Revocation and lifecycle unchanged.** Credentials still expire after 90
  days (`CREDENTIAL_MS`) with automatic 14-day rotation (`ROTATE_MS`). An
  administrator can revoke one host (`jig hub revoke <host>`) or every host
  owned by a departing contributor (`jig hub revoke --owner <viewer>`). A
  contributor can also revoke their own enrolled hosts from the authenticated
  `/auth/hosts` page or via `jig hub leave` on the laptop; every revocation is
  audited in `hub_enrollment_audit`.

### Contributor-only dispatcher mode (`owner: false`, `serve[]`-only)

**Invariant.** A repository's single-writer duties (notices, dispatch label
projection, tracker board writes, steward passes, reflection findings,
`epic-accept`, progress reviews, and Reactive Remediation canonical-issue
reconciliation) belong exclusively to dedicated owner-eligible hosts holding a
hub [owner lease](../GLOSSARY.md#owner-lease). Contributor workstations run in
contributor-only mode (`owner: false`, `serve[]`-only), serving only their own
assigned work and never competing for or destabilizing owner leases.

#### Fleet topology

| Role | Typical host | `owner_eligible` (hub) | Machine-file setting | Duties run |
| --- | --- | --- | --- | --- |
| **Owner / steward host** | 1–3 always-on headless Linux servers enrolled by an admin (`jig hub approve`) | `true` | `repositories[].owner: true` | Holds `owner_leases` (with 5-minute lease + 60-second drain failover among owner hosts); runs notices, dispatch labels, board writes, steward, reflection findings, `epic-accept`, Reactive Remediation reconciler ([reactive-remediation.md](reactive-remediation.md)), plus team-wide pickups/drives |
| **Contributor workstation** | 20–50 engineer laptops or desktops (self-enrolled via `HumanAuthPort`) | `false` (default on self-enroll) | `mode: contributor` (or explicit `repositories[].owner: false` + `serve[]`) | Runs `pickup`, `rearm` (`drive-pr`), and `followup` strictly for items and pull requests matching its local `serve[]` identities; reads world view and change feed from the hub; coordinates through hub claims (`claims-v1`); never holds an owner lease |

#### Host-side and hub-side enforcement

- **Ergonomic `mode: contributor` machine-file setting.** Alongside existing
  per-repository `repositories[].owner: false`, `~/.jig/dispatch.yaml` gains an
  optional top-level `mode: full | contributor` (default `full`):
  - Sets the default of every `repositories[].owner` to `false` (and refuses
    any repository entry that sets `owner: true` under `mode: contributor`).
  - Requires a non-empty `serve[]` list so a contributor laptop never
    accidentally dispatches unassigned or team-wide factory queues.
  - Refuses owner-only stages (`steward`, `notify`) at config validation time
    so misconfiguration fails fast at `jig dispatch check` rather than silently
    skipping work.
  - Emits `ownerClaims.repositories[]` with `{ local: false, running: false }`
    on every `hello` and skips owner-lease renewal on `/v1/renew`.
- **Hub-side `owner_eligible` fence.** Self-enrolled hosts receive
  `owner_eligible: false` in `hub_enrollments` (an admin may explicitly promote
  or demote a host with `jig hub set-owner-eligible <host> true|false`, audited
  in `hub_enrollment_audit`). Even if a contributor runs `mode: full` and
  leaves `owner: true` in `~/.jig/dispatch.yaml`, the hub refuses to grant an
  `owner_leases` row to any host with `owner_eligible = 0`, marks that
  repository entry in `hello.ownerLeases` with `eligible: false`, and the
  dispatcher suspends all owner duties for that repository and raises a local
  host need instructing the contributor to set `mode: contributor` or
  `owner: false`.
- **Clean sleep/wake lifecycle.** When a contributor closes their laptop lid:
  - No repository owner lease is affected, so notices, labels, steward passes,
    `epic-accept` and Reactive Remediation continue uninterrupted on the
    headless owner hosts.
  - Any in-flight drive or pickup hub claim held by the laptop lapses after the
    standard 5-minute lease + 60-second drain margin (6 minutes), and its
    unfinished work stays visible on the dashboard without paging the team as a
    production owner outage (`silent-host` notices distinguish `owner_eligible`
    fleet hosts from contributor laptops: a sleeping laptop shows stale on its
    owner's dashboard without firing team-wide silent-host alerts).
- **ADR-0028 preserved.** `serve[]` stays strictly host-local identity and
  authorization (`name`, `forge`, `tracker`, optional `chat.slack`, optional
  `profile`), and `$JIG_HOME/person.yaml` (routine, time zone, quiet hours) and
  `$JIG_HOME/priorities.local.yaml` stay strictly on the laptop, never sent in
  `hello` or `report`.

### Host-owner-scoped `/feed` visibility

**Invariant.** A viewer on `/feed` sees shared repository `public` work across
every repository their grant covers, and sees `fleet` and `machine` operational
details (accounts, walls, capacity gauges, tick receipts, workspace paths) only
for hosts they own — unless they hold an explicit fleet-operator grant. No
contributor ever sees another contributor's private host capacity, accounts,
receipts or local file paths.

#### Extended storage and grant model

1. **`hub_enrollments` additions** (`plugin/hub/storage/schema.ts`, directory
   partition):
   - `owner_viewer: text("owner_viewer")` (nullable normalized viewer ID, e.g.
     `github:alice` or `oidc:sub:...`; set automatically on self-enrollment, or
     assigned by an admin via `jig hub set-owner <host> <viewer>` for
     manually-approved workstations; `null` for shared headless fleet hosts).
   - `owner_eligible: integer("owner_eligible").notNull().default(1)` (`1` for
     admin-approved hosts, `0` for self-enrolled contributor hosts).
   - `enrollment_mode: text("enrollment_mode").notNull().default("manual")`
     (`"manual" | "self"`).
2. **`hub_viewer_grants` additions** (`plugin/hub/storage/schema.ts`, directory
   partition):
   - `fleet_scope: text("fleet_scope").notNull().default("none")` — tri-state:
     - `"none"`: `public` repository facts only (default for static
       repository-only settings grants without `fleet: true`).
     - `"owned"`: `public` facts for granted repositories plus `fleet` and
       `machine` facts for hosts where `hub_enrollments.owner_viewer === viewer`
       (default for authenticated contributors via `HumanAuthPort`).
     - `"all"`: `public` facts for granted repositories plus `fleet` facts for
       every host whose enrolled scope is fully covered by the viewer's
       repository grant (preserving
       [dispatch-dashboard.md](dispatch-dashboard.md#a-front-on-a-private-network)'s
       existing `{fleet: true}` operator rule), plus `machine` facts for
       unowned fleet hosts (`owner_viewer === null`) and the operator's own
       hosts. Even a `fleet_scope: "all"` operator does not receive `machine`
       local paths from another contributor's personal workstation unless
       explicitly configured.
   - `grant_revision: integer("grant_revision").notNull().default(1)` —
     monotonically increasing directory-partition sequence persisted across
     restarts ([grant revision](../GLOSSARY.md#grant-revision)).
   - `source: text("source").notNull().default("settings")` (`"settings" |
     "github-oauth" | "oidc"`).

#### Three-tier visibility matrix enforced in one place

Every `/feed` operation (`hello`, `snapshot`, `changes`, `log.rows`,
`receipt.get`, `thread.get`) filters records in one central policy helper inside
`plugin/hub/core/feed-grants.ts` and `plugin/hub/core/feed-routes.ts` before
serializing any response:

| Visibility class | Facts covered | `fleetScope: "none"` | `fleetScope: "owned"` (contributor) | `fleetScope: "all"` (fleet operator) |
| --- | --- | --- | --- | --- |
| `public` | Shared repo work: open PRs, queue items, needs, ready-to-merge lanes, drive ledgers, pickup progress, `thread.get` public entries, repo-scoped hub health | Allowed for granted repos | Allowed for granted repos | Allowed for granted repos |
| `fleet` | Host capacity and operations: account names, slot/wall status, occupancy, load gauges, tick receipts (`receipt.get`), `log.rows` account metadata, per-host stale-report details | Withheld | Allowed only for hosts where `host.ownerViewer === grant.viewer` (scoped to granted repos) | Allowed for any host whose full enrolled repo scope is covered by the grant |
| `machine` | Host-local paths and handles: local checkout paths, worktree paths, workspace IDs, terminal attach handles | Withheld | Allowed only for hosts where `host.ownerViewer === grant.viewer` | Allowed for unowned fleet hosts (`ownerViewer === null`) and operator's own hosts; withheld for peers' personal hosts |

#### Explicit visibility stamping and Relay dashboard alignment

- **Explicit stamping in `feed-fold.ts`.** Today `envelopesFromProjection` and
  `changeEnvelopeForRow` in `plugin/hub/core/feed-fold.ts` and
  `plugin/hub/core/feed-routes.ts` tag every envelope as `visibility: "public"`.
  This design explicitly separates `public`, `fleet`, and `machine` fields:
  - `receipt.get` requires `fleet` visibility on the target host (returns `404
    no-receipt` for non-owned hosts to avoid confirming existence).
  - `FeedHostInfo` in `hello` and `snapshot` includes `ownership: "mine" |
    "fleet" | "peer"` (never leaking another contributor's `owner_viewer`
    identity string) and strips `fleet`/`machine` capacity, account, and path
    fields from hosts where the viewer lacks `fleet`/`machine` visibility.
  - `log.rows` strips `account` (a `fleet` field) from outcome rows belonging
    to hosts where the viewer lacks `fleet` visibility while keeping public
    repository/target/stage/outcome history.
- **Direct fit with Relay's Work and Health views
  ([Relay prototype](prototypes/relay-dashboard/README.md)).**
  - **Work view** shows the unified priority queue across granted repositories
    (all `public` work from owner hosts and peers alike), while the host filter
    lets a contributor isolate their own workstation (`mine`) or shared owner
    hosts (`fleet`) cleanly.
  - **Health view** renders hub health for granted repositories alongside
    capacity, occupancy, account walls and stale-host coverage strictly for the
    hosts where the viewer holds `fleet` visibility — showing an engineer their
    own laptop's slot occupancy and walls without leaking teammates' machines,
    and showing a platform operator the full fleet's capacity.
- **Grant revisions and scope invalidation.** Every `/feed` answer carries
  `grantRevision` and `grantExpiresAt`. When a viewer's repository grant narrows
  (for example, on permission re-verification or admin revocation) or an owned
  host is revoked, the hub advances `grantRevision` and emits a
  `scope-invalidation` event (`changes` response) naming the removed
  repositories or hosts. Open dashboards drop those rows immediately without
  marking any underlying work occurrence settled
  ([scope invalidation](../GLOSSARY.md#scope-invalidation)).

### Security and operational boundaries

#### Explicit listener isolation

The hub keeps its three listeners strictly separated so a bug or exposure in
one surface never reaches another:

| Listener | Paths | Binding and edge front | Authentication | Never serves |
| --- | --- | --- | --- | --- |
| **Webhook listener** (`webhooks.listen`) | `/webhooks/<source>` (404 everywhere else) | Loopback or private address behind the public outbound webhook tunnel (Cloudflare Tunnel / Tailscale Funnel) | Source HMAC signature verification before body parse; 25 MiB cap; per-source rate limit | `/auth/`, `/feed`, dashboard pages, `/v1/` |
| **Host protocol listener** (`host.listen`) | `/v1/*` | Loopback, private network, or a dedicated TLS reverse proxy (separate hostname/ingress from the webhook tunnel) | Host / watch bearer credential (plus rate-limited `/v1/join` for device-grant start); responses signed with hub Ed25519 key | Human session cookies, `/auth/`, `/feed`, `/webhooks/` |
| **Feed & human-auth listener** (`feed` / `auth`) | `/feed`, `/auth/*`, `/health` (and dashboard upstream) | When `auth.mode: front`: Unix socket (`0660`/`0710`) or loopback + `x-jig-front-secret`. When `auth.mode: hub \| both`: loopback behind a TLS 1.2+ reverse proxy (or Cloudflare Workers TLS) with `Strict-Transport-Security` | Trusted front header (front socket only) or `__Host-jig_session` cookie (human-auth listener only; front headers stripped) | `/webhooks/`, `/v1/` |

- **TLS and reverse-proxy expectations.** Cookie-based human sign-in requires
  [TLS](../GLOSSARY.md#tls) (Transport Layer Security) end-to-end from the
  browser to the reverse proxy or platform edge (`https://` public origin in
  `auth.public_url`). The hub itself stays a plain HTTP loopback listener on
  the process adapter so TLS certificates stay with the team's reverse proxy
  (Caddy, nginx, Envoy, corporate load balancer, or Cloudflare edge).
  `jig hub serve` refuses to start with `auth.mode: hub` or `both` if
  `auth.public_url` is not `https://` (except an explicit loopback-only test
  flag in test fixtures).
- **Automated isolation checks in `jig doctor hub`.** `jig doctor hub` verifies:
  1. `webhooks.listen`, `host.listen`, and the feed/auth listener bind distinct
     ports/sockets;
  2. the configured `auth.public_url` uses `https://` and does not share the
     webhook tunnel's path prefix;
  3. OAuth/OIDC client secret files have mode `0600` owned by the hub user;
  4. sending a forged `X-Jig-Viewer` or `Tailscale-User-Login` header to the
     human-auth listener is refused with `401`.

#### Compromised-laptop blast radius

An engineer's laptop runs local sessions and holds that engineer's own personal
forge/tracker credentials; if compromised, the hub limits what an attacker can
reach or disrupt across the rest of the organization:

- **Zero hub-minted forge or tracker tokens.** Compromising a laptop never
  yields the hub's GitHub App private key, Linear application token, webhook
  secrets, Ed25519 identity key, or any other contributor's credentials.
- **Strict `HostScope` confinement.** The laptop's host and watch credentials
  can `read`, subscribe to `changes`, `report`, and `claim` only inside the
  repositories verified at enrollment. Any target outside `HostScope` returns
  `403 outside-scope`.
- **No repository owner-lease takeover.** Because self-enrolled laptops carry
  `owner_eligible: false`, a compromised laptop cannot acquire `owner_leases`,
  cannot forge shared notices, cannot project dispatch labels, cannot trigger
  steward or `epic-accept` passes, and cannot pollute Reactive Remediation's
  canonical-issue reconciler.
- **Per-host resource and quota bounds.** Existing hub limits stay enforced per
  host credential: at most 30 host read-throughs/minute + 10 watch
  read-throughs/minute (`world_rates`), at most 32 held `changes` calls
  (`change_holds`), 500 records / 1 MiB per `report` page, and 4 KiB claim
  metadata. One rogue laptop cannot starve the hub's GitHub App or Linear
  budgets for the rest of the fleet.
- **Untrusted report text.** Everything a compromised laptop reports to
  `hub_reports` is rendered as plain text on dashboards (never HTML/markup) and
  fenced as quoted data in `jig ask`; the hub never executes anything from a
  host report.
- **Instant containment.** Running `jig hub revoke <host>` (or
  `jig hub revoke --owner <viewer>` / `jig hub revoke-viewer <viewer> --with-hosts`)
  immediately rejects all future `/v1/` calls from the laptop, revokes the
  contributor's browser sessions, lets its active hub claims lapse after the
  60-second drain margin, emits `scope-invalidation` to dashboards, and preserves
  the full enrollment and revocation timeline in `hub_enrollment_audit`. Rotating
  the contributor's own personal forge/tracker tokens stays an organizational
  incident step outside the hub.

#### Simultaneous fallback throttling (20–50 laptops losing hub connectivity)

When a hub restarts, undergoes maintenance, or becomes unreachable over a
corporate network outage, 20 to 50 enrolled laptops can detect failure within
their 2-second ordinary call deadline at nearly the same moment. Without
fleet-aware throttling, simultaneous fallback could exhaust shared upstream
quotas (especially Linear's hourly complexity budget or GitHub organization
secondary rate limits) and stampede the hub on recovery.

Two complementary controls prevent thundering herds in both directions:

1. **Full-jitter exponential reconnect backoff (protects the hub on recovery).**
   Replace the fixed 0–60s reconnect jitter with full-jitter exponential backoff
   across consecutive unreachable checks:
   - Base delay `15s`, factor `2`, cap `300s`: on consecutive failure `k`, wait
     uniformly at random in `[0, min(300s, 15s * 2^(k-1))]`.
   - Honor any hub `Retry-After` or `hello` admission backoff response when a
     restarting hub sheds initial load during its 6-minute claim quarantine.
   - Spreads 50 returning laptops across several minutes rather than slamming
     `/v1/hello` and `/v1/report` backfill in one second.
2. **Divided fallback rate budget + contributor fallback tiering (protects
   upstream APIs during outage).**
   - **Shared-budget division (`budget-counts-v1`).** Every enrolled host
     already caches the hub's service host counts in
     `hub-budgets-<fingerprint>.json` ([plugin/hub/README.md](../plugin/hub/README.md))
     and divides its fallback dispatcher and probe shares by `N` (for 50 hosts,
     each host spends at most `1/50` of a shared tracker or organization
     allowance).
   - **Contributor-only outage austerity.** While the hub is unreachable, a host
     running in contributor mode (`owner: false`) enforces two extra bounds:
     - **Fallback probe floor with full jitter:** background change probes back
       off to at least a 5-minute floor (`fallback.contributor_probe_floor`,
       default `5m`) with full random jitter, preventing 50 laptops from polling
       every minute.
     - **Active-work-only fallback reads:** ticks during hub outage query only
       repositories where the laptop currently holds an active drive, pickup or
       `serve[]`-assigned open work rather than scanning every enrolled
       repository's full open-PR and merge inventory.
   - **Personal vs. shared credential awareness.** On GitHub, each contributor
     laptop typically authenticates with its own user token (separate primary
     hourly limit per user), yet concurrent bursts across 50 laptops against one
     organization can still trigger secondary abuse limits; jittered stagger and
     active-work-only fallback prevent concurrent spikes even when primary
     quotas are per-user. On shared credentials or org-wide tracker budgets
     (Linear team/workspace quotas), the `1/N` ceiling stays strictly enforced.
   - **Observable fallback state.** Each host records fallback entry time,
     suppressed probe count, and applied divisor on its local tick receipt and
     backfills those telemetry counts once the hub recovers.

### Observability

Every new component emits closed, typed events and wired metrics through
`ObservabilityPort` ([M11](../modules/M11-process-observability/README.md)),
registered in `plugin/hub/telemetry/metrics-registry.yaml` and
`plugin/hub/telemetry/event-schema.yaml` and checked by the hub's emission
coverage test:

- **Human auth telemetry:** login starts, callbacks (`ok`, `invalid-state`,
  `pkce-mismatch`, `permission-denied`, `provider-error`), active sessions,
  permission re-verifications (and revocations/narrowings), CSRF refusals, and
  JWKS refresh latency.
- **Self-enrollment telemetry:** self-enroll confirmations, refusals by reason
  (`no-write-permission`, `host-cap-reached`, `fingerprint-mismatch`,
  `disabled`), and host revocations by owner.
- **Feed visibility and contributor telemetry:** `/feed` requests by `fleetScope`
  (`none`, `owned`, `all`), `scope-invalidation` emissions, `owner-ineligible`
  refusals in `hello`, and host-reported fallback-throttled probe counts.
- **Telemetry safety:** planted-secret tests prove OAuth codes, OAuth access
  tokens, OIDC ID tokens, session cookies, CSRF tokens, and PKCE verifiers
  never reach logs, metrics, spans, or error reasons.

## Build order

Each wave is one cohesive, shippable pull request with its own tests and
acceptance bar. Start implementation only after the
[fresh-context design review](README.md#review-before-building) completes and
Hub Wave 2's owner leases (`owner-leases-v1`) are in place for Wave 4.

1. **Wave 1 — Portable `HumanAuthPort`, session storage, and GitHub OAuth
   provider.**
   Add `HumanAuthPort` in `plugin/hub/core/human-auth.ts`, `hub_auth_flows` and
   `hub_human_sessions` in `plugin/hub/storage/schema.ts` (registered in
   `plugin/shared/records/registry-hub.ts` with `drizzle-kit` migrations),
   `/auth/{login,callback,logout,logout-all,me}` routes with `__Host-` session
   cookies and CSRF/PKCE/nonce checks, the GitHub OAuth provider with live
   repository write-permission verification through `OutboundPort` and
   immediate token disposal, `jig hub revoke-viewer`, and `auth.mode: front |
   hub | both` listener/header isolation plus `jig doctor hub` checks.
   - *Acceptance:* `scripts/check-portability.ts` and `scripts/check-records-registry.ts`
     pass; negative tests reject invalid state, PKCE mismatch, wrong origin,
     missing CSRF token, and spoofed front headers on the human-auth listener;
     planted-secret fixtures prove zero tokens or session secrets appear in
     storage or telemetry; existing `auth.mode: front` deployments pass without
     configuration changes.
2. **Wave 2 — Host-owner-scoped `/feed` visibility and grant revisions.**
   Add `owner_viewer`, `owner_eligible`, and `enrollment_mode` to
   `hub_enrollments`, add `fleet_scope` (`none | owned | all`), persisted
   `grant_revision`, and `source` to `hub_viewer_grants`, enforce three-tier
   `public`/`fleet`/`machine` filtering across all `/feed` operations (`hello`,
   `snapshot`, `changes`, `log.rows`, `receipt.get`, `thread.get`) in
   `plugin/hub/core/feed-grants.ts`, `feed-fold.ts`, and `feed-routes.ts`, emit
   `scope-invalidation` events on grant narrowing or host revocation, and add
   `jig hub set-owner`.
   - *Acceptance:* contract tests across every `/feed` operation prove a
     contributor (`fleetScope: "owned"`) sees shared `public` work plus their
     own enrolled host's `fleet`/`machine` facts and zero `fleet`/`machine`
     facts from any peer's host; `receipt.get` returns `404` for non-owned
     hosts; grant narrowing bumps `grantRevision` and emits `scope-invalidation`
     without marking work settled; Relay Work and Health snapshot folds render
     scoped views accurately.
3. **Wave 3 — IdP-verified host self-enrollment.**
   Add `/auth/enroll` confirmation flow bridging `HumanAuthPort` into
   `plugin/hub/core/host-enrollment.ts`, live write-permission validation
   against requested `HostScope`, per-viewer and hub-wide host caps,
   `owner_eligible: false` and `owner_viewer` stamping on redemption,
   `hub_enrollment_audit` entries naming the authenticated viewer,
   `jig hub join` browser-open/device flow, `/auth/hosts` self-revocation, and
   `jig hub revoke --owner <viewer>`.
   - *Acceptance:* a contributor enrolls a workstation end-to-end without
     running `jig hub approve`; pinned Ed25519 fingerprint verification holds;
     unverified repositories and over-cap enrollments fail closed; revoking the
     host or owner immediately stops `/v1/` access and records the audit trail.
4. **Wave 4 — Contributor-only dispatcher mode and simultaneous fallback
   throttling.**
   Add `mode: contributor` validation in `~/.jig/dispatch.yaml` (defaulting
   `owner: false`, requiring non-empty `serve[]`, refusing owner-only stages),
   enforce `owner_eligible` in `plugin/hub/core/owner-routes.ts` and `hello`
   (refusing owner leases to non-eligible hosts with a surfaced local need),
   distinguish `owner_eligible` hosts from contributor laptops in `silent-host`
   alerts, and implement full-jitter exponential hub reconnect backoff plus
   contributor outage austerity (5-minute jittered probe floor and
   active-work-only fallback reads under `budget-counts-v1`).
   - *Acceptance:* a 50-host simulation (2 headless owner hosts + 48
     contributor laptops joining, sleeping, waking, and losing hub connectivity
     simultaneously) verifies zero owner-lease thrashing, zero duplicate
     notices or Reactive Remediation reconciler runs, bounded upstream fallback
     spend within divided budgets, and spread-out hub reconnect recovery.
5. **Wave 5 — OIDC provider for enterprise identity providers.**
   Add portable OIDC discovery, JWKS caching and Web Crypto JWT signature
   verification in `plugin/hub/core/human-auth-oidc.ts` via `OutboundPort`,
   fail-closed `auth.oidc.group_grants` mapping, optional forge write-permission
   pairing for self-enrollment, and `jig doctor hub` OIDC verification.
   - *Acceptance:* tested against mock Okta, Microsoft Entra ID, and Google
     Workspace discovery and JWKS key-rotation fixtures; wrong issuer, wrong
     audience, expired token, nonce mismatch, `alg: none`, unverified email,
     and unmapped groups all fail closed; `scripts/check-portability.ts` passes
     on both the process adapter and the portable core suite.

## Left out

- **Hub-minted forge or tracker tokens for hosts.** Hosts continue to act with
  their own local credentials so hub outages never halt local work and a hub
  compromise never yields host write tokens
  ([ADR-0016](../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md)).
- **Syncing personal profiles or routines to the hub.** `$JIG_HOME/person.yaml`,
  time zones, routines, quiet hours and `$JIG_HOME/priorities.local.yaml` stay
  strictly host-local
  ([ADR-0028](../docs/adr/ADR-0028-a-person-profile-stays-on-the-host.md)).
- **Human accounts or multi-user sessions on a standalone host dashboard.**
  Host-local dashboards stay loopback or private-network-front only
  ([ADR-0013](../docs/adr/ADR-0013-records-not-a-daemon.md)).
- **Hub-brokered human writes on the forge.** Browser writes (Send, browser
  actions) still go directly from the person's browser under their own token
  ([ADR-0019](../docs/adr/ADR-0019-the-dashboard-page-answers-as-the-person.md),
  [ADR-0023](../docs/adr/ADR-0023-browser-actions-use-a-local-unlock.md)), and
  the chat bridge stays the hub's one named write exception
  ([ADR-0022](../docs/adr/ADR-0022-a-chat-bridge-turns-a-click-into-one-request.md)).
- **[SAML](../GLOSSARY.md#saml) 2.0 and [SCIM](../GLOSSARY.md#scim) directory
  provisioning.** OIDC covers modern enterprise IdPs with portable Web Crypto
  verification; SAML and SCIM wait for an explicit team need and reopen
  ADR-0016 if requested.
- **Serving `/auth/` or `/v1/` on the public webhook tunnel.** The webhook
  listener and its tunnel remain dedicated exclusively to `/webhooks/<source>`.
- **Multi-tenant hubs across unrelated organizations.** One hub continues to
  serve one person or one organization, per
  [control-plane.md](control-plane.md#what-the-hub-is).
